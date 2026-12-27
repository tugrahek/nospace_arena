extends GutTest

const Service = preload("res://scripts/autoload/AccountService.gd")

class Bridge extends AccountBackend:
	var requests: Dictionary = {}
	var synchronous: bool = false
	var token: String = "synthetic-transient-token"
	func initialize(request: int, generation: int) -> void:
		account_event.emit(request, generation, &"linked_ready", "identity-owner", "")
	func request_identity_id_token(request: int, generation: int) -> void:
		requests[request] = generation
		if synchronous: complete(request)
	func complete(request: int, owner: String = "identity-owner", kind: StringName = &"identity_token_received") -> void:
		account_event.emit(request, requests[request], kind, owner, token)
	func sign_out(request: int, generation: int) -> void:
		account_event.emit(request, generation, &"logged_out", "", "")

var _account: Service
var _bridge: Bridge


func before_each() -> void:
	_bridge = Bridge.new(); _account = Service.new()
	_account.configure_backend(_bridge); add_child_autofree(_account)
	watch_signals(_account)


func test_linked_identity_token_does_not_open_financial_uid_or_token_signal() -> void:
	assert_eq(_account.identity_uid(), "identity-owner")
	assert_eq(_account.current_uid(), "")
	assert_eq(_account.request_id_token(), 0)
	var request: int = _account.request_identity_id_token()
	assert_gt(request, 0)
	_bridge.complete(request)
	assert_signal_emit_count(_account, "identity_token_received", 1)
	assert_signal_not_emitted(_account, "id_token_received")
	assert_eq(_account.current_uid(), "")


func test_wrong_owner_and_financial_event_cannot_supply_identity_proof() -> void:
	var request: int = _account.request_identity_id_token()
	_bridge.complete(request, "identity-owner", &"token_received")
	assert_signal_not_emitted(_account, "identity_token_received")
	_bridge.complete(request, "wrong-owner")
	assert_signal_not_emitted(_account, "identity_token_received")
	assert_signal_not_emitted(_account, "id_token_received")


func test_signout_fences_late_identity_token_and_legacy_authority_stays_closed() -> void:
	var request: int = _account.request_identity_id_token()
	_account.sign_out()
	_bridge.complete(request)
	assert_signal_not_emitted(_account, "identity_token_received")
	assert_eq(_account.request_identity_id_token(), 0)
	assert_eq(_account.current_uid(), "")


func test_waiter_handles_synchronous_token_without_persisting_or_financial_use() -> void:
	_bridge.synchronous = true
	var waiter: ProgressIdentityToken = ProgressIdentityToken.new(); add_child_autofree(waiter)
	var token: String = await waiter.obtain(_account, {"uid": _account.identity_uid(), "generation": _account.session_generation()})
	assert_eq(token, "synthetic-transient-token")
	assert_eq(waiter.get("_token"), "")
	assert_signal_not_emitted(_account, "id_token_received")


func test_disabled_client_never_requests_identity_token() -> void:
	var client: ProgressSyncClient = ProgressSyncClient.new()
	client.configure(_account); add_child_autofree(client)
	assert_false(client.is_available())
	assert_eq(await client.exchange(&"preview", {"schema": 1, "catalog": 1},
		{"uid": "identity-owner", "generation": _account.session_generation()}), {"ok": false})
	assert_true(_bridge.requests.is_empty())
	assert_false(ProgressSyncClient.ENABLED)
	assert_eq(ProgressSyncClient.TRUSTED_ORIGIN, "")


func test_mock_client_validates_payload_before_token_and_only_emits_transient_proof() -> void:
	_bridge.synchronous = true
	var calls: Array = []
	var client: ProgressSyncClient = ProgressSyncClient.new()
	client.configure(_account, func(_operation: StringName, fields: Dictionary, token: String) -> Dictionary:
		calls.append([fields, token]); return {"ok": false})
	add_child_autofree(client)
	var context: Dictionary = {"uid": "identity-owner", "generation": _account.session_generation()}
	await client.exchange(&"merge", {"schema": 1, "catalog": 1, "stars": {"currency": 7}}, context)
	assert_true(_bridge.requests.is_empty())
	await client.exchange(&"merge", {"schema": 1, "catalog": 1, "stars": {"c01": 3}}, context)
	assert_eq(calls.size(), 1)
	assert_eq(calls[0][0], {"schema": 1, "catalog": 1, "stars": {"c01": 3}})
	assert_eq(calls[0][1], "synthetic-transient-token")


func test_malformed_identity_token_cannot_enter_http_or_mock_headers() -> void:
	_bridge.synchronous = true; _bridge.token = "proof\r\nInjected: value"
	var calls: Array = []
	var client: ProgressSyncClient = ProgressSyncClient.new()
	client.configure(_account, func(_op: StringName, _fields: Dictionary, _token: String) -> Dictionary:
		calls.append(true); return {"ok": false})
	add_child_autofree(client)
	await client.exchange(&"preview", {"schema": 1, "catalog": 1},
		{"uid": "identity-owner", "generation": _account.session_generation()})
	assert_true(calls.is_empty())
