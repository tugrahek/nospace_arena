class_name ProgressSyncCoordinator
extends Node

## Optional campaign-only sync. Server/persistence ports are injected before entering the tree.
signal changed()
var status: StringName = &"unavailable"
var _account: Node
var _read: Callable
var _apply: Callable
var _server: Callable
var _available: Callable
var _store: ProgressSyncStore
var _capsule: Dictionary = {}
var _preview: Dictionary = {}
var _preview_context: Dictionary = {}
var _busy: bool = false
var _epoch: int = 0
# A process restart always requires a deliberate resume; failed opt-out writes cannot auto-send.
var _armed: bool = false
@export var retry_cooldown_seconds: float = 60.0
var _retry_after_msec: int = 0


func configure(account: Node, read: Callable, apply: Callable, store: ProgressSyncStore,
		server: Callable, available: Callable) -> bool:
	if is_inside_tree() or _account != null or account == null or store == null: return false
	if not read.is_valid() or not apply.is_valid() or not server.is_valid() or not available.is_valid(): return false
	_account = account; _read = read; _apply = apply; _store = store
	_server = server; _available = available
	return true


func _ready() -> void:
	if _account == null: return
	_capsule = _store.load_capsule()
	_account.identity_changed.connect(_identity_changed)
	_account.session_changed.connect(_session_changed)
	_set_status(&"review_required" if _store.blocked else (&"paused" if _capsule.consent else &"off"))


func _session_changed(_uid: String, _generation: int) -> void:
	_identity_changed()


func _identity_changed() -> void:
	_epoch += 1; _busy = false; _armed = false; _preview.clear(); _preview_context.clear()
	_set_status(&"paused")


func _context() -> Dictionary:
	return {"uid": _account.identity_uid(), "generation": _account.session_generation(), "epoch": _epoch}


func _current(context: Dictionary) -> bool:
	return is_inside_tree() and context == _context() and _account.is_identity_linked() and not _account.identity_busy()


## Availability never opens provider UI or changes ownership. Another UID cannot adopt this capsule.
func can_sync() -> bool:
	if _account == null or _capsule.is_empty() or _store.blocked or _busy: return false
	var uid: String = _account.identity_uid()
	return _available.call() == true and ProgressSyncData.owner_valid(uid) and _account.is_identity_linked() and \
		not _account.identity_busy() and _capsule.owner in ["", uid]


func consented() -> bool:
	return not _capsule.is_empty() and _capsule.consent


## UI metadata only. Availability is never an identity or financial authority.
func presentation_status() -> StringName:
	if _capsule.is_empty() or _store.blocked: return &"review_required"
	if _available.call() != true: return &"unavailable"
	if not _account.is_identity_linked() or _account.identity_uid().is_empty(): return &"signed_out"
	if _capsule.owner not in ["", _account.identity_uid()]: return &"owner_conflict"
	return status


func cancel_preview() -> void:
	_preview.clear(); _preview_context.clear()
	_set_status(&"paused" if consented() else &"off")


func preview_stars() -> Dictionary:
	if _preview.is_empty(): return {}
	return {"local": _local(), "cloud": _preview.stars.duplicate(true),
		"merged": ProgressSyncData.merge(_local(), _preview.stars)}


## Fetch only; first adoption requires a separate confirmation after the preview.
func preview() -> void:
	if not can_sync(): return
	var context: Dictionary = _context()
	_busy = true; _set_status(&"syncing")
	var response: Variant = await _server.call(&"preview", {"schema": 1, "catalog": 1}, context.duplicate(true))
	if not _current(context): return
	if not _accepts(response, context): _finish(&"retry"); return
	if not ProgressSyncData.stars_valid(_read.call()): _finish(&"review_required"); return
	_preview = ProgressSyncData.canonical_projection(response.data); _preview_context = context
	_finish(&"preview")


