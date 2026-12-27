class_name ProgressSyncClient
extends Node

## Closed composition. Tests inject a non-network transport; no production origin is supplied.
const ENABLED: bool = false
const TRUSTED_ORIGIN: String = ""
const TIMEOUT_SECONDS: float = 30.0
const ROUTES: Dictionary = {&"preview": "/v1/progress/preview", &"merge": "/v1/progress/merge"}
var _account: Node
var _mock: Callable
var _busy: bool = false


func configure(account: Node, mock: Callable = Callable()) -> bool:
	if is_inside_tree() or _account != null or account == null: return false
	_account = account; _mock = mock
	return true


func is_available() -> bool:
	return is_inside_tree() and (_mock.is_valid() or (ENABLED and not TRUSTED_ORIGIN.is_empty()))


## Tokens never enter the capsule, URL, body, logs or financial client.
func exchange(operation: StringName, fields: Dictionary, context: Dictionary) -> Dictionary:
	if not is_available() or _busy or not ROUTES.has(operation) or not _valid_fields(operation, fields): return {"ok": false}
	if not _current(context): return {"ok": false}
	_busy = true
	var waiter: ProgressIdentityToken = ProgressIdentityToken.new()
	add_child(waiter)
	var token: String = await waiter.obtain(_account, context)
	waiter.queue_free()
	var result: Dictionary = {"ok": false}
	if _token_valid(token) and _current(context):
		if _mock.is_valid(): result = await _mock.call(operation, fields.duplicate(true), token)
		else: result = await _http(operation, fields, token)
	token = ""; _busy = false
	return result if _current(context) else {"ok": false}


func _valid_fields(operation: StringName, fields: Dictionary) -> bool:
	var expected: int = 2 if operation == &"preview" else 3
	return fields.size() == expected and fields.get("schema") == ProgressSyncData.SCHEMA and \
		fields.get("catalog") == ProgressSyncData.CATALOG and \
		(operation == &"preview" or ProgressSyncData.stars_valid(fields.get("stars")))


func _current(context: Dictionary) -> bool:
	return is_inside_tree() and _account.identity_uid() == context.uid and \
		_account.session_generation() == context.generation and _account.is_identity_linked() and not _account.identity_busy()


func _token_valid(token: String) -> bool:
	if token.is_empty() or ("Bearer " + token).to_utf8_buffer().size() > 8192: return false
	for byte: int in token.to_utf8_buffer():
		if byte <= 32 or byte >= 127: return false
	return true


func _http(operation: StringName, fields: Dictionary, token: String) -> Dictionary:
	if not ENABLED or TRUSTED_ORIGIN.is_empty(): return {"ok": false}
	var bytes: PackedByteArray = JSON.stringify(fields).to_utf8_buffer()
	if bytes.size() > ProgressSyncData.MAX_BYTES: return {"ok": false}
	var http: HTTPRequest = HTTPRequest.new()
	http.timeout = TIMEOUT_SECONDS; http.body_size_limit = ProgressSyncData.MAX_BYTES
	http.accept_gzip = false; http.max_redirects = 0
	add_child(http)
	var headers: PackedStringArray = ["Authorization: Bearer " + token, "Content-Type: application/json", "Accept: application/json"]
	var error: int = http.request_raw(TRUSTED_ORIGIN + ROUTES[operation], headers, HTTPClient.METHOD_POST, bytes)
	if error != OK: http.queue_free(); return {"ok": false}
	var response: Array = await http.request_completed
	http.queue_free()
	if response[0] != HTTPRequest.RESULT_SUCCESS or response[1] != 200 or not _json_headers(response[2]): return {"ok": false}
	var body: PackedByteArray = response[3]
	if body.size() > ProgressSyncData.MAX_BYTES: return {"ok": false}
	var data: Dictionary = BackendApiContracts.decode(body)
	return {"ok": true, "data": data}


func _json_headers(headers: PackedStringArray) -> bool:
	var types: int = 0
	for header: String in headers:
		var split: int = header.find(":")
		if split < 0: return false
		var name: String = header.left(split).strip_edges().to_lower()
		var value: String = header.substr(split + 1).strip_edges().to_lower()
		if name == "content-type":
			types += 1
			if value not in ["application/json", "application/json; charset=utf-8"]: return false
		if name == "content-encoding" and value != "identity": return false
	return types == 1
