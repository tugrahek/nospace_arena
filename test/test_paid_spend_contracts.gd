extends GutTest
const Contracts = preload("res://scripts/monetization/paid_spend_contracts.gd")
const Store = preload("res://scripts/monetization/secure_paid_spend_store.gd")
const F = preload("res://test/helpers/purchase_coordinator_fixture.gd")

class Plugin extends RefCounted:
	signal paid_spend_event(request: int, generation: int, kind: String, payload: String)
	var calls: Array[Array] = []
	var model: Node
	var captured: Dictionary = {}
	func capturePaidSpend(g: int, kind: String, item: String, catalog: int) -> String:
		if model == null or g != model.account.session_generation(): return ""
		captured = model.capture_intent(kind, item, catalog)
		return "c".repeat(64)
	func paidSpend(r: int, g: int, op: String, id: String, rev: int, fields: PackedStringArray) -> void:
		calls.append([r, g, op, id, rev, fields.duplicate()])
		var original: Dictionary = captured if op == "prepare" else {}
		if op == "prepare": captured = {}
		if model != null: _dispatch.call_deferred(r, g, op, id, rev, fields.duplicate(), original)
	func _dispatch(r: int, g: int, op: String, id: String, rev: int, fields: PackedStringArray, original: Dictionary) -> void:
		var result: Dictionary
		if op == "prepare":
			if original.is_empty() or fields != PackedStringArray([original.fields[0], original.fields[1], original.fields[2], "c".repeat(64)]):
				result = model.error("stale_session")
			else: result = await model.prepare_intent(original)
		else: result = await model.execute(op, id, rev, fields)
		paid_spend_event.emit(r, g, result.code, JSON.stringify(result.data))

var _account: F.Account
var _plugin: Plugin
var _store: Store
var _results: Array[Dictionary]
var _sent: Array[Dictionary]
var _wire: F.Transport


func before_each() -> void:
	_results = []; _account = F.Account.new(); add_child_autofree(_account)
	_plugin = Plugin.new(); _store = Store.new(); _store.configure(_account, _plugin); add_child_autofree(_store)


func _record() -> Dictionary:
	return {"requestId": "a".repeat(64), "itemKind": "character", "itemId": "drag", "catalogVersion": 1,
		"revision": 1, "phase": "PREPARED", "reason": "", "postCount": 0, "lookupCount": 0, "outcome": "", "waitMs": 0}


func _read() -> void:
	_results.append(await _store.execute("read", "a".repeat(64)))


func test_schema_rejects_extra_fields_counts_states_duplicate_and_multiple_pending_records() -> void:
	var r: Dictionary = _record(); assert_true(Contracts.record(r))
	assert_false(Contracts.record(r.merged({"owner": "spoofed"})))
	assert_false(Contracts.record(r.merged({"postCount": 6}, true)))
	assert_false(Contracts.record(r.merged({"lookupCount": 11}, true)))
	assert_false(Contracts.record(r.merged({"phase": "RESOLVED"}, true)))
	assert_false(Contracts.record(r.merged({"phase": "PREPARED", "postCount": 1}, true)))
	assert_false(Contracts.native_result("list", {"records": [r, r]}))
	assert_false(Contracts.native_result("list", {"records": [r, r.merged({"requestId": "b".repeat(64)}, true)]}))
	assert_false(Contracts.native_result("permit", {"record": r, "ticket": "bad"}))


func test_native_bridge_only_delivers_current_session_validated_payload() -> void:
	_read(); assert_eq(_plugin.calls.size(), 1)
	var call: Array = _plugin.calls[0]
	_plugin.paid_spend_event.emit(call[0], call[1], "ok", JSON.stringify(_record()))
	assert_eq(_results.size(), 1); assert_true(_results[0].ok)
	assert_eq(typeof(_results[0].data.catalogVersion), TYPE_INT)
	assert_eq(Contracts.request(_results[0].data), Contracts.request(_record()))
	assert_false(_plugin.calls[0].has("owner-a"))


func test_logout_and_duplicate_native_callbacks_never_deliver_old_journal_data() -> void:
	_read(); var call: Array = _plugin.calls[0]
	_account.switch("owner-b")
	_plugin.paid_spend_event.emit(call[0], call[1], "ok", JSON.stringify(_record()))
	assert_eq(_results.size(), 1); assert_false(_results[0].ok); assert_eq(_results[0].code, "stale_session")
	assert_true(_results[0].data.is_empty())


func test_malformed_and_unknown_native_response_is_unavailable_not_success() -> void:
	_read(); var call: Array = _plugin.calls[0]
	_plugin.paid_spend_event.emit(call[0], call[1], "ok", '{"unknown":1}')
	assert_false(_results[0].ok); assert_eq(_results[0].code, "storage_unavailable")


