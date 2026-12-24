class_name RemoveAdsCoordinator
extends Node

## Disabled local integration port; no HTTP/native adapter, enrollment or startup requests.
## Trusted fixtures supply server/owned-query/protected-cache ports before entering the tree.
signal status_changed()

var status: StringName = &"unavailable"
var _account: Node
var _server: Callable
var _owned: Callable
var _cache: RemoveAdsCache
var _projection: Dictionary = {}
var _epoch: int = 0
var _busy: bool = false


func configure(account: Node, server: Callable, owned: Callable, cache: RemoveAdsCache) -> bool:
	if is_inside_tree() or _account != null or account == null or cache == null: return false
	if not server.is_valid() or not owned.is_valid(): return false
	_account = account; _server = server; _owned = owned; _cache = cache
	return true


func _ready() -> void:
	if _account == null: _account = AccountService
	_account.session_changed.connect(_session_changed)


func _session_changed(_uid: String, _generation: int) -> void:
	_epoch += 1; _busy = false; _projection.clear()
	_set_status(&"unavailable")


func can_restore() -> bool:
	return not _busy and _server.is_valid() and _owned.is_valid() and not _account.current_uid().is_empty()


## Ad suppression only; never used by a wallet, competitive reward or rewarded availability.
func suppresses_forced_ads() -> bool:
	return _projection.get("uid", "") == _account.current_uid() and _projection.get("status") == "active"


func _context() -> Dictionary:
	return {"uid": _account.current_uid(), "generation": _account.session_generation(), "epoch": _epoch}


func _current(context: Dictionary) -> bool:
	return is_inside_tree() and context.uid == _account.current_uid() and \
		context.generation == _account.session_generation() and context.epoch == _epoch


## Same-owner offline cache has no expiry. First activation requires the online server port.
func load_offline() -> void:
	if _cache == null or _busy or _account.current_uid().is_empty(): return
	var context: Dictionary = _context()
	var cached: Dictionary = await _cache.load_owner(context.uid)
	if not _current(context) or cached.is_empty(): return
	if not _cache.can_apply(context.uid, cached, _projection): return
	_projection = cached
	_set_status(StringName(cached.status))


## Restore completion is emitted only after every candidate has been server checked.
func restore() -> void:
	if not can_restore(): return
	var context: Dictionary = _context()
	_busy = true; _set_status(&"restoring")
	var owned: Variant = await _owned.call()
	if not _current(context): return
	if not owned is Dictionary or not owned.get("ok", false) or not owned.get("tokens") is Array:
		_finish(&"retry"); return
	for token: Variant in owned.tokens:
		if not token is String or token.is_empty(): _finish(&"review_required"); return
		var response: Variant = await _server.call(&"restore", {"token": token})
		if not _current(context): return
		if not await _accept(context, response): return
	var response: Variant = await _server.call(&"snapshot", {})
	if not _current(context): return
	if await _accept(context, response): _finish(StringName(_projection.status))


## Foreground/reconnect refresh never manufactures an intent or silently enrolls an account.
func reconcile() -> void:
	if not can_restore(): return
	var context: Dictionary = _context()
	_busy = true
	var response: Variant = await _server.call(&"snapshot", {})
	if not _current(context): return
	if await _accept(context, response): _finish(StringName(_projection.status))


func _accept(context: Dictionary, response: Variant) -> bool:
	if not response is Dictionary or not response.get("ok", false): _finish(&"retry"); return false
	var value: Variant = response.get("data")
	if value is Dictionary and value.get("status") in ["pending", "review_required"]:
		_finish(StringName(value.status)); return false
	if not RemoveAdsCache.valid(value, context.uid): _finish(&"review_required"); return false
	if not _cache.can_apply(context.uid, value, _projection): _finish(&"retry"); return false
	if value.status == "revoked": _projection = value.duplicate(true)
	if not await _cache.apply_server(context.uid, value):
		if _current(context): _finish(&"retry")
		return false
	if not _current(context): return false
	if not _cache.can_apply(context.uid, value, _projection): _finish(&"retry"); return false
	_projection = value.duplicate(true)
	return true


func _finish(next: StringName) -> void:
	_busy = false
	_set_status(next)


func _set_status(next: StringName) -> void:
	status = next
	status_changed.emit()
