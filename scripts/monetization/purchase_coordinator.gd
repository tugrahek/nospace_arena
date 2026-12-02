class_name PurchaseCoordinator
extends Node

## Consumable orchestration only. All results are observations; no wallet/delivery/ack/consume calls.
const ApiContracts = preload("res://scripts/monetization/backend_api_contracts.gd")
const Contracts = preload("res://scripts/monetization/purchase_recovery_contracts.gd")
const Retry = preload("res://scripts/monetization/purchase_retry_policy.gd")
const Store = preload("res://scripts/monetization/secure_purchase_store.gd")
const Evidence = preload("res://scripts/monetization/purchase_callback_evidence.gd")
signal recovery_changed(record_id: String, phase: StringName)
var _account: Node
var _api: Node
var _store: Node
var _backend: RefCounted
var _service: Node
var _epoch: int = 0
var _lane: bool = false
var _owned_needed: bool = true
var _incoming: Array[Dictionary] = []
var _waits: Dictionary = {}
var _checkout: Dictionary = {}
var _api_context: Dictionary = {}
var _retry: Retry = Retry.new()
var _timer: SceneTreeTimer
var _purchase: Dictionary = {}
var _session: Dictionary = {}
var _evidence: Evidence


## Configure before entering the tree. Production API/store remain independently fail-closed.
func configure(account: Node, api: Node, store: Node, backend: RefCounted, service: Node) -> bool:
	if is_inside_tree() or _account != null: return false
	_account = account; _api = api; _store = store; _backend = backend; _service = service
	return _api.configure_attempt_permit(_permit)


func _ready() -> void:
	_session = {"uid": _account.current_uid(), "generation": _account.session_generation()}
	_evidence = Evidence.new(_store)
	_evidence.preservation_failed.connect(func() -> void: recovery_changed.emit("", &"storage_unavailable"))
	_account.session_changed.connect(_session_changed)
	_api.request_completed.connect(_on_api)
	_api.request_cancelled.connect(_on_cancelled)
	_backend.coin_observed.connect(_observed)
	_backend.recovery_requested.connect(wake)
	if _backend.has_method("enable_coin_observations"): _backend.enable_coin_observations()
	_service.restore_completed.connect(func(_token: int) -> void: _kick())
	wake()


func _exit_tree() -> void:
	_epoch += 1
	if is_instance_valid(_api): _api.cancel()
	for request: int in _waits.keys(): _on_cancelled(request)
	if _timer != null and _timer.timeout.is_connected(_kick): _timer.timeout.disconnect(_kick)
	_timer = null
	_incoming.clear(); _api_context = {}


func is_available() -> bool:
	return is_inside_tree() and _account.is_available() and not _account.current_uid().is_empty() and \
		_api.is_available() and _store.is_available() and _service.is_available()


func begin(token: int, sku: StringName) -> bool:
	if not is_available() or _lane or not _incoming.is_empty() or not _purchase.is_empty(): return false
	_lane = true
	_purchase = {"token": token, "epoch": _epoch, "preparing": true}
	_prepare.call_deferred(token, String(sku), _epoch)
	return true


func wake() -> void:
	_owned_needed = true
	_kick()


func idle() -> void:
	_kick()


func _kick() -> void:
	if is_inside_tree(): _run.call_deferred()


func _notification(what: int) -> void:
	if what == NOTIFICATION_APPLICATION_RESUMED and _account != null: wake()


func _current(epoch: int) -> bool:
	return is_inside_tree() and epoch == _epoch and not _account.current_uid().is_empty() and \
		_account.current_uid() == _session.uid and _account.session_generation() == _session.generation


