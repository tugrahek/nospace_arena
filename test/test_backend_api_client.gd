extends GutTest

const Client = preload("res://scripts/monetization/backend_api_client.gd")
const Service = preload("res://scripts/autoload/AccountService.gd")
const ID: String = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const BINDING: String = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
const HEADERS: PackedStringArray = ["Content-Type: application/json; charset=utf-8", "Cache-Control: no-store"]

class AuthBackend extends "res://scripts/monetization/account_backend.gd":
	var requests: Array[Dictionary] = []
	var owner: String = "owner-a"
	var immediate: bool = false
	func initialize(request: int, generation: int) -> void:
		account_event.emit(request, generation, &"initialized", "", "")
	func sign_in(request: int, generation: int) -> void:
		account_event.emit(request, generation, &"signed_in", owner, "")
	func sign_out(request: int, generation: int) -> void:
		account_event.emit(request, generation, &"logged_out", "", "")
	func request_id_token(request: int, generation: int, forced: bool) -> void:
		requests.append({"request": request, "generation": generation, "forced": forced})
		if immediate: reply()
	func reply(kind: StringName = &"token_received", token: String = "synthetic.firebase.token") -> void:
		var context: Dictionary = requests.back()
		account_event.emit(context.request, context.generation, kind, owner, token)

class Transport extends Node:
	signal request_completed(result: int, status: int, headers: PackedStringArray, body: PackedByteArray)
	var sent: Array[Dictionary]
	var cancelled: bool = false
	var immediate_error: int = OK
	func request_raw(url: String, headers: PackedStringArray, method: int, body: PackedByteArray) -> int:
		sent.append({"url": url, "headers": headers.duplicate(), "method": method, "body": body.duplicate()})
		return immediate_error
	func cancel_request() -> void:
		cancelled = true

var _client: Client
var _account: Service
var _auth: AuthBackend
var _sent: Array[Dictionary]
var _responses: Array[Dictionary]
var _transports: Array[Transport]
var _cancelled: Array[int]
var _economy: Dictionary
var _paid_view: PaidProjection


func before_each() -> void:
	_sent = []; _responses = []; _transports = []; _cancelled = []
	_economy = Economy.get("_data").to_dict().duplicate(true)
	_auth = AuthBackend.new()
	_account = Service.new()
	assert_true(_account.configure_backend(_auth))
	add_child_autofree(_account)
	_account.sign_in()
	_client = Client.new()
	assert_true(_client.configure(_account, _factory, Client.MOCK_ORIGIN))
	assert_true(_client.configure_attempt_permit(func(_r: int, _a: int, _op: StringName, _f: Dictionary) -> bool: return true))
	_paid_view = PaidProjection.new(); _paid_view.configure(_account); add_child_autofree(_paid_view); _paid_view.set_connected()
	assert_true(_client.configure_projection(_paid_view))
	assert_true(_client.configure_paid_permits(_paid_grant, _paid_consume))
	add_child_autofree(_client)
	_client.request_completed.connect(_record)
	_client.request_cancelled.connect(func(request: int) -> void: _cancelled.append(request))


func _paid_grant(_r: int, _a: int, _op: StringName, fields: Dictionary, _epoch: int) -> Dictionary:
	return {"ticket": ID, "fields": {"requestId": fields.requestId, "itemKind": "character", "itemId": "drag", "catalogVersion": 1}}


func _paid_consume(_r: int, _a: int, _op: StringName, _fields: Dictionary, _epoch: int, _ticket: String) -> bool:
	return true


func after_each() -> void:
	assert_eq(Economy.get("_data").to_dict(), _economy, "No wallet/save mutation")
	assert_false(PurchaseService.REAL_PURCHASES_ENABLED)


func _factory() -> Node:
	var transport: Transport = Transport.new()
	transport.sent = _sent
	_transports.append(transport)
	return transport


func _record(request: int, uid: String, generation: int, operation: StringName, result: StringName, data: Dictionary) -> void:
	_responses.append({"request": request, "uid": uid, "generation": generation, "operation": operation, "result": result, "data": data})


func _authenticate(kind: StringName = &"token_received", token: String = "synthetic.firebase.token") -> void:
	_auth.reply(kind, token)
	await get_tree().process_frame


