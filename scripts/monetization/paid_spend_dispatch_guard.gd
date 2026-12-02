class_name PaidSpendDispatchGuard
extends RefCounted

## Native capabilities and connectivity are checked across both asynchronous boundaries.
var _reserve: Callable
var _consume: Callable
var _account: Node
var _projection: Node
var _expected: Dictionary = {}


func _init(account: Node, projection: Node, reserve: Callable, consume: Callable) -> void:
	_account = account; _projection = projection; _reserve = reserve; _consume = consume


## Return only a current connected session's dispatch epoch.
func epoch() -> int:
	return _projection.dispatch_epoch() if is_instance_valid(_projection) else 0


## Defensive immutable payload copy for response validation before projection delivery.
func expected() -> Dictionary:
	return _expected.duplicate(true)


func _current(uid: String, generation: int, stamp: int) -> bool:
	return stamp > 0 and stamp == epoch() and is_instance_valid(_account) and _account.is_available() and \
		_account.current_uid() == uid and _account.session_generation() == generation


## Return the authorized epoch, never an authority reconstructed at response time.
func authorize(request: int, attempt: int, op: StringName, fields: Dictionary, uid: String, generation: int) -> int:
	var stamp: int = epoch()
	if not _current(uid, generation, stamp): return 0
	var grant: Variant = await _reserve.call(request, attempt, op, fields.duplicate(true), stamp)
	if not _current(uid, generation, stamp) or not grant is Dictionary: return 0
	if not BackendApiContracts.exact(grant, ["ticket", "fields"]) or not BackendApiContracts.opaque(grant.ticket): return 0
	if not PaidApiContracts.unlock_request(grant.fields) or grant.fields.requestId != fields.get("requestId"): return 0
	if op == &"paid_unlock" and grant.fields != fields: return 0
	_expected = grant.fields.duplicate(true)
	var consumed: Variant = await _consume.call(request, attempt, op, _expected.duplicate(true), stamp, grant.ticket)
	return stamp if consumed is bool and consumed and _current(uid, generation, stamp) else 0