func _prepare(token: int, sku: String, epoch: int) -> void:
	if not _preparing(token, epoch): return
	var listing: Dictionary = await _store.execute("list")
	if not _preparing(token, epoch): return
	var offer: Dictionary = _backend.checkout_offer(StringName(sku))
	if not listing.ok or offer.is_empty(): _prepare_failed(token, epoch); return
	for r: Dictionary in listing.data.records:
		if r.phase not in ["USER_CANCELLED", "CONSUMED_OBSERVED"]: _prepare_failed(token, epoch); return
	var binding: Dictionary = await _call_api("account_binding", [], {})
	if not _preparing(token, epoch): return
	if binding.code != &"ok": _prepare_failed(token, epoch); return
	var intent: Dictionary = await _call_api("create_checkout_intent", [sku], {})
	if not _preparing(token, epoch): return
	if intent.code != &"ok" or intent.data.obfuscatedAccountId != binding.data.accountBinding:
		_prepare_failed(token, epoch); return
	var d: Dictionary = intent.data
	var fields: PackedStringArray = [d.intentId, sku, d.obfuscatedAccountId, d.obfuscatedProfileId,
		offer.purchase_option_id, offer.offer_id if offer.get("offer_id") is String else "", d.expiresAt]
	var reserved: Dictionary = await _store.execute("reserve", "", 0, fields)
	if not _preparing(token, epoch): return
	if not reserved.ok: _prepare_failed(token, epoch); return
	var r: Dictionary = reserved.data.record
	_checkout = r.duplicate(true)
	_checkout.merge({"handle": reserved.data.handle, "uid": _account.current_uid(), "generation": _account.session_generation(), "flow": token})
	var armed: Dictionary = await _store.execute("mark", r.id, int(r.revision), ["LAUNCH_UNKNOWN", ""])
	if not _preparing(token, epoch): return
	if not armed.ok: _prepare_failed(token, epoch); return
	_lane = false
	_purchase.preparing = false
	_backend.purchase_attributed(token, StringName(sku), _checkout.duplicate(true))
	_kick()


func _prepare_failed(token: int, epoch: int) -> void:
	if not _preparing(token, epoch): return
	_lane = false
	_progress(token, epoch, &"blocked")


func _preparing(token: int, epoch: int) -> bool:
	return _current(epoch) and _purchase.get("token", 0) == token and _purchase.get("epoch", -1) == epoch


func _progress(token: int, epoch: int, result: StringName) -> void:
	if _purchase.get("token", 0) != token or _purchase.get("epoch", -1) != epoch: return
	if result != &"pending": _purchase = {} # Retire before external/reentrant callbacks.
	_service.coordinated_purchase(token, result)


## Error/cancel signals describe the UI flow, never proof of absent payment or permission to erase.
func flow_finished(token: int, cancelled: bool) -> void:
	if _purchase.get("token", 0) == token:
		var preparing: bool = _purchase.preparing
		_purchase = {}
		if preparing: _lane = false; _api.cancel()
	if _checkout.get("flow", 0) != token: return
	var epoch: int = _epoch
	var read: Dictionary = await _store.execute("read", _checkout.id)
	if not _current(epoch) or not read.ok: return
	if read.data.phase != "LAUNCH_UNKNOWN": return
	await _store.execute("mark", read.data.id, int(read.data.revision),
		["USER_CANCELLED" if cancelled else "AMBIGUOUS", "cancelled" if cancelled else "transport"])
	if _current(epoch): _kick()


func _observed(entry: Dictionary, context: Dictionary) -> void:
	var job: Dictionary = _evidence.accept(entry, context)
	if job.is_empty() or job.queued or job.busy: return
	if not context.is_empty() and (context.get("uid") != _account.current_uid() or context.get("generation") != _account.session_generation()):
		_evidence.preserve(job)
		return
	job.queued = true
	_incoming.append(job)
	_kick()


func _run() -> void:
	if not is_inside_tree() or not is_instance_valid(_account) or not is_instance_valid(_store): return
	if _lane or _account.current_uid().is_empty() or not _store.is_available(): return
	_lane = true
	var epoch: int = _epoch
	while not _incoming.is_empty():
		var next: Dictionary = _incoming.pop_front()
		await _persist(next, epoch)
		next.queued = false
		if not _current(epoch): return
	if is_available() and _owned_needed:
		_owned_needed = false
		if _service.restore_purchases() == 0: _owned_needed = true
	if is_available():
		var listed: Dictionary = await _store.execute("list")
		if not _current(epoch): return
		if listed.ok:
			for r: Dictionary in listed.data.records:
				await _reconcile(r, epoch)
				if not _current(epoch): return
	_lane = false
	if not _incoming.is_empty(): _kick()


