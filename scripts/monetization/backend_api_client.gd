class_name BackendApiClient
extends Node

## Disabled-by-default transport foundation; no startup requests or purchase orchestration.
const Paid = preload("res://scripts/monetization/paid_api_contracts.gd")
const Contracts = preload("res://scripts/monetization/backend_api_contracts.gd")
const TRUSTED_ORIGIN: String = ""
const MOCK_ORIGIN: String = "https://api.nospace.invalid"
const TIMEOUT_SECONDS: float = 30.0
const MAX_AUTH_BYTES: int = 8192

signal request_completed(request: int, uid: String, generation: int, operation: StringName, result: StringName, data: Dictionary)
signal request_cancelled(request: int)

var _account: Node
var _factory: Callable
var _origin: String = TRUSTED_ORIGIN
var _configured: bool = false
var _next_request: int = 0
var _active: Dictionary = {}
var _http: Node
var _projection: Node
var _attempt_permit: Callable
var _paid_guard: PaidSpendDispatchGuard


## Separate paid journal permits; the existing Play coordinator keeps its own permit protocol.
func configure_paid_permits(reserve: Callable, consume: Callable) -> bool:
	if is_inside_tree() or _paid_guard != null or _account == null or _projection == null: return false
	if not reserve.is_valid() or not consume.is_valid(): return false
	_paid_guard = PaidSpendDispatchGuard.new(_account, _projection, reserve, consume)
	return true


## Optional paid projection receives dispatch-bound tickets, not response-time epochs.
func configure_projection(projection: Node) -> bool:
	if is_inside_tree() or _projection != null or projection == null: return false
	_projection = projection
	return true


## A verify/status dispatch requires a durable coordinator permit, including authentication retries.
func configure_attempt_permit(handler: Callable) -> bool:
	if is_inside_tree() or _attempt_permit.is_valid() or not handler.is_valid(): return false
	_attempt_permit = handler
	return true


## Cancels local delivery; it does not roll back any remote financial operation.
func cancel() -> void:
	if not _active.is_empty(): _cancel()


## Injection is pre-tree only and limited to a reserved, non-production mock origin.
func configure(account: Node, factory: Callable = Callable(), origin: String = TRUSTED_ORIGIN) -> bool:
	if is_inside_tree() or _configured or account == null: return false
	if not origin.is_empty() and not _https_origin(origin): return false
	if factory.is_valid():
		if origin != MOCK_ORIGIN: return false
	elif origin != TRUSTED_ORIGIN: return false
	_account = account
	_factory = factory
	_origin = origin
	_configured = true
	return true


func _ready() -> void:
	if _account == null: _account = AccountService
	_account.id_token_received.connect(_on_token_received)
	_account.operation_completed.connect(_on_account_operation)
	_account.session_changed.connect(_on_session_changed)


func _exit_tree() -> void:
	_clear()
	if is_instance_valid(_account):
		_account.id_token_received.disconnect(_on_token_received)
		_account.operation_completed.disconnect(_on_account_operation)
		_account.session_changed.disconnect(_on_session_changed)


## A trusted production origin is intentionally absent; mocks never use the real HTTP factory.
func is_available() -> bool:
	return is_inside_tree() and _https_origin(_origin) and \
		((_factory.is_valid() and _origin == MOCK_ORIGIN) or (not TRUSTED_ORIGIN.is_empty() and _origin == TRUSTED_ORIGIN))


static func _https_origin(origin: String) -> bool:
	# Canonical DNS origin only: no userinfo, path, explicit port, query or fragment; HTTPS uses 443.
	if origin.length() > 261: return false
	var regex: RegEx = RegEx.new()
	if regex.compile("^https://(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$") != OK: return false
	var found: RegExMatch = regex.search(origin)
	return found != null and found.get_string() == origin


## Retrieves/initializes the stable server-owned account binding.
func account_binding() -> int:
	return _start(&"binding", {})


## Issues an intent; an ambiguous response is never automatically reissued.
func create_checkout_intent(sku: Variant) -> int:
	return _start(&"intent", {"sku": sku})


## Submits one exact claim; this class provides no durability or recovery queue.
func verify_purchase(intent_id: Variant, sku: Variant, purchase_token: Variant) -> int:
	return _start(&"verify", {"intentId": intent_id, "sku": sku, "purchaseToken": purchase_token})


## Returns the current server projection without applying it to any wallet.
func paid_wallet() -> int:
	return _start(&"wallet", {})


## Returns an owned read-only snapshot, never fresh Play verification.
func checkout_status(intent_id: Variant) -> int:
	return _start(&"status", {"intentId": intent_id})


## Read-only paid catalog; no default prices or activation.
func paid_catalog() -> int:
	return _start(&"paid_catalog", {})


## Mock-only financial dispatch until the durable native journal/permit gate ships.
func paid_unlock(request_id: Variant, item_kind: Variant, item_id: Variant, catalog_version: Variant) -> int:
	return _start(&"paid_unlock", {"requestId": request_id, "itemKind": item_kind, "itemId": item_id, "catalogVersion": catalog_version})