func _respond(status: int, data: Variant, headers: PackedStringArray = HEADERS, result: int = HTTPRequest.RESULT_SUCCESS) -> void:
	_transports.back().request_completed.emit(result, status, headers, JSON.stringify(data).to_utf8_buffer())


func _wallet() -> Dictionary:
	return {"paidBalance": 0, "version": 0, "status": "active", "updatedAt": null}


func test_all_five_endpoints_and_success_correlations() -> void:
	var cases: Array = [
		["account_binding", [], "/v1/account-binding", {"accountBinding": BINDING}],
		["create_checkout_intent", ["coins_500"], "/v1/checkout-intents", {"intentId": ID, "sku": "coins_500", "obfuscatedAccountId": BINDING, "obfuscatedProfileId": ID, "expiresAt": "2026-11-28T10:00:00.000Z"}],
		["verify_purchase", [ID, "coins_500", "synthetic-play-token"], "/v1/purchases/verify", {"outcome": "pending"}],
		["paid_wallet", [], "/v1/paid-wallet", _wallet()],
		["checkout_status", [ID], "/v1/checkout-intents/" + ID + "/status", {"intentId": ID, "intentStatus": "claimed", "expiresAt": "2026-11-28T10:00:00.000Z", "wallet": _wallet(), "historicalCredit": null, "purchaseStatus": null, "consumptionStatus": null}],
	]
	for item: Array in cases:
		var request: int = _client.callv(item[0], item[1])
		assert_gt(request, 0)
		await _authenticate()
		assert_eq(_sent.back().url, Client.MOCK_ORIGIN + item[2])
		assert_has(_sent.back().headers, "Authorization: Bearer synthetic.firebase.token")
		_respond(200, item[3])
		assert_eq(_responses.back().result, &"ok")
		assert_eq(_responses.back().request, request)
		assert_eq(_responses.back().uid, "owner-a")
		assert_eq(_responses.back().generation, 1)
		assert_eq(_responses.back().data, item[3])
		assert_true(_client.get("_active").is_empty())
	assert_eq(_sent[3].method, HTTPClient.METHOD_GET)
	assert_eq(_sent[3].body.size(), 0)


func test_missing_configuration_origin_injection_and_auth_unavailability() -> void:
	assert_true(Client._https_origin(Client.MOCK_ORIGIN))
	assert_false(Client._https_origin(Client.MOCK_ORIGIN + "\n"))
	var disabled: Client = Client.new()
	add_child_autofree(disabled)
	assert_false(disabled.is_available())
	assert_eq(disabled.paid_wallet(), 0)
	for origin: String in ["http://api.nospace.invalid", "https://api.nospace.invalid:444", "https://api.nospace.invalid:443", "https://api.nospace.invalid.evil", "https://user@api.nospace.invalid", "https://api.nospace.invalid/path", "https://api.nospace.invalid?x=1", "https://api.nospace.invalid#x"]:
		var candidate: Client = Client.new()
		assert_false(candidate.configure(_account, _factory, origin))
		candidate.free()
	var candidate: Client = Client.new()
	assert_false(candidate.configure(_account, Callable(), Client.MOCK_ORIGIN), "mock origin cannot activate real transport")
	candidate.free()
	assert_false(_client.configure(_account, _factory, Client.MOCK_ORIGIN))
	_account.sign_out()
	assert_eq(_client.paid_wallet(), 0)
	assert_eq(_sent.size(), 0)


func test_real_http_policy_is_bounded_and_redirects_disabled_without_network() -> void:
	var tls: TLSOptions = Client.tls_options()
	assert_false(tls.is_unsafe_client())
	assert_eq(tls.get_common_name_override(), "")
	assert_null(tls.get_trusted_ca_chain(), "default trusted CA list")
	var http: HTTPRequest = Client.new_http_request()
	assert_eq(http.timeout, 30.0)
	assert_eq(http.body_size_limit, 65536)
	assert_eq(http.max_redirects, 0)
	assert_false(http.accept_gzip)
	assert_eq(http.download_file, "")
	http.free()


