extends Node
## The reserved mock seam is bridged only to loopback, with an explicit local CA.
signal request_completed(result: int, status: int, headers: PackedStringArray, body: PackedByteArray)
const Api = preload("res://scripts/monetization/backend_api_client.gd")
const ORIGIN: String = "https://127.0.0.1:18443"
const TOKENS: PackedStringArray = ["p3-local-alpha-token", "p3-local-beta-token", "p3-local-expired-token"]
var certificate: X509Certificate
var _http: HTTPRequest

func request_raw(url: String, headers: PackedStringArray, method: int, body: PackedByteArray) -> int:
	var path: String = url.trim_prefix(Api.MOCK_ORIGIN)
	if url != Api.MOCK_ORIGIN + path or not _allowed(path, method): return ERR_UNAUTHORIZED
	var valid_token: bool = false
	for header: String in headers:
		if header.begins_with("Authorization: Bearer "):
			valid_token = header.trim_prefix("Authorization: Bearer ") in TOKENS
	if not valid_token or certificate == null: return ERR_UNAUTHORIZED
	_http = Api.new_http_request()
	_http.set_tls_options(TLSOptions.client(certificate, "localhost"))
	add_child(_http)
	_http.request_completed.connect(_completed)
	return _http.request_raw(ORIGIN + path, headers, method, body)

func _allowed(path: String, method: int) -> bool:
	return (path == "/v1/account-binding" and method == HTTPClient.METHOD_POST) or \
		(path == "/v1/paid-wallet" and method == HTTPClient.METHOD_GET)

func cancel_request() -> void:
	if is_instance_valid(_http): _http.cancel_request()

func _completed(result: int, status: int, headers: PackedStringArray, body: PackedByteArray) -> void:
	request_completed.emit(result, status, headers, body)