func test_native_json_rejects_duplicate_keys_instead_of_adopting_last_payload() -> void:
	_read(); var call: Array = _plugin.calls[0]
	var payload: String = JSON.stringify(_record()).trim_suffix("}") + ',"catalogVersion":2}'
	_plugin.paid_spend_event.emit(call[0], call[1], "ok", payload)
	assert_false(_results[0].ok); assert_eq(_results[0].code, "storage_unavailable")


func test_missing_ack_is_persistence_unconfirmed_and_never_a_synthetic_record() -> void:
	_read(); _store.call("_timeout", 1)
	assert_false(_results[0].ok); assert_eq(_results[0].code, "persistence_unconfirmed"); assert_true(_results[0].data.is_empty())


func _list() -> void:
	_results.append(await _store.execute("list"))


func test_retained_history_beyond_api_array_limit_survives_native_bridge_without_weakening_api_limits() -> void:
	var history: Array[Dictionary] = []
	for i: int in 128:
		var r: Dictionary = _record()
		r.requestId = "%064x" % (i + 1); r.phase = "RESOLVED"; r.outcome = "purchased"; r.postCount = 1
		history.append(r)
	_list(); var call: Array = _plugin.calls[0]
	var body: String = JSON.stringify({"records": history})
	_plugin.paid_spend_event.emit(call[0], call[1], "ok", body)
	assert_true(_results[0].ok); assert_eq(_results[0].data.records.size(), 128)
	assert_true(BackendApiContracts.decode(body.to_utf8_buffer()).is_empty())


func _factory() -> Node:
	_wire = F.Transport.new(); _wire.sent = _sent; return _wire


func test_real_native_json_bridge_reaches_post_and_resolution_with_canonical_immutable_payload() -> void:
	var fixture = preload("res://test/helpers/paid_spend_fixture.gd")
	var model: Node = fixture.NativeStore.new(); model.account = _account; model.wait_ms = 1800000; add_child_autofree(model)
	_plugin.model = model
	var view: PaidProjection = PaidProjection.new(); view.configure(_account); add_child_autofree(view)
	var api: BackendApiClient = BackendApiClient.new(); _sent = []; api.configure(_account, _factory, BackendApiClient.MOCK_ORIGIN)
	var coordinator: PaidSpendCoordinator = PaidSpendCoordinator.new()
	assert_true(coordinator.configure(_account, api, _store, view)); add_child_autofree(api); add_child_autofree(coordinator)
	assert_true(coordinator.set_connected())
	for _i: int in 6: await get_tree().process_frame
	assert_true(coordinator.begin("character", "drag", 1))
	for _i: int in 12: await get_tree().process_frame
	assert_eq(_sent.size(), 1)
	var original: Dictionary = model.records.values()[0].meta
	assert_eq(BackendApiContracts.decode(_sent[0].body), Contracts.request(original))
	_wire.request_completed.emit(0, 200, ["Content-Type: application/json", "Cache-Control: no-store"], JSON.stringify(fixture.response(original)).to_utf8_buffer())
	for _i: int in 6: await get_tree().process_frame
	assert_eq(original.phase, "RESOLVED"); assert_eq(original.postCount, 1); assert_false(view.usable("drag"))


func _capture() -> Dictionary:
	var model: Node = preload("res://test/helpers/paid_spend_fixture.gd").NativeStore.new()
	model.account = _account; add_child_autofree(model); _plugin.model = model
	return _store.capture_intent("character", "drag", 1)


func test_original_intent_context_is_read_only_and_stale_session_never_enters_jni() -> void:
	var intent: Dictionary = _capture()
	assert_true(intent.is_read_only()); assert_eq(intent.uid, "owner-a"); assert_eq(intent.generation, 1)
	_account.switch("owner-b")
	var result: Dictionary = await _store.prepare_intent(intent)
	assert_eq(result.code, "stale_session"); assert_true(_plugin.calls.is_empty())
	assert_true(_plugin.model.records.is_empty())


func test_wrapper_reattachment_cannot_restore_previously_captured_intent() -> void:
	var intent: Dictionary = _capture()
	remove_child(_store); add_child(_store)
	var result: Dictionary = await _store.prepare_intent(intent)
	assert_eq(result.code, "stale_session"); assert_true(_plugin.calls.is_empty())
	assert_true(_plugin.model.records.is_empty())


func test_switch_between_jni_submission_and_deferred_native_authorization_rejects_original_lease() -> void:
	var intent: Dictionary = _capture()
	_prepare_captured(intent)
	assert_eq(_plugin.calls.size(), 1)
	assert_eq(_plugin.calls[0][5], PackedStringArray(["character", "drag", "1", "c".repeat(64)]))
	_account.switch("owner-b")
	for _i: int in 6: await get_tree().process_frame
	assert_eq(_results.size(), 1); assert_eq(_results[0].code, "stale_session")
	assert_true(_plugin.model.records.is_empty()); assert_false(_plugin.model.trace.has("prepare"))


func _prepare_captured(intent: Dictionary) -> void:
	_results.append(await _store.prepare_intent(intent))