## Receipt absence does not establish remote failure.
func paid_unlock_receipt(request_id: Variant) -> int:
	return _start(&"paid_receipt", {"requestId": request_id})


## Complete current paid snapshot, separate from earned ownership.
func paid_entitlements() -> int:
	return _start(&"paid_entitlements", {})


func _start(operation: StringName, fields: Dictionary) -> int:
	if not is_available() or not _active.is_empty() or not is_instance_valid(_account) or not _account.is_available(): return 0
	if operation == &"paid_unlock" and not (_factory.is_valid() and _origin == MOCK_ORIGIN): return 0
	var dto: Dictionary = Paid.request(operation, fields) if Paid.operation(operation) else Contracts.request(operation, fields)
	if operation in [&"verify", &"status"] and not _attempt_permit.is_valid(): return 0
	if operation in [&"paid_unlock", &"paid_receipt"] and _paid_guard == null: return 0
	var uid: String = _account.current_uid()
	if dto.is_empty() or uid.is_empty() or _next_request >= Contracts.MAX_SAFE_INTEGER: return 0
	_next_request += 1
	_active = {"request": _next_request, "uid": uid, "generation": _account.session_generation(),
		"operation": operation, "dto": dto, "refreshed": false, "token_request": 0, "attempt": 0, "projection_ticket": null}
	_ask_token(false)
	return _next_request


func _ask_token(forced: bool) -> void:
	if not _current():
		_cancel()
		return
	var request: int = _active.request
	var token_request: int = _account.request_id_token(forced)
	if _active.is_empty() or _active.request != request: return
	_active.token_request = token_request
	if token_request == 0:
		# Let callers register their waiter; the request fence also rejects an old deferred failure.
		_token_timeout.call_deferred(request, token_request)
		return
	get_tree().create_timer(TIMEOUT_SECONDS).timeout.connect(_token_timeout.bind(request, token_request), CONNECT_ONE_SHOT)


func _token_timeout(request: int, token_request: int) -> void:
	if not _active.is_empty() and _active.request == request and _active.token_request == token_request:
		if _current(): _finish(&"authentication_unavailable")
		else: _cancel()


func _on_token_received(request: int, uid: String, generation: int, token: String) -> void:
	# Defer for AccountService backends which complete synchronously before returning request ID.
	_accept_token.call_deferred(request, uid, generation, token)


func _accept_token(request: int, uid: String, generation: int, token: String) -> void:
	if _active.is_empty() or request != _active.token_request: return
	if not _current() or uid != _active.uid or generation != _active.generation:
		_cancel()
		return
	_active.token_request = 0
	if not _valid_auth_token(token):
		_finish(&"authentication_unavailable")
		return
	_dispatch(token)


func _on_account_operation(request: int, operation: StringName, result: StringName) -> void:
	if operation == &"token" and result != &"token_received": _token_failed.call_deferred(request)


func _token_failed(request: int) -> void:
	if _active.is_empty() or request != _active.token_request: return
	if _current(): _finish(&"authentication_unavailable")
	else: _cancel()


func _on_session_changed(_uid: String, _generation: int) -> void:
	if not _active.is_empty() and not _current(): _cancel()


func _current() -> bool:
	return not _active.is_empty() and is_instance_valid(_account) and _account.is_available() and \
		_account.current_uid() == _active.uid and _account.session_generation() == _active.generation


## Exposed for inspection/testing of the real transport policy, without issuing any request.
static func tls_options() -> TLSOptions:
	return TLSOptions.client()


## Creates a fresh request per attempt so old native callbacks cannot acquire a new identity.
static func new_http_request() -> HTTPRequest:
	var http: HTTPRequest = HTTPRequest.new()
	http.timeout = TIMEOUT_SECONDS
	http.body_size_limit = Contracts.MAX_RESPONSE_BYTES
	http.max_redirects = 0
	http.accept_gzip = false
	http.set_tls_options(tls_options())
	return http


func _dispatch(token: String) -> void:
	if _active.operation == &"paid_unlock" and not (_factory.is_valid() and _origin == MOCK_ORIGIN):
		_finish(&"spending_disabled")
		return
	if not _current():
		_cancel()
		return
	_active.attempt += 1
	var request: int = _active.request
	var attempt: int = _active.attempt
	if not await _authorize_paid(request, attempt): return
	if _active.operation in [&"verify", &"status"]:
		var allowed: Variant = await _attempt_permit.call(request, attempt, _active.operation, _active.dto.fields.duplicate(true))
		if _active.is_empty() or _active.request != request or _active.attempt != attempt: return
		if not _current():
			_cancel()
			return
		if not allowed is bool or not allowed:
			_finish(&"permit_unavailable")
			return
	_http = _factory.call() if _factory.is_valid() else new_http_request()
	if not _current(): _cancel(); return
	if _http == null or _http.get_parent() != null:
		_finish(&"transport_unknown")
		return
	add_child(_http)
	_http.request_completed.connect(_on_http_completed.bind(request, attempt), CONNECT_ONE_SHOT)
	if not _bind_projection(request, attempt):
		_finish(&"projection_unavailable")
		return
	var headers: PackedStringArray = ["Authorization: Bearer " + token, "Accept: application/json"]
	var dto: Dictionary = _active.dto
	if dto.method == HTTPClient.METHOD_POST: headers.append("Content-Type: application/json; charset=utf-8")
	# Only a fixed origin + internally generated route can receive the temporary bearer token.
	var result: int = _http.request_raw(_origin + dto.path, headers, dto.method, dto.body)
	if result != OK and not _active.is_empty() and _active.request == request and _active.attempt == attempt:
		_finish(&"transport_unknown")


