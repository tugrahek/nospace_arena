extends GutTest

const F = preload("res://test/helpers/purchase_coordinator_fixture.gd")
const S = preload("res://test/helpers/paid_spend_fixture.gd")
const Coordinator = preload("res://scripts/monetization/paid_spend_coordinator.gd")
const Api = preload("res://scripts/monetization/backend_api_client.gd")
const HEADERS: PackedStringArray = ["Content-Type: application/json", "Cache-Control: no-store"]
var _account: F.Account
var _store: S.NativeStore
var _view: PaidProjection
var _api: Api
var _coordinator: Coordinator
var _sent: Array[Dictionary]
var _wires: Array[F.Transport]
var _economy: Dictionary


func before_each() -> void:
	_economy = Economy.get("_data").to_dict().duplicate(true)
	_account = F.Account.new(); add_child_autofree(_account)
	_store = S.NativeStore.new(); _store.account = _account; _store.wait_ms = 1800000; add_child_autofree(_store)
	_view = PaidProjection.new(); _view.configure(_account); add_child_autofree(_view)
	_sent = []; _wires = []; _mount()


func _mount() -> void:
	_api = Api.new(); _api.configure(_account, _factory, Api.MOCK_ORIGIN)
	_coordinator = Coordinator.new(); assert_true(_coordinator.configure(_account, _api, _store, _view))
	add_child_autofree(_api); add_child_autofree(_coordinator)
	assert_true(_coordinator.set_connected())


func after_each() -> void:
	assert_eq(Economy.get("_data").to_dict(), _economy)
	assert_false(PurchaseService.REAL_PURCHASES_ENABLED)
	assert_eq(Api.TRUSTED_ORIGIN, "")


func _factory() -> Node:
	_store.trace.append("http")
	var wire: F.Transport = F.Transport.new(); wire.sent = _sent; _wires.append(wire); return wire


func _frames() -> void:
	for _i: int in 6: await get_tree().process_frame


func _record() -> Dictionary:
	return _store.records.values()[0].meta


func _reply(status: int, data: Dictionary, result: int = 0) -> void:
	_wires.back().request_completed.emit(result, status, HEADERS, JSON.stringify(data).to_utf8_buffer())


func _begin() -> void:
	await _frames()
	assert_true(_coordinator.begin("character", "drag", 1)); await _frames()


func test_preparation_and_single_use_permit_precede_http_and_duplicate_begin_is_blocked() -> void:
	await _begin()
	assert_eq(_sent.size(), 1)
	assert_lt(_store.trace.find("prepare"), _store.trace.find("permit"))
	assert_lt(_store.trace.find("permit"), _store.trace.find("consume"))
	assert_lt(_store.trace.find("consume"), _store.trace.find("http"))
	assert_false(_coordinator.begin("character", "drag", 1))
	assert_eq(BackendApiContracts.decode(_sent[0].body), S.Contracts.request(_record()))


func test_lost_prepare_ack_preserves_native_identity_without_post_or_automatic_replacement() -> void:
	_store.simulate_lost_prepare = true
	await _begin(); assert_true(_sent.is_empty()); assert_eq(_store.records.size(), 1)
	var id: String = _record().requestId
	_store.simulate_lost_prepare = false
	assert_true(_coordinator.begin("character", "drag", 1)); await _frames()
	assert_eq(_record().requestId, id); assert_eq(_store.records.size(), 1); assert_eq(_sent.size(), 1)


func test_failed_durable_permit_or_consume_cannot_create_http() -> void:
	_store.fail = "permit"; await _begin()
	assert_true(_sent.is_empty()); assert_eq(_record().postCount, 0)
	assert_eq(_record().phase, "PAUSED")


func test_offline_reconnect_while_permit_pending_burns_count_without_dispatch() -> void:
	_store.pause = "permit"; await _begin()
	assert_true(_sent.is_empty())
	_coordinator.set_offline(); _coordinator.set_connected()
	_store.released.emit(); await _frames()
	assert_eq(_record().postCount, 1); assert_true(_sent.is_empty())
	assert_false(_view.usable("drag"))
	_store.pause = ""; _store.wait_ms = 0; _record().waitMs = 0
	_coordinator.wake(); await _frames()
	assert_true(_sent.back().url.contains("/v1/paid-unlocks/")); assert_eq(_record().requestId, "0".repeat(63) + "1")


