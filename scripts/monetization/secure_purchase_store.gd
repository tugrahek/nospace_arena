class_name SecurePurchaseStore
extends Node

## The only engine/native storage bridge. Desktop remains unavailable; no engine file persistence.
const Contracts = preload("res://scripts/monetization/purchase_recovery_contracts.gd")
const MAX_RESPONSE_BYTES: int = 1048576
const TIMEOUT_SECONDS: float = 30.0
const CODES: Array[String] = ["ok", "invalid_record", "stale_session", "not_authenticated", "session_unavailable", "not_found", "invalid_handle", "context_conflict", "revision_conflict", "launch_blocked", "submission_blocked", "checkout_conflict", "capacity_exceeded", "storage_unavailable", "persistence_unconfirmed", "key_unavailable", "invalid_snapshot", "invalid_envelope", "crypto_unavailable"]

class Call extends RefCounted:
	signal completed(result: Dictionary)
	var context: Dictionary
	var done: bool = false
	var result: Dictionary = {}
	func finish(value: Dictionary) -> void:
		if done: return
		done = true; result = value; completed.emit(value)

var _account: Node
var _plugin: Object
var _pending: Dictionary = {}
var _sequence: int = 0


func configure(account: Node, plugin: Object = null) -> bool:
	if is_inside_tree() or _account != null: return false
	_account = account; _plugin = plugin
	return true


func _ready() -> void:
	if _account == null: _account = AccountService
	if _plugin == null and OS.get_name() == "Android" and Engine.has_singleton("NoSpaceAccount"):
		_plugin = Engine.get_singleton("NoSpaceAccount")
	if _plugin != null: _plugin.connect("recovery_event", _on_event)
	_account.session_changed.connect(_session_changed)


func _exit_tree() -> void:
	_session_changed("", -1)
	if is_instance_valid(_plugin) and _plugin.is_connected("recovery_event", _on_event): _plugin.disconnect("recovery_event", _on_event)
	if is_instance_valid(_account) and _account.session_changed.is_connected(_session_changed): _account.session_changed.disconnect(_session_changed)


func is_available() -> bool:
	return is_inside_tree() and is_instance_valid(_plugin) and is_instance_valid(_account) and _account.is_available()


## Fields contain no owner. Sensitive claim tokens are delivered only to the current session call.
func execute(operation: String, id: String = "", revision: int = 0, fields: PackedStringArray = []) -> Dictionary:
	if not is_available() or _sequence >= BackendApiContracts.MAX_SAFE_INTEGER: return _failure("storage_unavailable")
	if _account.current_uid().is_empty() and operation not in ["late", "quarantine"]: return _failure("not_authenticated")
	_sequence += 1
	var request: int = _sequence
	var call: Call = Call.new()
	call.context = {"uid": _account.current_uid(), "generation": _account.session_generation(), "operation": operation}
	_pending[request] = call
	get_tree().create_timer(TIMEOUT_SECONDS).timeout.connect(_timeout.bind(request), CONNECT_ONE_SHOT)
	_plugin.recovery(request, call.context.generation, operation, id, revision, fields)
	if call.done: return call.result
	return await call.completed


func _on_event(request: int, generation: int, kind: String, payload: String) -> void:
	if not _pending.has(request): return
	var call: Call = _pending[request]
	if generation != call.context.generation or _account.current_uid() != call.context.uid or _account.session_generation() != generation:
		_complete(request, _failure("stale_session")); return
	if kind not in CODES or payload.to_utf8_buffer().size() > MAX_RESPONSE_BYTES:
		_complete(request, _failure("storage_unavailable")); return
	if kind != "ok":
		_complete(request, _failure(kind)); return
	var parser: JSON = JSON.new()
	if parser.parse(payload) != OK or not Contracts.native_result(call.context.operation, parser.data):
		_complete(request, _failure("storage_unavailable")); return
	_complete(request, {"ok": true, "code": "ok", "data": parser.data})


func _session_changed(_uid: String, _generation: int) -> void:
	for request: int in _pending.keys(): _complete(request, _failure("stale_session"))


func _timeout(request: int) -> void:
	_complete(request, _failure("persistence_unconfirmed"))


func _complete(request: int, result: Dictionary) -> void:
	if not _pending.has(request): return
	var call: Call = _pending[request]
	_pending.erase(request)
	call.finish(result)


func _failure(code: String) -> Dictionary:
	return {"ok": false, "code": code, "data": {}}