func _persist(job: Dictionary, epoch: int) -> void:
	var c: Dictionary = Contracts.candidate(job.entry)
	if c.is_empty() or c.binding.is_empty() or c.profile.is_empty():
		await _evidence.preserve(job, "missing_attribution" if not c.is_empty() else "invalid_purchase"); return
	var listed: Dictionary = await _store.execute("list")
	if not _current(epoch) or not listed.ok: await _evidence.preserve(job); return
	var match_record: Dictionary = {}
	for r: Dictionary in listed.data.records:
		if r.intentId == c.profile and r.binding == c.binding and r.sku == c.sku:
			if not match_record.is_empty(): await _evidence.preserve(job, "attribution_conflict"); return
			match_record = r
	if match_record.is_empty(): await _evidence.preserve(job); return
	var saved: Dictionary = await _store.execute("capture", match_record.id, int(match_record.revision), _capture_fields(c))
	if not _current(epoch): await _evidence.preserve(job); return
	if not saved.ok:
		await _evidence.preserve(job, "attribution_conflict")
		if _current(epoch): _progress(int(job.context.get("flow", 0)), epoch, &"blocked")
		return
	_evidence.complete(job)
	recovery_changed.emit(saved.data.id, StringName(saved.data.phase))
	_progress(int(job.context.get("flow", 0)), epoch, &"pending" if c.state == "PENDING" else &"recorded")


func _capture_fields(c: Dictionary) -> PackedStringArray:
	return [c.token, c.state, c.sku, c.binding, c.profile]


func _reconcile(r: Dictionary, epoch: int) -> void:
	if r.phase in ["REVIEW", "PAUSED", "USER_CANCELLED", "CONSUMED_OBSERVED", "RESERVED"]: return
	if int(r.statusCount) >= 10: await _mark(r, "PAUSED", "budget"); return
	var attempts: int = int(r.verifyCount) if int(r.verifyCount) > 0 and r.phase != "CREDIT_OBSERVED" else int(r.statusCount)
	var delay: float = _retry.remaining(r.id, attempts, Time.get_ticks_msec())
	if delay > 0:
		_schedule(delay); return
	var status: Dictionary = await _call_api("checkout_status", [r.intentId], r)
	if not _current(epoch): return
	var fresh: Dictionary = await _store.execute("read", r.id)
	if not _current(epoch) or not fresh.ok: return
	r = fresh.data
	if status.code != &"ok":
		if status.code in [&"permit_unavailable", &"authentication_unavailable"]:
			await _mark(r, "PAUSED", "storage" if status.code == &"permit_unavailable" else "transport"); return
		if r.phase == "PENDING": return
		await _mark(r, "PAUSED" if int(r.statusCount) >= 10 else "AMBIGUOUS", "transport")
		var spent: int = int(r.verifyCount) if int(r.verifyCount) > 0 else int(r.statusCount)
		_retry.postpone(r.id, maxi(1, spent), Time.get_ticks_msec()); _schedule(30); return
	if status.data.historicalCredit != null:
		if status.data.purchaseStatus != "credited": await _mark(r, "REVIEW", "server_review"); return
		var consumed: bool = status.data.consumptionStatus == "consumed"
		await _mark(r, "CONSUMED_OBSERVED" if consumed else "CREDIT_OBSERVED", "")
		if not consumed:
			_retry.postpone(r.id, maxi(1, int(r.statusCount)), Time.get_ticks_msec()); _schedule(30)
		return
	if r.phase in ["UNKNOWN", "LAUNCH_UNKNOWN"]: await _mark(r, "REVIEW", "missing_context"); return
	if r.phase == "PENDING": return
	if r.phase == "CREDIT_OBSERVED": await _mark(r, "REVIEW", "server_review"); return
	if status.data.intentStatus == "cancelled": await _mark(r, "REVIEW", "server_review"); return
	await _verify(r, epoch)


