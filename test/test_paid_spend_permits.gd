extends GutTest

const F = preload("res://test/helpers/purchase_coordinator_fixture.gd")
const P = preload("res://test/helpers/paid_api_fixture.gd")
const Api = preload("res://scripts/monetization/backend_api_client.gd")
const HEADERS: PackedStringArray = ["Content-Type: application/json", "Cache-Control: no-store"]
signal released
var _account: F.Account
var _view: PaidProjection
var _api: Api
var _sent: Array[Dictionary]
var _wires: Array[F.Transport]
var _used: Dictionary
var _tickets: Dictionary
var _codes: Array[StringName]
var _pause: String
var _failure_mode: String
var _reused: bool
var _factory_action: String


func before_each() -> void:
	_sent = []; _wires = []; _codes = []; _used = {&"paid_unlock": 0, &"paid_receipt": 0}
	_tickets = {}; _pause = ""; _failure_mode = ""; _reused = false
	_factory_action = ""
	_account = F.Account.new(); add_child_autofree(_account)
	_view = PaidProjection.new(); _view.configure(_account); add_child_autofree(_view); _view.set_connected()
	_api = Api.new(); _api.configure(_account, _factory, Api.MOCK_ORIGIN); _api.configure_projection(_view)
	assert_true(_api.configure_paid_permits(_reserve, _consume)); add_child_autofree(_api)
	_api.request_completed.connect(func(_r: int, _u: String, _g: int, _op: StringName, code: StringName, _d: Dictionary) -> void: _codes.append(code))


func _factory() -> Node:
	if _factory_action == "offline": _view.set_offline(); _view.set_connected()
	if _factory_action == "logout": _account.switch("owner-b")
	var t: F.Transport = F.Transport.new(); t.sent = _sent; _wires.append(t); return t


func _reserve(request: int, attempt: int, op: StringName, fields: Dictionary, epoch: int) -> Dictionary:
	var maximum: int = 5 if op == &"paid_unlock" else 10
	if _used[op] >= maximum or _failure_mode == "reserve": return {}
	_used[op] += 1
	var ticket: String = "%064x" % (_used.paid_unlock + _used.paid_receipt)
	_tickets[ticket] = {"request": request, "attempt": attempt, "op": op, "fields": P.request(), "epoch": epoch}
	if _pause == "reserve": await released
	var original: Dictionary = P.request(); original.requestId = fields.requestId
	return {"ticket": ticket, "fields": original}


func _consume(request: int, attempt: int, op: StringName, fields: Dictionary, epoch: int, ticket: String) -> bool:
	if _pause == "consume": await released
	if not _tickets.has(ticket) or _failure_mode == "consume": return false
	var binding: Dictionary = _tickets[ticket]; _tickets.erase(ticket)
	if _reused: return false
	return binding == {"request": request, "attempt": attempt, "op": op, "fields": fields, "epoch": epoch}


func _frames() -> void:
	for _i: int in 5: await get_tree().process_frame


func _unauthenticated() -> void:
	_wires.back().request_completed.emit(0, 401, HEADERS, '{"error":"unauthenticated"}'.to_utf8_buffer())


func test_post_cap_includes_each_401_refresh_dispatch() -> void:
	for _i: int in 3:
		assert_gt(_api.paid_unlock(P.ID, "character", "drag", 1), 0); await _frames()
		_unauthenticated(); await _frames()
		if _used.paid_unlock < 5: _unauthenticated(); await _frames()
	assert_eq(_used.paid_unlock, 5); assert_eq(_sent.size(), 5); assert_eq(_codes.back(), &"permit_unavailable")
	for sent: Dictionary in _sent: assert_eq(sent.body, _sent[0].body)


func test_receipt_cap_includes_each_401_refresh_dispatch() -> void:
	for _i: int in 5:
		assert_gt(_api.paid_unlock_receipt(P.ID), 0); await _frames()
		_unauthenticated(); await _frames(); _unauthenticated(); await _frames()
	assert_gt(_api.paid_unlock_receipt(P.ID), 0); await _frames()
	assert_eq(_used.paid_receipt, 10); assert_eq(_sent.size(), 10); assert_eq(_codes.back(), &"permit_unavailable")


