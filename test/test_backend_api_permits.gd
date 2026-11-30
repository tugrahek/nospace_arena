extends GutTest

const F = preload("res://test/helpers/purchase_coordinator_fixture.gd")
const Api = preload("res://scripts/monetization/backend_api_client.gd")
const ID: String = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const HEADERS: PackedStringArray = ["Content-Type: application/json", "Cache-Control: no-store"]
var _account: F.Account
var _api: Api
var _sent: Array[Dictionary]
var _transports: Array[F.Transport]
var _results: Array[StringName]
var _used: Dictionary
var _pause: bool
signal permit_released


func before_each() -> void:
	_sent = []; _transports = []; _results = []; _used = {&"verify": 0, &"status": 0}; _pause = false
	_account = F.Account.new(); add_child_autofree(_account)
	_api = Api.new(); _api.configure(_account, _factory, Api.MOCK_ORIGIN)
	_api.configure_attempt_permit(_permit); add_child_autofree(_api)
	_api.request_completed.connect(func(_r: int, _u: String, _g: int, _o: StringName, code: StringName, _d: Dictionary) -> void: _results.append(code))


func _factory() -> Node:
	var t: F.Transport = F.Transport.new(); t.sent = _sent; _transports.append(t); return t


func _permit(_r: int, _a: int, op: StringName, _fields: Dictionary) -> bool:
	if _pause: await permit_released
	var maximum: int = 5 if op == &"verify" else 10
	if _used[op] >= maximum: return false
	_used[op] += 1
	return true


func _frames() -> void:
	for _i: int in 4: await get_tree().process_frame


func _unauthenticated() -> void:
	_transports.back().request_completed.emit(0, 401, HEADERS, '{"error":"unauthenticated"}'.to_utf8_buffer())


func test_five_actual_verify_dispatches_include_401_retries_and_stop_before_sixth() -> void:
	for _i: int in 3:
		assert_gt(_api.verify_purchase(ID, "coins_500", "synthetic-token"), 0); await _frames()
		_unauthenticated(); await _frames()
		if _used[&"verify"] < 5: _unauthenticated(); await _frames()
	assert_eq(_used[&"verify"], 5); assert_eq(_sent.size(), 5)
	assert_eq(_results.back(), &"permit_unavailable")
	for sent: Dictionary in _sent: assert_eq(sent.body, _sent[0].body)
	assert_eq(_account.forced.count(true), 3)


func test_status_retries_consume_ten_actual_dispatches_and_never_send_eleventh() -> void:
	for _i: int in 5:
		assert_gt(_api.checkout_status(ID), 0); await _frames()
		_unauthenticated(); await _frames(); _unauthenticated(); await _frames()
	assert_gt(_api.checkout_status(ID), 0); await _frames()
	assert_eq(_used[&"status"], 10); assert_eq(_sent.size(), 10)
	assert_eq(_results.back(), &"permit_unavailable")


func test_failed_durable_permit_creates_no_transport_or_authorization_header() -> void:
	_used[&"verify"] = 5
	_api.verify_purchase(ID, "coins_500", "synthetic-token"); await _frames()
	assert_true(_sent.is_empty()); assert_true(_transports.is_empty())
	assert_eq(_results, [&"permit_unavailable"])


func test_account_switch_while_permit_is_pending_prevents_http_dispatch() -> void:
	_pause = true
	_api.verify_purchase(ID, "coins_500", "synthetic-token"); await _frames()
	_account.switch("owner-b"); permit_released.emit(); await _frames()
	assert_true(_sent.is_empty()); assert_true(_results.is_empty())
	assert_true(_api.get("_active").is_empty())