func test_trusted_401_refreshes_once_with_identical_claim_and_drops_old_attempt() -> void:
	var request: int = _client.verify_purchase(ID, "coins_500", "synthetic-play-token")
	await _authenticate()
	_respond(401, {"error": "unauthenticated"})
	assert_eq(_auth.requests.size(), 2)
	assert_false(_auth.requests[0].forced); assert_true(_auth.requests[1].forced)
	await _authenticate(&"token_received", "refreshed.firebase.token")
	assert_eq(_sent.size(), 2)
	assert_eq(_sent[0].body, _sent[1].body)
	assert_eq(_sent[0].url, _sent[1].url)
	assert_eq(_sent[0].method, _sent[1].method)
	assert_has(_sent[1].headers, "Authorization: Bearer refreshed.firebase.token")
	_client._on_http_completed(0, 200, HEADERS, '{"outcome":"cancelled"}'.to_utf8_buffer(), request, 1)
	assert_eq(_responses.size(), 0)
	_respond(401, {"error": "unauthenticated"})
	assert_eq(_responses.back().result, &"unauthenticated")
	assert_eq(_auth.requests.size(), 2)
	assert_true(_responses.back().data.is_empty())


func test_refresh_failure_stops_without_resubmission() -> void:
	_client.paid_wallet(); await _authenticate()
	_respond(401, {"error": "unauthenticated"})
	await _authenticate(&"token_unavailable")
	assert_eq(_responses.back().result, &"authentication_unavailable")
	assert_eq(_sent.size(), 1)
	assert_eq(_auth.requests.size(), 2)


func test_untrusted_401s_do_not_refresh_or_expose_error_data() -> void:
	for data: Variant in [{"error": "unauthenticated", "secret": "canary"}, {"error": "raw-secret"}, "<html>canary</html>"]:
		_client.paid_wallet(); await _authenticate()
		_respond(401, data)
		assert_false(_auth.requests.back().forced)
		assert_eq(_responses.back().result, &"transport_unknown")
	assert_false(str(_responses).contains("canary"))


func test_non_json_timeout_tls_redirect_oversize_and_bad_headers_are_ambiguous() -> void:
	var probes: Array = [
		[HTTPRequest.RESULT_TIMEOUT, 0, HEADERS, PackedByteArray()],
		[HTTPRequest.RESULT_TLS_HANDSHAKE_ERROR, 0, HEADERS, PackedByteArray()],
		[0, 302, PackedStringArray(["Location: https://evil.invalid"]), PackedByteArray()],
		[0, 400, PackedStringArray(["Content-Type: text/html"]), "<html>canary</html>".to_utf8_buffer()],
		[0, 401, HEADERS, '{"error":"unauthenticated"'.to_utf8_buffer()],
		[0, 401, HEADERS, '<html>canary</html>'.to_utf8_buffer()],
		[0, 200, HEADERS, "x".repeat(65537).to_utf8_buffer()],
		[0, 401, PackedStringArray(["Content-Type: application/json"]), '{"error":"unauthenticated"}'.to_utf8_buffer()],
		[0, 401, HEADERS + PackedStringArray(["Content-Type: application/json"]), '{"error":"unauthenticated"}'.to_utf8_buffer()],
		[0, 401, HEADERS + PackedStringArray(["Content-Encoding: gzip"]), '{"error":"unauthenticated"}'.to_utf8_buffer()],
		[0, 401, PackedStringArray(["Content-Type: application/json\n", "Cache-Control: no-store"]), '{"error":"unauthenticated"}'.to_utf8_buffer()],
	]
	for probe: Array in probes:
		_client.verify_purchase(ID, "coins_500", "synthetic-play-token"); await _authenticate()
		_transports.back().request_completed.emit(probe[0], probe[1], probe[2], probe[3])
		assert_eq(_responses.back().result, &"transport_unknown")
		assert_true(_responses.back().data.is_empty())
	assert_eq(_sent.size(), probes.size(), "ambiguous verification never auto-retries")
	assert_eq(_auth.requests.size(), probes.size())
	assert_false(str(_responses).contains("canary"))
	assert_false(str(_responses).contains("synthetic-play-token"))


func test_logout_during_http_discards_response_and_cancels_transport() -> void:
	var request: int = _client.paid_wallet(); await _authenticate()
	var old: Transport = _transports.back()
	_account.sign_out()
	assert_eq(_cancelled, [request])
	assert_true(old.cancelled)
	old.request_completed.emit(0, 200, HEADERS, JSON.stringify(_wallet()).to_utf8_buffer())
	assert_eq(_responses.size(), 0)
	assert_true(_client.get("_active").is_empty())