func _verify(r: Dictionary, epoch: int) -> void:
	if int(r.verifyCount) >= 5: await _mark(r, "PAUSED", "budget"); return
	var claim: Dictionary = await _store.execute("claim", r.id)
	if not _current(epoch) or not claim.ok or claim.data.token.is_empty(): return
	var result: Dictionary = await _call_api("verify_purchase", [r.intentId, r.sku, claim.data.token], claim.data)
	if not _current(epoch): return
	var fresh: Dictionary = await _store.execute("read", r.id)
	if not _current(epoch) or not fresh.ok: return
	r = fresh.data
	var phase: String = "AMBIGUOUS"
	var reason: String = "transport"
	if result.code == &"ok":
		match result.data.outcome:
			"credited", "already_credited": phase = "CREDIT_OBSERVED"; reason = ""
			"review", "cancelled": phase = "REVIEW"; reason = "server_review"
			"pending": phase = "PENDING"; reason = ""
	elif result.code in [&"permit_unavailable", &"authentication_unavailable"]:
		phase = "PAUSED"; reason = "storage" if result.code == &"permit_unavailable" else "transport"
	if phase == "AMBIGUOUS" and int(r.verifyCount) >= 5: phase = "PAUSED"; reason = "budget"
	await _mark(r, phase, reason)
	_retry.postpone(r.id, maxi(1, int(r.verifyCount)), Time.get_ticks_msec())
	if phase in ["AMBIGUOUS", "CREDIT_OBSERVED"]: _schedule(30)


func _mark(r: Dictionary, phase: String, reason: String) -> void:
	var saved: Dictionary = await _store.execute("mark", r.id, int(r.revision), [phase, reason])
	if saved.ok: recovery_changed.emit(r.id, StringName(phase))


func _schedule(seconds: float) -> void:
	if _timer != null and _timer.time_left > 0: return
	_timer = get_tree().create_timer(seconds)
	_timer.timeout.connect(_kick, CONNECT_ONE_SHOT)


func _permit(_request: int, _attempt: int, operation: StringName, fields: Dictionary) -> bool:
	var epoch: int = _epoch
	if _api_context.is_empty() or fields.get("intentId") != _api_context.intentId: return false
	var id: String = _api_context.id
	var current: Dictionary = await _store.execute("claim" if operation == &"verify" else "read", id)
	if not _current(epoch) or not current.ok: return false
	if operation == &"verify" and (current.data.token != fields.get("purchaseToken") or current.data.sku != fields.get("sku")): return false
	var result: Dictionary = await _store.execute("permit", id, int(current.data.revision), [String(operation), "0"])
	return _current(epoch) and result.ok


func _call_api(method: String, args: Array, record: Dictionary) -> Dictionary:
	var epoch: int = _epoch
	_api_context = record.duplicate(true)
	var request: int = _api.callv(method, args)
	if request == 0:
		_api_context = {}; return {"code": &"transport_unknown", "data": {}}
	var call: Store.Call = Store.Call.new()
	_waits[request] = call
	var result: Dictionary = await call.completed
	if epoch == _epoch: _api_context = {}
	return result


func _on_api(request: int, uid: String, generation: int, _operation: StringName, result: StringName, data: Dictionary) -> void:
	if uid != _account.current_uid() or generation != _account.session_generation(): _on_cancelled(request); return
	if not _waits.has(request): return
	var call: Store.Call = _waits[request]; _waits.erase(request)
	call.finish({"code": result, "data": data})


func _on_cancelled(request: int) -> void:
	if not _waits.has(request): return
	var call: Store.Call = _waits[request]; _waits.erase(request)
	call.finish({"code": &"stale_session", "data": {}})


func _session_changed(_uid: String, _generation: int) -> void:
	var original: Dictionary = _purchase.duplicate()
	_epoch += 1
	_session = {"uid": _uid, "generation": _generation}
	_api.cancel()
	for request: int in _waits.keys(): _on_cancelled(request)
	_incoming.clear(); _api_context = {}; _retry.clear(); _lane = false
	_checkout = {}
	_evidence.preserve_all()
	if not original.is_empty(): _progress(int(original.token), int(original.epoch), &"blocked")
	wake()


## Current-owner presentation only; no tokens, bindings, handles or stale observations.
func current_observations() -> Dictionary:
	var epoch: int = _epoch
	if not _current(epoch): return {"ok": false, "records": []}
	var listed: Dictionary = await _store.execute("list")
	if not _current(epoch) or not listed.ok: return {"ok": false, "records": []}
	var result: Array[Dictionary] = []
	for record: Dictionary in listed.data.records:
		result.append({"id": record.id, "phase": record.phase, "reason": record.reason})
	return {"ok": true, "records": result}