func test_offline_reconnect_during_durable_reserve_cannot_rebind_consumed_budget() -> void:
	_pause = "reserve"
	_api.paid_unlock(P.ID, "character", "drag", 1); await _frames()
	_view.set_offline(); _view.set_connected(); released.emit(); await _frames()
	assert_true(_sent.is_empty()); assert_eq(_used.paid_unlock, 1); assert_eq(_tickets.size(), 1)
	assert_eq(_codes.back(), &"permit_unavailable")


func test_offline_reconnect_during_consume_cannot_dispatch_with_new_epoch() -> void:
	_pause = "consume"
	_api.paid_unlock(P.ID, "character", "drag", 1); await _frames()
	_view.set_offline(); _view.set_connected(); released.emit(); await _frames()
	assert_true(_sent.is_empty()); assert_eq(_used.paid_unlock, 1); assert_true(_tickets.is_empty())


func test_logout_during_reserve_or_consume_rejects_old_session() -> void:
	_pause = "reserve"
	_api.paid_unlock(P.ID, "character", "drag", 1); await _frames()
	_account.switch("owner-b"); released.emit(); await _frames()
	assert_true(_sent.is_empty()); assert_true(_codes.is_empty()); assert_eq(_used.paid_unlock, 1)


func test_failure_modeed_or_reused_permit_and_missing_journal_configuration_never_send() -> void:
	_failure_mode = "consume"; _api.paid_unlock(P.ID, "character", "drag", 1); await _frames()
	assert_true(_sent.is_empty()); assert_eq(_used.paid_unlock, 1)
	_failure_mode = ""; _reused = true; _api.paid_unlock(P.ID, "character", "drag", 1); await _frames()
	assert_true(_sent.is_empty()); assert_eq(_used.paid_unlock, 2)
	var raw: Api = Api.new(); raw.configure(_account, _factory, Api.MOCK_ORIGIN); add_child_autofree(raw)
	assert_eq(raw.paid_unlock(P.ID, "character", "drag", 1), 0); assert_eq(raw.paid_unlock_receipt(P.ID), 0)


func test_receipt_full_payload_mismatch_is_integrity_failure_modeure_before_projection_acceptance() -> void:
	_api.paid_unlock_receipt(P.ID); await _frames()
	var wrong: Dictionary = P.result(); wrong.historicalOutcome.request.itemId = "halt"; wrong.currentEntitlement.itemId = "halt"
	_wires.back().request_completed.emit(0, 200, HEADERS, JSON.stringify(wrong).to_utf8_buffer())
	assert_eq(_codes.back(), &"spending_integrity_conflict"); assert_true(_view.snapshot().wallet.is_empty())


func test_refresh_after_offline_needs_a_new_current_epoch_permit_and_ticket() -> void:
	_api.paid_unlock(P.ID, "character", "drag", 1); await _frames()
	var old: RefCounted = _api.get("_active").projection_ticket
	_unauthenticated(); _view.set_offline(); _view.set_connected(); await _frames()
	assert_eq(_used.paid_unlock, 2); assert_eq(_sent.size(), 2)
	assert_false(_view.accept(old, P.result())); assert_false(_view.usable("drag"))


func test_reentrant_factory_connectivity_change_cannot_use_consumed_old_epoch_permit() -> void:
	_factory_action = "offline"
	_api.paid_unlock(P.ID, "character", "drag", 1); await _frames()
	assert_true(_sent.is_empty()); assert_eq(_used.paid_unlock, 1); assert_true(_tickets.is_empty())
	assert_eq(_codes.back(), &"projection_unavailable")


func test_reentrant_factory_logout_cannot_dispatch_or_deliver_stale_authority() -> void:
	_factory_action = "logout"
	_api.paid_unlock(P.ID, "character", "drag", 1); await _frames()
	assert_true(_sent.is_empty()); assert_eq(_used.paid_unlock, 1); assert_true(_codes.is_empty())
