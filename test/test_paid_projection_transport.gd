extends GutTest
const M = preload("res://test/test_backend_api_client.gd")
const Client = preload("res://scripts/monetization/backend_api_client.gd")
const Account = preload("res://scripts/autoload/AccountService.gd")
const View = preload("res://scripts/monetization/paid_projection.gd")
const F = preload("res://test/helpers/paid_api_fixture.gd")
var _auth: M.AuthBackend
var _account: Account
var _api: Client
var _view: View
var _sent: Array[Dictionary]
var _wire: M.Transport
var _economy: Dictionary

func before_each() -> void:
	_economy = Economy.get("_data").to_dict().duplicate(true)
	_auth = M.AuthBackend.new(); _account = Account.new(); _account.configure_backend(_auth)
	add_child_autofree(_account); _account.sign_in()
	_view = View.new(); _view.configure(_account); add_child_autofree(_view); _view.set_connected()
	_sent = []; _api = Client.new(); _api.configure(_account, _factory, Client.MOCK_ORIGIN)
	assert_true(_api.configure_projection(_view)); add_child_autofree(_api)

func after_each() -> void:
	assert_eq(Economy.get("_data").to_dict(), _economy)
	assert_false(PurchaseService.REAL_PURCHASES_ENABLED)

func _factory() -> Node:
	_wire = M.Transport.new(); _wire.sent = _sent
	return _wire

func _reply(status: int = 200) -> void:
	_wire.request_completed.emit(0, status, M.HEADERS, JSON.stringify(F.full() if status == 200 else {"error": "unauthenticated"}).to_utf8_buffer())

func _dispatch() -> void:
	assert_gt(_api.paid_entitlements(), 0); _auth.reply()
	await get_tree().process_frame

func test_api_dispatch_epoch_rejects_pre_offline_response_then_fresh_full_restores() -> void:
	await _dispatch(); _reply(); assert_true(_view.usable("drag"))
	await _dispatch(); var old: M.Transport = _wire
	_view.set_offline(); _view.set_connected()
	old.request_completed.emit(0, 200, M.HEADERS, JSON.stringify(F.full()).to_utf8_buffer())
	assert_false(_view.usable("drag")); assert_eq(_sent.size(), 2)
	await _dispatch(); _reply(); assert_true(_view.usable("drag")); assert_eq(_sent.size(), 3)

func test_ticket_is_bound_at_dispatch_after_token_wait_not_request_creation() -> void:
	assert_gt(_api.paid_entitlements(), 0)
	_view.set_offline(); _view.set_connected(); assert_false(_view.usable("drag"))
	_auth.reply(); await get_tree().process_frame
	_reply(); assert_true(_view.usable("drag"))

func test_refresh_discards_old_attempt_and_uses_current_epoch() -> void:
	await _dispatch(); var old: RefCounted = _api.get("_active").projection_ticket
	_reply(401); assert_false(_view.accept(old, F.full()))
	_view.set_offline(); _view.set_connected(); _auth.reply(); await get_tree().process_frame
	assert_eq(_sent.size(), 2); _reply(); assert_true(_view.usable("drag"))

func test_offline_at_dispatch_blocks_transport_and_logout_during_reconciliation() -> void:
	_view.set_offline(); assert_gt(_api.paid_entitlements(), 0); _auth.reply(); await get_tree().process_frame
	assert_eq(_sent.size(), 0); assert_false(_view.usable("drag"))
	_view.set_connected(); await _dispatch(); var old: M.Transport = _wire
	_account.sign_out(); _auth.owner = "owner-b"; _account.sign_in(); _view.set_connected()
	old.request_completed.emit(0, 200, M.HEADERS, JSON.stringify(F.full()).to_utf8_buffer())
	assert_false(_view.usable("drag")); await _dispatch(); _reply(); assert_true(_view.usable("drag"))
