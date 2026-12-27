class_name ProgressIdentityToken
extends Node

## One transient identity token; synchronous mocks, timeout and identity changes are fenced.
signal finished()
const TIMEOUT_SECONDS: float = 10.0
var _account: Node
var _context: Dictionary
var _request: int = 0
var _events: Array = []
var _done: bool = false
var _token: String = ""


func obtain(account: Node, context: Dictionary) -> String:
	_account = account; _context = context
	_account.identity_token_received.connect(_received)
	_account.operation_completed.connect(_completed)
	_account.session_changed.connect(_session_changed)
	_account.identity_changed.connect(_identity_changed)
	var timer: Timer = Timer.new()
	timer.one_shot = true; timer.wait_time = TIMEOUT_SECONDS
	add_child(timer); timer.timeout.connect(_finish); timer.start()
	_request = _account.request_identity_id_token()
	if _request == 0: _finish()
	for event: Array in _events: _deliver(event)
	_events.clear()
	if not _done: await finished
	timer.stop()
	_account.identity_token_received.disconnect(_received)
	_account.operation_completed.disconnect(_completed)
	_account.session_changed.disconnect(_session_changed)
	_account.identity_changed.disconnect(_identity_changed)
	var token: String = _token
	_token = ""
	return token


func _received(request: int, uid: String, generation: int, token: String) -> void:
	var event: Array = [request, uid, generation, token]
	if _request == 0:
		if _events.size() < 16: _events.append(event)
		else: _finish()
	else: _deliver(event)


func _deliver(event: Array) -> void:
	if _done or event[0] != _request: return
	if event[1] == _context.uid and event[2] == _context.generation and _current(): _token = event[3]
	_finish()


func _completed(request: int, operation: StringName, result: StringName) -> void:
	if operation != &"identity_token" or result == &"identity_token_received": return
	_received(request, "", _context.generation, "")


func _session_changed(_uid: String, _generation: int) -> void:
	_finish()


func _identity_changed() -> void:
	_finish()


func _current() -> bool:
	return _account.identity_uid() == _context.uid and _account.session_generation() == _context.generation and \
		_account.is_identity_linked() and not _account.identity_busy()


func _finish() -> void:
	if _done: return
	_done = true
	finished.emit()
