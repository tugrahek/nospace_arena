class_name PaidSpendCoordinator
extends Node

## Dependency-injected, disabled foundation for Step 34E.3. No startup checkout or economy writes.
const Contracts = preload("res://scripts/monetization/paid_spend_contracts.gd")
const Paid = preload("res://scripts/monetization/paid_api_contracts.gd")
const Call = preload("res://scripts/monetization/secure_purchase_store.gd").Call
signal spending_changed(request_id: String, phase: StringName)
signal preparation_completed(request_id: String, code: StringName)
var _account: Node
var _api: Node
var _store: Node
var _projection: Node
var _connected: bool = false
var _epoch: int = 0
var _session: Dictionary = {}
var _lane: bool = false
var _context: Dictionary = {}
var _waits: Dictionary = {}
var _timer: SceneTreeTimer


## Use a dedicated API instance; existing Play recovery keeps its own operation lane.
func configure(account: Node, api: Node, store: Node, projection: Node) -> bool:
	if is_inside_tree() or _account != null or account == null or api == null or store == null or projection == null: return false
	if not api.configure_projection(projection) or not api.configure_paid_permits(_reserve, _consume): return false
	_account = account; _api = api; _store = store; _projection = projection
	return true


func _ready() -> void:
	_session = {"uid": _account.current_uid(), "generation": _account.session_generation()}
	_account.session_changed.connect(_session_changed)
	_api.request_completed.connect(_on_api)
	_api.request_cancelled.connect(_cancelled)


func _exit_tree() -> void:
	set_offline()
	if is_instance_valid(_account): _account.session_changed.disconnect(_session_changed)
	if is_instance_valid(_api):
		_api.request_completed.disconnect(_on_api); _api.request_cancelled.disconnect(_cancelled)


## The connectivity owner must report loss, including failure before a transport callback.
func set_offline() -> void:
	_connected = false; _epoch += 1; _lane = false; _context = {}
	if is_instance_valid(_projection): _projection.set_offline()
	if is_instance_valid(_api): _api.cancel()
	for request: int in _waits.keys(): _cancelled(request)
	if _timer != null and _timer.timeout.is_connected(wake): _timer.timeout.disconnect(wake)
	_timer = null


## Reconnect grants dispatch eligibility only. Full fresh reconciliation is separate.
func set_connected() -> bool:
	if _account.current_uid().is_empty() or not _projection.set_connected(): return false
	_connected = true
	wake()
	return true


## No offline spending or cached ownership authority exists.
func is_available() -> bool:
	return is_inside_tree() and _connected and _account.is_available() and not _account.current_uid().is_empty() and \
		_api.is_available() and _store.is_available() and _projection.dispatch_epoch() > 0


## Only this explicit entry point may create a new logical operation.
func begin(item_kind: String, item_id: String, catalog_version: int) -> bool:
	if not is_available() or _lane or not Paid.item({"itemKind": item_kind, "itemId": item_id}) or catalog_version < 1: return false
	var epoch: int = _epoch
	var session: Dictionary = _session.duplicate()
	var intent: Dictionary = _store.capture_intent(item_kind, item_id, catalog_version)
	if intent.is_empty() or not _current(epoch) or session != _session: return false
	_lane = true
	_prepare.call_deferred(intent, epoch)
	return true


func _prepare(intent: Dictionary, epoch: int) -> void:
	if not _current(epoch) or intent.uid != _session.uid or intent.generation != _session.generation: return
	var prepared: Dictionary = await _store.prepare_intent(intent)
	if not _current(epoch): return
	if not prepared.ok:
		_lane = false; preparation_completed.emit("", StringName(prepared.code)); return
	var r: Dictionary = prepared.data
	preparation_completed.emit(r.requestId, &"ok")
	if _current(epoch): await _drive(r, epoch)
	if _current(epoch): _lane = false


## Resume original-owner records only; PAUSED/REVIEW require a future explicit recovery policy.
func wake() -> void:
	if is_inside_tree(): _resume.call_deferred()


func _resume() -> void:
	if _lane or not is_available(): return
	_lane = true
	var epoch: int = _epoch
	var listed: Dictionary = await _store.execute("list")
	if not _current(epoch): return
	if listed.ok:
		for r: Dictionary in listed.data.records:
			if r.phase != "RESOLVED": await _drive(r, epoch)
			if not _current(epoch): return
	_lane = false


func _current(epoch: int) -> bool:
	return epoch == _epoch and is_available() and _session.uid == _account.current_uid() and _session.generation == _account.session_generation()