func test_account_switch_during_refresh_never_sends_old_claim_as_new_owner() -> void:
	var first: int = _client.verify_purchase(ID, "coins_500", "original-secret"); await _authenticate()
	_respond(401, {"error": "unauthenticated"})
	_account.sign_out(); _auth.owner = "owner-b"; _account.sign_in()
	await _authenticate()
	assert_eq(_sent.size(), 1)
	assert_eq(_cancelled, [first])
	var next: int = _client.paid_wallet(); await _authenticate()
	_respond(200, _wallet())
	assert_eq(_responses.size(), 1)
	assert_eq(_responses[0].uid, "owner-b")
	assert_eq(_responses[0].generation, 2)
	assert_eq(_responses[0].request, next)
	assert_eq(_sent[1].body.size(), 0)


func test_logout_before_token_delivery_and_deferred_callback_is_safe() -> void:
	var request: int = _client.paid_wallet()
	_auth.reply()
	_account.sign_out()
	await get_tree().process_frame
	assert_eq(_sent.size(), 0)
	assert_eq(_responses.size(), 0)
	assert_eq(_cancelled, [request])


func test_synchronous_token_completion_and_busy_request() -> void:
	_auth.immediate = true
	assert_gt(_client.paid_wallet(), 0)
	assert_eq(_client.account_binding(), 0)
	await get_tree().process_frame
	assert_eq(_sent.size(), 1)
	_respond(200, _wallet())
	assert_eq(_responses.size(), 1)


func test_token_header_injection_and_oversize_are_not_dispatched() -> void:
	for token: String in ["", "secret\r\nX: injected", "a".repeat(8192), "bad bearer token"]:
		_client.paid_wallet(); await _authenticate(&"token_received", token)
		assert_eq(_responses.back().result, &"authentication_unavailable")
	assert_eq(_sent.size(), 0)
	assert_false(str(_responses).contains("injected"))


func test_runtime_dto_contradiction_and_invalid_enums_never_escape() -> void:
	for data: Dictionary in [{"paidBalance": 9007199254740992, "version": 0, "status": "active", "updatedAt": null},
		{"paidBalance": 0, "version": 0, "status": "canary", "updatedAt": null}]:
		_client.paid_wallet(); await _authenticate()
		_respond(200, data)
		assert_eq(_responses.back().result, &"transport_unknown")
		assert_true(_responses.back().data.is_empty())
	assert_false(str(_responses).contains("canary"))


func test_known_backend_errors_are_sanitized_and_do_not_retry() -> void:
	for item: Array in [[429, "rate-limited"], [503, "authentication-unavailable"], [404, "not-found"]]:
		_client.paid_wallet(); await _authenticate()
		_respond(item[0], {"error": item[1]})
		assert_eq(_responses.back().result, StringName(item[1]))
		assert_true(_responses.back().data.is_empty())
	assert_eq(_sent.size(), 3)


func test_wrong_token_request_owner_and_generation_do_not_dispatch() -> void:
	var request: int = _client.paid_wallet()
	var token_request: int = _auth.requests.back().request
	_client._on_token_received(token_request + 1000, "owner-a", 1, "unknown.secret")
	await get_tree().process_frame
	assert_eq(_sent.size(), 0)
	_client._on_token_received(token_request, "owner-b", 1, "wrong.owner.secret")
	await get_tree().process_frame
	assert_eq(_cancelled, [request])
	assert_eq(_sent.size(), 0)
	request = _client.paid_wallet(); token_request = _auth.requests.back().request
	_client._on_token_received(token_request, "owner-a", 2, "wrong.generation.secret")
	await get_tree().process_frame
	assert_has(_cancelled, request)
	assert_eq(_sent.size(), 0)
	assert_eq(_responses.size(), 0)


func test_same_uid_reauthentication_and_old_http_cannot_complete_new_request() -> void:
	var first: int = _client.paid_wallet(); await _authenticate()
	_account.sign_out(); _account.sign_in()
	var next: int = _client.paid_wallet(); await _authenticate()
	_client._on_http_completed(0, 200, HEADERS, JSON.stringify(_wallet()).to_utf8_buffer(), first, 1)
	assert_eq(_responses.size(), 0)
	_respond(200, _wallet())
	assert_eq(_responses.back().request, next)
	assert_eq(_responses.back().generation, 2)
	assert_eq(_responses.back().uid, "owner-a")