func test_logout_during_native_consume_prevents_http_and_keeps_original_owner_record() -> void:
	_store.pause = "consume"; await _begin(); assert_eq(_record().postCount, 1)
	_account.switch("owner-b"); _store.released.emit(); await _frames()
	assert_true(_sent.is_empty()); assert_eq(_store.records.values()[0].owner, "owner-a")
	assert_false(_view.usable("drag"))


func test_ambiguous_post_then_receipt_404_retries_only_original_identity_and_payload() -> void:
	await _begin(); var original: PackedByteArray = _sent[0].body.duplicate()
	_reply(0, {}, HTTPRequest.RESULT_TIMEOUT); await _frames()
	assert_eq(_record().phase, "AMBIGUOUS"); assert_eq(_store.records.size(), 1)
	_record().waitMs = 0; _coordinator.wake(); await _frames()
	assert_true(_sent.back().url.ends_with(_record().requestId)); assert_eq(_record().lookupCount, 1)
	_reply(404, {"error": "not-found"}); await _frames()
	assert_eq(_record().reason, "receipt_unknown"); assert_eq(_record().phase, "AMBIGUOUS")
	_record().waitMs = 0; _coordinator.wake(); await _frames()
	assert_eq(_sent.back().body, original); assert_eq(_record().postCount, 2); assert_eq(_store.records.size(), 1)


func test_process_restart_resumes_lookup_without_generating_a_new_request() -> void:
	await _begin(); var id: String = _record().requestId
	_coordinator.queue_free(); _api.queue_free(); await _frames()
	_record().waitMs = 0; _mount(); await _frames()
	assert_eq(_record().requestId, id); assert_eq(_store.records.size(), 1)
	assert_true(_sent.back().url.ends_with(id)); assert_eq(_record().lookupCount, 1)


func test_terminal_business_outcome_resolves_but_does_not_establish_current_entitlement() -> void:
	await _begin()
	_reply(200, S.response(_record(), "purchased")); await _frames()
	assert_eq(_record().phase, "RESOLVED"); assert_eq(_record().outcome, "purchased")
	assert_false(_view.usable("drag"))
	_coordinator.wake(); await _frames(); assert_eq(_sent.size(), 1)
	assert_eq(_store.records.size(), 1)


func test_all_business_outcomes_are_terminal_without_earned_fallback() -> void:
	for outcome: String in ["already-owned", "insufficient-balance", "catalog-changed"]:
		await _frames(); assert_true(_coordinator.begin("character", "drag", 1)); await _frames()
		var active: Dictionary = _store.records.values().back().meta
		_reply(200, S.response(active, outcome)); await _frames()
		assert_eq(active.phase, "RESOLVED"); assert_eq(active.outcome, outcome)
	assert_eq(_sent.size(), 3)


func test_mismatched_receipt_payload_never_reaches_projection_or_resolves_journal() -> void:
	await _begin(); _reply(0, {}, HTTPRequest.RESULT_TIMEOUT); await _frames()
	_record().waitMs = 0; _coordinator.wake(); await _frames()
	var wrong: Dictionary = S.response(_record()); wrong.historicalOutcome.request.catalogVersion = 2
	wrong.historicalOutcome.evaluatedCatalogVersion = 2
	_reply(200, wrong); await _frames()
	assert_eq(_record().phase, "REVIEW"); assert_true(_view.snapshot().wallet.is_empty()); assert_false(_view.usable("drag"))


func test_integrity_error_stops_dispatch_without_deleting_record_or_resetting_budget() -> void:
	await _begin(); _reply(409, {"error": "request-conflict"}); await _frames()
	assert_eq(_record().phase, "REVIEW"); assert_eq(_record().postCount, 1)
	_coordinator.wake(); await _frames(); assert_eq(_sent.size(), 1); assert_eq(_store.records.size(), 1)