## Persist exact-owner consent before any merge dispatch. Failed adoption never sends.
func confirm() -> void:
	if _preview.is_empty() or not can_sync() or not _current(_preview_context): return
	if not ProgressSyncData.stars_valid(_read.call()): _set_status(&"review_required"); return
	var next: Dictionary = _capsule.duplicate(true)
	next.owner = _preview_context.uid; next.consent = true
	next.cloud = _preview.duplicate(true)
	next.pending = ProgressSyncData.merge(_local(), _preview.stars)
	if not _save(next): _set_status(&"storage_error"); return
	_preview.clear(); _preview_context.clear()
	await sync_now()


## Pause immediately even if persistence fails. Startup never auto-resumes a saved consent bit.
func disable() -> void:
	_epoch += 1; _busy = false; _armed = false; _preview.clear(); _preview_context.clear()
	if _capsule.is_empty(): return
	var next: Dictionary = _capsule.duplicate(true)
	next.consent = false
	if not _save(next): _capsule.consent = false; _set_status(&"storage_error"); return
	_set_status(&"off")


## Explicit user resume is required in each process and after identity changes.
func sync_now() -> void:
	if not can_sync() or not consented(): return
	_armed = true
	await _sync()


## Called only by the main menu. No polling, periodic wake, in-run HTTP or repeated empty upload.
func sync_on_menu() -> void:
	if not _armed or not can_sync() or not consented(): return
	if Time.get_ticks_msec() < _retry_after_msec: return
	if not ProgressSyncData.stars_valid(_read.call()): _set_status(&"review_required"); return
	var pending: Dictionary = ProgressSyncData.merge(_capsule.pending, _local())
	var cloud: Dictionary = _capsule.cloud.get("stars", {})
	if not ProgressSyncData.uncovered(pending, cloud).is_empty(): await _sync()


func _sync() -> void:
	var context: Dictionary = _context()
	if not ProgressSyncData.stars_valid(_read.call()): _set_status(&"review_required"); return
	var next: Dictionary = _capsule.duplicate(true)
	next.pending = ProgressSyncData.merge(next.pending, _local())
	if not _save(next): _set_status(&"storage_error"); return
	_busy = true; _set_status(&"syncing")
	var response: Variant = await _server.call(&"merge", ProgressSyncData.request(next.pending), context.duplicate(true))
	if not _current(context): return
	if not _accepts(response, context): _finish(&"retry"); return
	_finish(_import(response.data))


func _accepts(response: Variant, context: Dictionary) -> bool:
	return response is Dictionary and response.size() == 2 and response.get("ok") == true and \
		ProgressSyncData.follows(response.get("data"), context.uid, _capsule.cloud)


func _import(projection: Dictionary) -> StringName:
	var next: Dictionary = _capsule.duplicate(true)
	next.cloud = ProgressSyncData.canonical_projection(projection)
	next.pending = ProgressSyncData.merge(next.pending, projection.stars)
	# Retain the confirmed cloud view before attempting the canonical profile import.
	if not _save(next): return &"storage_error"
	if not ProgressSyncData.stars_valid(_read.call()): return &"review_required"
	if _apply.call(ProgressSyncData.merge(_local(), next.pending)) != true: return &"storage_error"
	if not ProgressSyncData.stars_valid(_read.call()): return &"review_required"
	next.pending = ProgressSyncData.uncovered(ProgressSyncData.merge(_local(), next.pending), projection.stars)
	if not _save(next): return &"storage_error"
	return &"synced" if next.pending.is_empty() else &"pending"


func _local() -> Dictionary:
	var value: Variant = _read.call()
	return ProgressSyncData.merge({}, value) if ProgressSyncData.stars_valid(value) else {}


func _save(next: Dictionary) -> bool:
	if not _store.save_capsule(next):
		var recovered: Dictionary = _store.load_capsule()
		if not recovered.is_empty(): _capsule = recovered
		return false
	_capsule = next.duplicate(true)
	return true


func _finish(next: StringName) -> void:
	_busy = false
	_set_status(next)


func _set_status(next: StringName) -> void:
	status = next
	if next in [&"retry", &"storage_error"]:
		_retry_after_msec = Time.get_ticks_msec() + int(maxf(0.0, retry_cooldown_seconds) * 1000.0)
	elif next in [&"synced", &"pending"]: _retry_after_msec = 0
	changed.emit()
