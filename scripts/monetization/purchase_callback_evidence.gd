class_name PurchaseCallbackEvidence
extends RefCounted

## RAM ownership of received evidence survives queue dequeue and session cancellation.
## Only confirmed native persistence releases it. Failed/unconfirmed writes remain explicit.
const Contracts = preload("res://scripts/monetization/purchase_recovery_contracts.gd")
const MAX_PENDING: int = 128
signal preservation_failed
var _store: Node
var _pending: Dictionary = {}


func _init(store: Node) -> void:
	_store = store


func accept(entry: Dictionary, context: Dictionary) -> Dictionary:
	var key: String = (JSON.stringify(entry) + ":" + JSON.stringify(context)).sha256_text()
	if _pending.has(key): return _pending[key]
	if _pending.size() >= MAX_PENDING:
		preservation_failed.emit(); return {}
	var job: Dictionary = {"key": key, "entry": entry.duplicate(true), "context": context.duplicate(true),
		"queued": false, "busy": false, "confirmed": false}
	_pending[key] = job
	return job


func complete(job: Dictionary) -> void:
	job.confirmed = true
	_pending.erase(job.key)


## Includes queued, in-flight and previously failed preservation. Never grants read/submission authority.
func preserve_all() -> void:
	for job: Dictionary in _pending.values(): preserve(job)


func preserve(job: Dictionary, reason: String = "missing_context") -> void:
	if job.confirmed or job.busy: return
	job.busy = true
	var c: Dictionary = Contracts.candidate(job.entry)
	var result: Dictionary
	if not c.is_empty() and job.context.get("handle") is String:
		result = await _store.execute("late", job.context.handle, 0, [c.token, c.state, c.sku, c.binding, c.profile])
	else:
		var token: Variant = job.entry.get("purchase_token")
		if not token is String or token.is_empty():
			job.busy = false; preservation_failed.emit(); return
		result = await _store.execute("quarantine", "", 0,
			[token, c.get("state", "UNKNOWN"), c.get("sku", ""), c.get("binding", ""), c.get("profile", ""), reason])
	job.busy = false
	if result.ok: complete(job)
	else: preservation_failed.emit() # Includes lost acknowledgement; never infer capture success.