func _drive(r: Dictionary, epoch: int) -> void:
	if not _current(epoch) or r.phase in ["RESOLVED", "PAUSED", "REVIEW"]: return
	if r.waitMs > 0: _schedule(float(r.waitMs) / 1000.0); return
	var post: bool = r.phase == "PREPARED" or r.reason == "receipt_unknown"
	if (post and r.postCount >= 5) or (not post and r.lookupCount >= 10):
		await _mark(r, "PAUSED", "budget", "", epoch); return
	var response: Dictionary = await _call(r, post)
	if not _current(epoch): return
	var read: Dictionary = await _store.execute("read", r.requestId)
	if not _current(epoch) or not read.ok: return
	r = read.data
	if response.code == &"ok":
		if not Paid.result(response.data) or response.data.historicalOutcome.request != Contracts.request(r):
			await _mark(r, "REVIEW", "integrity", "", epoch); return
		await _mark(r, "RESOLVED", "", response.data.historicalOutcome.outcome, epoch)
	elif response.code in [&"spending_integrity_conflict", &"request-conflict", &"spending-review-required", &"audit-limit-exceeded", &"allocation-limit-exceeded"]:
		await _mark(r, "REVIEW", "integrity", "", epoch)
	elif response.code in [&"permit_unavailable", &"authentication_unavailable"]:
		await _mark(r, "PAUSED", "storage" if response.code == &"permit_unavailable" else "authentication", "", epoch)
	else:
		await _mark(r, "AMBIGUOUS", "receipt_unknown" if not post and response.code == &"receipt_unknown" else "transport", "", epoch)
		if _current(epoch): _schedule(maxf(0.001, float(r.waitMs) / 1000.0))


func _mark(r: Dictionary, phase: String, reason: String, outcome: String, epoch: int) -> void:
	var fields: PackedStringArray = _payload(r)
	fields.append_array([phase, reason, outcome])
	var saved: Dictionary = await _store.execute("mark", r.requestId, int(r.revision), fields)
	if _current(epoch) and saved.ok: spending_changed.emit(r.requestId, StringName(saved.data.phase))


func _schedule(seconds: float) -> void:
	if _timer != null and _timer.time_left > 0: return
	_timer = get_tree().create_timer(seconds)
	_timer.timeout.connect(wake, CONNECT_ONE_SHOT)


func _payload(r: Dictionary) -> PackedStringArray:
	return [r.itemKind, r.itemId, str(int(r.catalogVersion))]


## Refresh retries share the logical call but must independently wait and consume another permit.
func _reserve(request: int, attempt: int, op: StringName, fields: Dictionary, stamp: int) -> Dictionary:
	var epoch: int = _epoch
	if _context.is_empty() or fields.get("requestId") != _context.requestId: return {}
	var id: String = _context.requestId
	var read: Dictionary = await _store.execute("read", id)
	if not _current(epoch) or _projection.dispatch_epoch() != stamp or not read.ok: return {}
	if attempt > 1 and read.data.waitMs > 0:
		await get_tree().create_timer(float(read.data.waitMs) / 1000.0).timeout
		if not _current(epoch) or _projection.dispatch_epoch() != stamp: return {}
		read = await _store.execute("read", id)
		if not _current(epoch) or not read.ok: return {}
	var immutable: Dictionary = Contracts.request(read.data)
	if immutable != Contracts.request(_context) or (op == &"paid_unlock" and immutable != fields): return {}
	var args: PackedStringArray = _payload(read.data)
	args.append_array([String(op), str(request), str(attempt), str(stamp)])
	var grant: Dictionary = await _store.execute("permit", id, int(read.data.revision), args)
	if not _current(epoch) or _projection.dispatch_epoch() != stamp or not grant.ok: return {}
	return {"ticket": grant.data.ticket, "fields": immutable}


func _consume(request: int, attempt: int, op: StringName, fields: Dictionary, stamp: int, ticket: String) -> bool:
	var epoch: int = _epoch
	if not _current(epoch) or _context.is_empty() or fields != Contracts.request(_context) or _projection.dispatch_epoch() != stamp: return false
	var args: PackedStringArray = _payload(fields)
	args.append_array([String(op), str(request), str(attempt), str(stamp), ticket])
	var used: Dictionary = await _store.execute("consume", fields.requestId, 0, args)
	return _current(epoch) and _projection.dispatch_epoch() == stamp and used.ok


func _call(r: Dictionary, post: bool) -> Dictionary:
	_context = r.duplicate(true)
	var epoch: int = _epoch
	var request: int = _api.paid_unlock(r.requestId, r.itemKind, r.itemId, int(r.catalogVersion)) if post else _api.paid_unlock_receipt(r.requestId)
	if request == 0: _context = {}; return {"code": &"transport_unknown", "data": {}}
	var call: Call = Call.new(); _waits[request] = call
	var result: Dictionary = await call.completed
	if epoch == _epoch: _context = {}
	return result


func _on_api(request: int, uid: String, generation: int, _operation: StringName, code: StringName, data: Dictionary) -> void:
	if uid != _account.current_uid() or generation != _account.session_generation(): _cancelled(request); return
	_complete(request, {"code": code, "data": data})


func _cancelled(request: int) -> void:
	_complete(request, {"code": &"stale_session", "data": {}})


func _complete(request: int, result: Dictionary) -> void:
	if not _waits.has(request): return
	var call: Call = _waits[request]; _waits.erase(request); call.finish(result)


func _session_changed(uid: String, generation: int) -> void:
	set_offline()
	_session = {"uid": uid, "generation": generation}