func test_exhausted_lookup_budget_pauses_without_infinite_reconciliation() -> void:
	await _begin(); _reply(0, {}, HTTPRequest.RESULT_TIMEOUT); await _frames()
	_record().lookupCount = 10; _record().waitMs = 0
	_coordinator.wake(); await _frames()
	assert_eq(_record().phase, "PAUSED"); assert_eq(_sent.size(), 1)
	_coordinator.wake(); await _frames(); assert_eq(_sent.size(), 1)


func test_no_offline_begin_and_reconnect_alone_grants_nothing() -> void:
	_coordinator.set_offline()
	assert_false(_coordinator.begin("character", "drag", 1)); assert_true(_store.records.is_empty())
	assert_true(_coordinator.set_connected()); assert_false(_view.usable("drag"))


func test_begin_owner_a_cannot_prepare_under_owner_b_after_deferred_account_switch() -> void:
	await _frames()
	assert_true(_coordinator.begin("character", "drag", 1))
	_account.switch("owner-b")
	assert_true(_coordinator.set_connected())
	await _frames()
	assert_true(_store.records.is_empty(), "A's intent must not create B's PREPARED record")
	assert_false(_store.trace.has("prepare"), "Stale deferred intent must stop before journal IO")
	assert_false(_store.trace.has("permit"), "Misattributed intent must not consume a permit")
	assert_true(_sent.is_empty(), "B's resume must not dispatch A's intent")
	_coordinator.wake(); await _frames()
	assert_true(_store.records.is_empty()); assert_true(_sent.is_empty())


func _assert_no_preparation_or_dispatch() -> void:
	assert_true(_store.records.is_empty())
	assert_false(_store.trace.has("prepare")); assert_false(_store.trace.has("permit"))
	assert_false(_store.trace.has("consume")); assert_true(_sent.is_empty())


func test_logout_before_deferred_preparation_stops_before_journal_io() -> void:
	await _frames(); assert_true(_coordinator.begin("character", "drag", 1))
	_account.switch(); await _frames()
	_assert_no_preparation_or_dispatch()


func test_same_uid_new_generation_cannot_adopt_deferred_intent() -> void:
	await _frames(); assert_true(_coordinator.begin("character", "drag", 1))
	_account.switch(); _account.switch("owner-a"); _coordinator.set_connected()
	await _frames(); _coordinator.wake(); await _frames()
	_assert_no_preparation_or_dispatch()


func test_offline_invalidation_and_reconnect_before_deferred_preparation_cannot_revive_intent() -> void:
	await _frames(); assert_true(_coordinator.begin("character", "drag", 1))
	_coordinator.set_offline(); _coordinator.set_connected()
	await _frames(); _coordinator.wake(); await _frames()
	_assert_no_preparation_or_dispatch(); assert_false(_view.usable("drag"))


func test_account_change_between_script_validation_and_native_authorization_cannot_substitute_owner() -> void:
	_store.before_authorization = func() -> void: _account.switch("owner-b")
	await _begin(); _coordinator.set_connected(); _coordinator.wake(); await _frames()
	_assert_no_preparation_or_dispatch()


func test_account_change_during_asynchronous_preparation_cannot_create_or_resume_b_record() -> void:
	_store.pause = "prepare"; await _begin()
	_account.switch("owner-b"); _coordinator.set_connected(); _store.released.emit()
	await _frames(); _coordinator.wake(); await _frames()
	assert_true(_store.records.is_empty()); assert_false(_store.trace.has("permit"))
	assert_false(_store.trace.has("consume")); assert_true(_sent.is_empty())


func test_original_owner_commit_before_switch_stays_isolated_and_cannot_dispatch_for_b() -> void:
	_store.after_prepare = func() -> void: _account.switch("owner-b")
	await _begin(); _coordinator.set_connected(); _coordinator.wake(); await _frames()
	assert_eq(_store.records.size(), 1); assert_eq(_store.records.values()[0].owner, "owner-a")
	assert_eq(_record().phase, "PREPARED"); assert_eq(_record().postCount, 0); assert_eq(_record().lookupCount, 0)
	assert_false(_store.trace.has("permit")); assert_false(_store.trace.has("consume")); assert_true(_sent.is_empty())
	var listed: Dictionary = await _store.execute("list")
	assert_true(listed.data.records.is_empty())