func test_token_wait_timeout_is_sanitized_and_late_token_cannot_dispatch() -> void:
	var request: int = _client.paid_wallet()
	_client._token_timeout(request, _auth.requests.back().request)
	assert_eq(_responses.back().result, &"authentication_unavailable")
	await _authenticate()
	assert_eq(_sent.size(), 0)
	assert_eq(_responses.size(), 1)


func test_destroyed_account_boundary_cannot_dispatch_or_accept_new_work() -> void:
	var request: int = _client.paid_wallet()
	var token_request: int = _auth.requests.back().request
	_account.free()
	_client._on_token_received(token_request, "owner-a", 1, "late.secret")
	await get_tree().process_frame
	assert_eq(_cancelled, [request])
	assert_eq(_client.paid_wallet(), 0)
	assert_eq(_sent.size(), 0)
	assert_eq(_responses.size(), 0)


func test_paid_four_endpoints_and_receipt_identity() -> void:
	var f = preload("res://test/helpers/paid_api_fixture.gd")
	_client.paid_catalog(); await _authenticate(); _respond(200, f.catalog())
	assert_eq(_responses.back().result, &"ok"); assert_true(_sent.back().url.ends_with("/v1/paid-catalog"))
	_client.paid_entitlements(); await _authenticate(); _respond(200, f.full())
	assert_eq(_responses.back().result, &"ok")
	_client.paid_unlock(ID, "character", "drag", 1); await _authenticate(); _respond(200, f.result())
	assert_eq(_responses.back().result, &"ok")
	_client.paid_unlock_receipt(ID); await _authenticate(); _respond(200, f.result())
	assert_eq(_responses.back().result, &"ok")
	_client.paid_unlock_receipt(BINDING); await _authenticate(); _respond(200, f.result())
	assert_eq(_responses.back().result, &"transport_unknown")


func test_paid_refresh_retries_identical_payload_once() -> void:
	_client.paid_unlock(ID, "character", "drag", 1); await _authenticate()
	_respond(401, {"error": "unauthenticated"}); await _authenticate()
	assert_eq(_sent.size(), 2); assert_eq(_sent[0].body, _sent[1].body)
	_respond(401, {"error": "unauthenticated"})
	assert_eq(_auth.requests.size(), 2); assert_eq(_responses.back().result, &"unauthenticated")


func test_paid_receipt_absence_and_transport_are_ambiguous() -> void:
	_client.paid_unlock_receipt(ID); await _authenticate(); _respond(404, {"error": "not-found"})
	assert_eq(_responses.back().result, &"receipt_unknown"); assert_true(_responses.back().data.is_empty())
	_client.paid_unlock(ID, "character", "drag", 1); await _authenticate()
	_respond(0, {}, HEADERS, HTTPRequest.RESULT_TIMEOUT)
	assert_eq(_responses.back().result, &"transport_unknown"); assert_eq(_sent.size(), 2)
	_client.paid_unlock_receipt(ID); await _authenticate()
	_transports.back().request_completed.emit(0, 503, HEADERS, "<html>synthetic-secret</html>".to_utf8_buffer())
	assert_eq(_responses.back().result, &"transport_unknown"); assert_eq(_sent.size(), 3)
	assert_false(str(_responses).contains("synthetic-secret"))


func test_paid_logout_during_refresh_and_late_delivery() -> void:
	var request: int = _client.paid_unlock(ID, "character", "drag", 1); await _authenticate()
	_respond(401, {"error": "unauthenticated"}); _account.sign_out(); _auth.owner = "owner-b"; _account.sign_in()
	await _authenticate(); assert_eq(_sent.size(), 1); assert_eq(_cancelled, [request]); assert_eq(_responses.size(), 0)


func test_paid_dispatch_gate_rechecked_after_token_and_refresh() -> void:
	_client.paid_unlock(ID, "character", "drag", 1)
	_client.set("_factory", Callable())
	await _authenticate(); assert_eq(_sent.size(), 0); assert_eq(_responses.back().result, &"spending_disabled")
	assert_eq(_client.paid_unlock(ID, "character", "drag", 1), 0)
	_client.set("_factory", _factory)
	_client.paid_unlock(ID, "character", "drag", 1); await _authenticate(); _respond(401, {"error": "unauthenticated"})
	_client.set("_factory", Callable()); await _authenticate()
	assert_eq(_sent.size(), 1); assert_eq(_responses.back().result, &"spending_disabled")
