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
signal identity_changed()
signal identity_token_received(request: int, uid: String, generation: int, id_token: String)

@export var guest_retry_delays: PackedFloat32Array = PackedFloat32Array([2.0, 8.0])

var _backend: Backend = Noop.new()
var _configured: bool = false
var _initialized: bool = false
var _available: bool = false
var _uid: String = ""
var _generation: int = 1
var _next_request: int = 0
var _sign_in_request: int = 0
var _pending: Dictionary = {}
var _identity_uid: String = ""
var _identity_linked: bool = false
var _identity_request: int = 0
var _identity_status: StringName = &"local_only"
var _recovery_candidate: String = ""
var _guest_attempts: int = 0
var _guest_enabled: bool = true
var _retry_timer: Timer
var _progress_sync: ProgressSyncCoordinator


func _ready() -> void:
	if not _configured and OS.get_name() == "Android" and Engine.has_singleton("NoSpaceAccount"):
		_backend = GoogleBridge.new()
	_backend.account_event.connect(_on_account_event)
	_retry_timer = Timer.new()
	_retry_timer.one_shot = true
	_retry_timer.process_mode = Node.PROCESS_MODE_ALWAYS
	_retry_timer.timeout.connect(_start_guest)
	add_child(_retry_timer)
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


## Guest/linked metadata is deliberately separate from the financial session UID.
func identity_uid() -> String:
	return _identity_uid


## True only after native same-UID linkage or matching persistent metadata restoration.
func is_identity_linked() -> bool:
	return _identity_linked


## Sanitized UI state; never includes provider errors or credentials.
func identity_status() -> StringName:
	return _identity_status


## An outstanding SDK mutation cannot be overlapped or retried by the UI.
func identity_busy() -> bool:
	return _identity_request != 0


## A prepared candidate requires a new explicit choice; it is never restored after restart.
func recovery_prepared() -> bool:
	return not _recovery_candidate.is_empty()


## Once confirmation is dispatched, its accepted result must drain even if Settings closes.
func recovery_cancellable() -> bool:
	return _pending.get(_identity_request, &"") == &"prepare_recovery" or (recovery_prepared() and not identity_busy())


## Opens only the optional native recovery chooser; the accepted guest remains active.
func prepare_recovery() -> int:
	if not _available or identity_busy() or recovery_prepared() or _identity_linked or not _uid.is_empty(): return 0
	return _dispatch_recovery(&"prepare_recovery", &"recovering")


## Deliberate Settings confirmation alone can select a prepared existing account.
func confirm_recovery() -> int:
	if not recovery_prepared() or identity_busy(): return 0
	return _dispatch_recovery(&"confirm_recovery", &"recovering")


## Cancels a recovery choice/chooser and fences stale responses without touching local saves.
func cancel_recovery() -> int:
	if not recovery_cancellable(): return 0
	return _dispatch_recovery(&"cancel_recovery", &"recovering")


func _dispatch_recovery(operation: StringName, status: StringName) -> int:
	if _generation >= MAX_ID or _next_request >= MAX_ID: return 0
	_generation += 1
	_pending.clear()
	_sign_in_request = 0
	_retry_timer.stop()
	session_changed.emit(_uid, _generation)
	var request: int = _begin(operation)
	_identity_request = request
	_identity_status = status
	identity_changed.emit()
	_backend.call(operation, request, _generation)
	return request


## Explicit retry starts one bounded batch; gameplay never waits for it.
func retry_guest() -> void:
	if not _available or _identity_request != 0 or recovery_prepared() or not _identity_uid.is_empty(): return
	_guest_enabled = true
	_guest_attempts = 0
	_retry_timer.stop()
	_start_guest()


## Same-UID linking invalidates old async consumers before native credential work begins.
func link_google() -> int:
	if _identity_uid.is_empty() or _identity_linked or recovery_prepared() or _identity_request != 0 or _generation >= MAX_ID:
		return 0
	_generation += 1
	_pending.clear()
	_sign_in_request = 0
	_retry_timer.stop()
	session_changed.emit(_uid, _generation)
	var request: int = _begin(&"link_google")
	if request == 0: return 0
	_identity_request = request
	_identity_status = &"linking"
	identity_changed.emit()
	_backend.link_google(request, _generation)
	return request


func _start_guest() -> void:
	if not _guest_enabled or recovery_prepared() or _guest_attempts > guest_retry_delays.size(): return
	if not _available or not _uid.is_empty() or not _identity_uid.is_empty() or _identity_request != 0 or _sign_in_request != 0:
		return
	_guest_attempts += 1
	var request: int = _begin(&"ensure_guest")
	if request == 0: return
	_identity_request = request
	_identity_status = &"connecting"
	identity_changed.emit()
	_backend.ensure_guest(request, _generation)


## Consumers must bind every future async response to this generation and UID.
func session_generation() -> int:
	return _generation


## Starts an explicit user request; callers must sign out before changing accounts.
func sign_in() -> int:
	if not _available or recovery_prepared() or _sign_in_request != 0 or not _uid.is_empty() or not _identity_uid.is_empty() or _identity_request != 0:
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
	_identity_uid = ""
	_identity_linked = false
	_recovery_candidate = ""
	_identity_request = 0
	_identity_status = &"local_only"
	_guest_enabled = false
	_retry_timer.stop()
	identity_changed.emit()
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


## Linked identity proof only; leaves financial UID/token/recovery admission unchanged.
func request_identity_id_token() -> int:
	if not _available or _identity_uid.is_empty() or not _identity_linked or identity_busy(): return 0
	var request: int = _begin(&"identity_token")
	if request != 0: _backend.request_identity_id_token(request, _generation)
	return request