func _authorize_paid(request: int, attempt: int) -> bool:
	if _active.operation not in [&"paid_unlock", &"paid_receipt"]: return true
	var epoch: int = await _paid_guard.authorize(request, attempt, _active.operation, _active.dto.fields, _active.uid, _active.generation)
	if _active.is_empty() or _active.request != request or _active.attempt != attempt: return false
	if not _current(): _cancel(); return false
	if epoch == 0: _finish(&"permit_unavailable"); return false
	_active.paid_epoch = epoch
	return true


## No response path may mint a fresh connectivity ticket.
func _bind_projection(request: int, attempt: int) -> bool:
	if _active.operation in [&"paid_unlock", &"paid_receipt"] and _active.get("paid_epoch", 0) != _paid_guard.epoch(): return false
	if not Paid.operation(_active.operation) or _projection == null: return true
	if not is_instance_valid(_projection): return false
	_active.projection_ticket = _projection.begin_dispatch(request, attempt, _active.uid, _active.generation, _active.operation, _active.dto.fields)
	return _active.projection_ticket != null


func _on_http_completed(result: int, status: int, headers: PackedStringArray, body: PackedByteArray, request: int, attempt: int) -> void:
	if _active.is_empty() or _active.request != request or _active.attempt != attempt: return
	if not _current():
		_cancel()
		return
	_release_http()
	if result != HTTPRequest.RESULT_SUCCESS or body.size() > Contracts.MAX_RESPONSE_BYTES or not _json_headers(headers):
		_finish(&"transport_unknown")
		return
	var data: Dictionary = Contracts.decode(body)
	var valid: bool = Paid.success(_active.operation, data, _active.dto.fields) if Paid.operation(_active.operation) else Contracts.success(_active.operation, data, _active.dto.fields)
	if valid and _active.operation in [&"paid_unlock", &"paid_receipt"]:
		if data.historicalOutcome.request != _paid_guard.expected(): _finish(&"spending_integrity_conflict"); return
	if status == 200 and valid:
		_finish(&"ok", data)
		return
	var code: String = Contracts.error(status, data)
	if code.is_empty():
		_finish(&"transport_unknown")
	elif status == 401 and not _active.refreshed:
		_discard_projection()
		_active.refreshed = true
		_ask_token(true)
	else:
		# Receipt absence never proves no remote debit.
		_finish(&"receipt_unknown" if _active.operation == &"paid_receipt" and status == 404 else StringName(code))


func _json_headers(headers: PackedStringArray) -> bool:
	var content_type: String = ""
	var cache: String = ""
	for header: String in headers:
		if header.contains("\r") or header.contains("\n"): return false
		var split: int = header.find(":")
		if split < 1: return false
		var key: String = header.substr(0, split).strip_edges().to_lower()
		var value: String = header.substr(split + 1).strip_edges().to_lower()
		if key == "content-type":
			if not content_type.is_empty(): return false
			content_type = value
		elif key == "cache-control":
			if not cache.is_empty(): return false
			cache = value
		elif key == "content-encoding": return false
	return content_type in ["application/json", "application/json; charset=utf-8", "application/json;charset=utf-8"] and cache == "no-store"


func _valid_auth_token(token: String) -> bool:
	if token.is_empty() or ("Bearer " + token).to_utf8_buffer().size() > MAX_AUTH_BYTES: return false
	for index: int in token.length():
		var character: int = token.unicode_at(index)
		if not (character >= 65 and character <= 90 or character >= 97 and character <= 122 or \
			character >= 48 and character <= 57 or character in [45, 46, 95]): return false
	return true


func _finish(result: StringName, data: Dictionary = {}) -> void:
	var context: Dictionary = _active
	if result == &"ok" and context.get("projection_ticket") != null and is_instance_valid(_projection):
		_projection.accept(context.projection_ticket, data)
	_clear()
	request_completed.emit(context.request, context.uid, context.generation, context.operation, result, data)


func _cancel() -> void:
	var request: int = _active.get("request", 0)
	_clear()
	if request != 0: request_cancelled.emit(request)


func _discard_projection() -> void:
	if not _active.is_empty() and _active.get("projection_ticket") != null and is_instance_valid(_projection):
		_projection.discard(_active.projection_ticket)
		_active.projection_ticket = null


func _clear() -> void:
	_discard_projection()
	_active = {}
	_release_http()


func _release_http() -> void:
	if not is_instance_valid(_http): return
	_http.cancel_request()
	_http.queue_free()
	_http = null
