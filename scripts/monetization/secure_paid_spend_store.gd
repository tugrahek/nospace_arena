class_name SecurePaidSpendStore
extends Node

## Android-only journal boundary. No desktop/plaintext fallback and no caller UID.
const Contracts = preload("res://scripts/monetization/paid_spend_contracts.gd")
const Call = preload("res://scripts/monetization/secure_purchase_store.gd").Call
const TIMEOUT_SECONDS: float = 30.0
const MAX_RESPONSE_BYTES: int = 1048576
const MAX_NATIVE_RECORDS: int = 256
const MAX_NATIVE_NODES: int = 4096
var _account: Node
var _plugin: Object
var _pending: Dictionary = {}
var _sequence: int = 0
var _attachment: int = 0


## Dependencies are immutable after entry into the scene tree.
func configure(account: Node, plugin: Object = null) -> bool:
	if is_inside_tree() or _account != null or account == null: return false
	_account = account; _plugin = plugin
	return true


func _ready() -> void:
	_attachment += 1
	if _account == null: _account = AccountService
	if _plugin == null and OS.get_name() == "Android" and Engine.has_singleton("NoSpaceAccount"):
		_plugin = Engine.get_singleton("NoSpaceAccount")
	if _plugin != null and _plugin.has_signal("paid_spend_event"): _plugin.connect("paid_spend_event", _on_event)
	_account.session_changed.connect(_session_changed)


func _exit_tree() -> void:
	_session_changed("", -1)
	if is_instance_valid(_plugin) and _plugin.is_connected("paid_spend_event", _on_event): _plugin.disconnect("paid_spend_event", _on_event)
	if is_instance_valid(_account): _account.session_changed.disconnect(_session_changed)


## Older native plugins without the paid protocol remain unavailable.
func is_available() -> bool:
	return is_inside_tree() and is_instance_valid(_account) and _account.is_available() and \
		is_instance_valid(_plugin) and _plugin.has_method("paidSpend") and _plugin.has_method("capturePaidSpend") and _plugin.has_signal("paid_spend_event")


## Freeze the accepted intent before deferral. Native capture is memory-only and owns the lease.
func capture_intent(kind: String, item: String, version: int) -> Dictionary:
	if not is_available() or _account.current_uid().is_empty(): return {}
	var context: Dictionary = {"uid": _account.current_uid(), "generation": _account.session_generation(),
		"attachment": _attachment, "fields": PackedStringArray([kind, item, str(version)])}
	var token: String = _plugin.capturePaidSpend(context.generation, kind, item, version)
	if not _matches_intent(context) or token.length() != 64 or not token.is_valid_hex_number(false): return {}
	context["token"] = token
	context.make_read_only()
	return context


## A stale intent cannot reach journal IO; native checks the captured lease again after main-thread deferral.
func prepare_intent(intent: Dictionary) -> Dictionary:
	if not _matches_intent(intent): return _failure("stale_session")
	var fields: PackedStringArray = intent.fields.duplicate()
	fields.append(intent.token)
	return await execute("prepare", "", 0, fields)


func _matches_intent(intent: Dictionary) -> bool:
	return is_available() and intent.get("attachment") == _attachment and intent.get("uid") == _account.current_uid() and \
		intent.get("generation") == _account.session_generation()


## A timeout is unconfirmed persistence; callers must rediscover the original native record.
func execute(op: String, id: String = "", revision: int = 0, fields: PackedStringArray = []) -> Dictionary:
	if not is_available() or _sequence >= BackendApiContracts.MAX_SAFE_INTEGER: return _failure("storage_unavailable")
	if _account.current_uid().is_empty(): return _failure("not_authenticated")
	_sequence += 1
	var request: int = _sequence
	var call: Call = Call.new()
	call.context = {"uid": _account.current_uid(), "generation": _account.session_generation(), "operation": op}
	_pending[request] = call
	get_tree().create_timer(TIMEOUT_SECONDS).timeout.connect(_timeout.bind(request), CONNECT_ONE_SHOT)
	_plugin.paidSpend(request, call.context.generation, op, id, revision, fields)
	if call.done: return call.result
	return await call.completed


func _on_event(request: int, generation: int, code: String, payload: String) -> void:
	if not _pending.has(request): return
	var call: Call = _pending[request]
	if generation != call.context.generation or _account.current_uid() != call.context.uid or _account.session_generation() != generation:
		_complete(request, _failure("stale_session")); return
	if code not in Contracts.CODES or payload.to_utf8_buffer().size() > MAX_RESPONSE_BYTES:
		_complete(request, _failure("storage_unavailable")); return
	if code != "ok": _complete(request, _failure(code)); return
	var parser: BackendApiContracts.StrictJson = BackendApiContracts.StrictJson.new(payload, MAX_NATIVE_RECORDS, MAX_NATIVE_NODES)
	if not parser.valid() or not Contracts.native_result(call.context.operation, parser.parsed):
		_complete(request, _failure("storage_unavailable")); return
	_complete(request, {"ok": true, "code": "ok", "data": parser.parsed})


func _session_changed(_uid: String, _generation: int) -> void:
	_attachment += 1
	for request: int in _pending.keys(): _complete(request, _failure("stale_session"))


func _timeout(request: int) -> void:
	_complete(request, _failure("persistence_unconfirmed"))


func _complete(request: int, result: Dictionary) -> void:
	if not _pending.has(request): return
	var call: Call = _pending[request]; _pending.erase(request); call.finish(result)


func _failure(code: String) -> Dictionary:
	return {"ok": false, "code": code, "data": {}}
