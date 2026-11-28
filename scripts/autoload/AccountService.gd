extends Node

## Process-local session metadata only. A UID is never proof of current backend authorization.
const Backend = preload("res://scripts/monetization/account_backend.gd")
const Noop = preload("res://scripts/monetization/noop_account_backend.gd")
const GoogleBridge = preload("res://scripts/monetization/google_account_bridge.gd")
const MAX_ID: int = 9007199254740991

signal availability_changed(available: bool)
signal session_changed(uid: String, generation: int)
signal operation_completed(request: int, operation: StringName, result: StringName)
signal id_token_received(request: int, uid: String, generation: int, id_token: String)

var _backend: Backend = Noop.new()
var _configured: bool = false
var _initialized: bool = false
var _available: bool = false
var _uid: String = ""
var _generation: int = 1
var _next_request: int = 0
var _sign_in_request: int = 0
var _pending: Dictionary = {}


func _ready() -> void:
	if not _configured and OS.get_name() == "Android" and Engine.has_singleton("NoSpaceAccount"):
		_backend = GoogleBridge.new()
	_backend.account_event.connect(_on_account_event)
	_initialized = true
	var request: int = _begin(&"initialize")
	_backend.initialize(request, _generation)


func _exit_tree() -> void:
	_backend.shutdown()
	if _backend.account_event.is_connected(_on_account_event):
		_backend.account_event.disconnect(_on_account_event)
	_pending.clear()


## Dependency injection is locked once the node enters the tree.
func configure_backend(backend: Backend) -> bool:
	if _initialized or backend == null:
		return false
	_backend = backend
	_configured = true
	return true


## Availability means configured native capability, not network or verified paid authority.
func is_available() -> bool:
	return _available


## Returns accepted process-local metadata; consumers still need a current Firebase ID token.
func current_uid() -> String:
	return _uid


## Consumers must bind every future async response to this generation and UID.
func session_generation() -> int:
	return _generation


## Starts an explicit user request; callers must sign out before changing accounts.
func sign_in() -> int:
	if not _available or _sign_in_request != 0 or not _uid.is_empty():
		return 0
	var request: int = _begin(&"sign_in")
	if request != 0:
		_sign_in_request = request
		_backend.sign_in(request, _generation)
	return request


## Clears active metadata immediately, even when provider cleanup fails or stays pending.
func sign_out() -> int:
	if not _initialized or _generation >= MAX_ID:
		return 0
	_generation += 1
	_uid = ""
	_pending.clear()
	_sign_in_request = 0
	session_changed.emit("", _generation)
	var request: int = _begin(&"sign_out")
	if request != 0:
		_backend.sign_out(request, _generation)
	return request


## Emits the short-lived token once; never caches, serializes or logs it.
func request_id_token(force_refresh: bool = false) -> int:
	if not _available or _uid.is_empty():
		return 0
	var request: int = _begin(&"token")
	if request != 0:
		_backend.request_id_token(request, _generation, force_refresh)
	return request


func _begin(operation: StringName) -> int:
	if _next_request >= MAX_ID:
		_available = false
		return 0
	_next_request += 1
	_pending[_next_request] = operation
	return _next_request


func _on_account_event(request: int, generation: int, kind: StringName, uid: String, id_token: String) -> void:
	if generation != _generation or not _pending.has(request):
		return
	var operation: StringName = _pending[request]
	if not _event_matches(operation, kind):
		return
	_pending.erase(request)
	if request == _sign_in_request:
		_sign_in_request = 0
	if kind == &"initialized" or kind == &"signed_in":
		if not uid.is_empty() and not _valid_uid(uid):
			operation_completed.emit(request, operation, &"invalid_response")
			return
		_available = true
		_uid = uid
		availability_changed.emit(true)
		session_changed.emit(_uid, _generation)
	elif kind == &"unavailable":
		_available = false
		availability_changed.emit(false)
	elif kind == &"token_received":
		if uid != _uid or id_token.is_empty():
			operation_completed.emit(request, operation, &"invalid_response")
			return
		id_token_received.emit(request, uid, generation, id_token)
	operation_completed.emit(request, operation, kind)


func _event_matches(operation: StringName, kind: StringName) -> bool:
	if kind == &"unavailable":
		return true
	match operation:
		&"initialize": return kind == &"initialized"
		&"sign_out": return kind in [&"logged_out", &"credential_clear_failed"]
		&"token": return kind in [&"token_received", &"token_unavailable", &"not_signed_in"]
		&"sign_in": return kind in [&"signed_in", &"cancelled", &"busy", &"already_signed_in", &"storage_unavailable", &"session_unavailable", &"activity_unavailable", &"provider_unavailable", &"sign_in_unavailable", &"sign_in_failed", &"unsupported_credential"]
	return false


func _valid_uid(uid: String) -> bool:
	if uid.length() > 128 or uid.strip_edges() != uid or uid.contains("/") or uid in [".", ".."]:
		return false
	if uid.begins_with("__") and uid.ends_with("__"):
		return false
	for index: int in uid.length():
		if uid.unicode_at(index) < 32 or uid.unicode_at(index) == 127:
			return false
	return true