## Optional progress ports stay closed in shipped composition, with no startup requests.
func progress_sync() -> ProgressSyncCoordinator:
	if not is_instance_valid(_progress_sync):
		var client: ProgressSyncClient = ProgressSyncClient.new()
		client.configure(self)
		add_child(client)
		_progress_sync = ProgressSyncCoordinator.new()
		_progress_sync.configure(self, Economy.campaign_progress, Economy.apply_campaign_sync,
			ProgressSyncStore.new(), client.exchange, client.is_available)
		add_child(_progress_sync)
	return _progress_sync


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
	if request == _sign_in_request: _sign_in_request = 0
	if operation in [&"prepare_recovery", &"confirm_recovery", &"cancel_recovery"]:
		var result: StringName = _complete_recovery(operation, kind, uid)
		operation_completed.emit(request, operation, result)
		return
	if operation == &"identity_token":
		if kind == &"identity_token_received" and uid == _identity_uid and _identity_linked and not id_token.is_empty():
			identity_token_received.emit(request, uid, generation, id_token)
		else: kind = &"token_unavailable"
		operation_completed.emit(request, operation, kind)
		return
	if operation in [&"ensure_guest", &"link_google"] or kind in [&"guest_ready", &"linked_ready"]:
		_complete_identity(operation, kind, uid)
		operation_completed.emit(request, operation, &"invalid_response" if _identity_status == &"invalid_response" else kind)
		return
	if kind == &"initialized" or kind == &"signed_in":
		if not uid.is_empty() and not _valid_uid(uid):
			operation_completed.emit(request, operation, &"invalid_response")
			return
		_available = true
		_uid = uid
		availability_changed.emit(true)
		session_changed.emit(_uid, _generation)
		if kind == &"initialized" and uid.is_empty(): _start_guest.call_deferred()
	elif kind == &"unavailable":
		_available = false
		availability_changed.emit(false)
	elif kind == &"token_received":
		if uid != _uid or id_token.is_empty():
			operation_completed.emit(request, operation, &"invalid_response")
			return
		id_token_received.emit(request, uid, generation, id_token)
	operation_completed.emit(request, operation, kind)


func _complete_identity(operation: StringName, kind: StringName, uid: String) -> void:
	_identity_request = 0
	if kind in [&"guest_ready", &"linked_ready"]:
		if uid.is_empty() or not _valid_uid(uid) or (operation == &"link_google" and uid != _identity_uid):
			_identity_status = &"invalid_response"
		else:
			_identity_uid = uid
			_identity_linked = kind == &"linked_ready"
			_identity_status = kind
			_available = true
	else:
		_identity_status = kind
		if operation == &"ensure_guest" and kind in [&"identity_unavailable", &"busy"] and _guest_attempts <= guest_retry_delays.size():
			_retry_timer.start(maxf(0.001, guest_retry_delays[_guest_attempts - 1]))
	identity_changed.emit()


func _complete_recovery(operation: StringName, kind: StringName, uid: String) -> StringName:
	_identity_request = 0
	_identity_status = kind
	if operation == &"prepare_recovery" and kind == &"recovery_prepared":
		if not _valid_uid(uid) or uid.is_empty() or uid == _identity_uid:
			_identity_status = &"invalid_response"
		else:
			_recovery_candidate = uid
			_identity_status = &"recovery_confirmation"
	elif operation == &"confirm_recovery" and kind == &"recovered_ready":
		if uid != _recovery_candidate or uid.is_empty() or not _valid_uid(uid):
			_identity_status = &"invalid_response"
		else:
			_identity_uid = uid
			_identity_linked = true
			_identity_status = &"linked_ready"
		_recovery_candidate = ""
	else:
		_recovery_candidate = ""
		if operation == &"cancel_recovery" or kind == &"cancelled":
			_identity_status = &"guest_ready" if not _identity_uid.is_empty() else &"local_only"
		elif kind not in [&"recovery_not_found", &"account_conflict", &"storage_unavailable"]:
			_identity_status = &"recovery_failed"
	identity_changed.emit()
	return &"invalid_response" if _identity_status == &"invalid_response" else kind


func _event_matches(operation: StringName, kind: StringName) -> bool:
	if kind == &"unavailable":
		return true
	match operation:
		&"initialize": return kind in [&"initialized", &"guest_ready", &"linked_ready"]
		&"ensure_guest": return kind in [&"guest_ready", &"linked_ready", &"identity_unavailable", &"busy", &"storage_unavailable"]
		&"link_google": return kind in [&"linked_ready", &"account_conflict", &"link_failed", &"identity_unavailable", &"busy", &"cancelled", &"activity_unavailable", &"provider_unavailable", &"sign_in_unavailable", &"sign_in_failed", &"unsupported_credential"]
		&"prepare_recovery": return kind in [&"recovery_prepared", &"recovery_failed", &"recovery_not_found", &"account_conflict", &"identity_unavailable", &"busy", &"cancelled", &"activity_unavailable", &"provider_unavailable", &"sign_in_unavailable", &"sign_in_failed", &"unsupported_credential"]
		&"confirm_recovery": return kind in [&"recovered_ready", &"recovery_failed", &"storage_unavailable"]
		&"cancel_recovery": return kind == &"cancelled"
		&"sign_out": return kind in [&"logged_out", &"credential_clear_failed"]
		&"token": return kind in [&"token_received", &"token_unavailable", &"not_signed_in"]
		&"identity_token": return kind in [&"identity_token_received", &"token_unavailable", &"not_signed_in"]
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
