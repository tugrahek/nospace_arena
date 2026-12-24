class_name RemoveAdsCache
extends RefCounted

## Minimal owner-bound projection. Protected persistence is supplied by trusted composition.
## No engine save, local IAP boolean, token, device ID or default/fallback key is accepted.
const MAX_VERSION: int = 9007199254740991
var _read: Callable
var _write: Callable
var _records: Dictionary = {}


func configure(read: Callable, write: Callable) -> bool:
	if _read.is_valid() or not read.is_valid() or not write.is_valid(): return false
	_read = read
	_write = write
	return true


## Offline restore is limited to this exact owner's last protected server projection.
func load_owner(uid: String) -> Dictionary:
	if uid.is_empty() or not _read.is_valid(): return {}
	var value: Variant = await _read.call(uid)
	if not valid(value, uid): return {}
	if not can_apply(uid, value): return _records.get(uid, {}).duplicate(true)
	_records[uid] = value.duplicate(true)
	return value.duplicate(true)


## Pure eligibility check shared by cache and coordinator before either mutates state.
func can_apply(uid: String, value: Variant, projection: Dictionary = {}) -> bool:
	if not valid(value, uid): return false
	for previous: Dictionary in [_records.get(uid, {}), projection]:
		if previous.is_empty(): continue
		if not valid(previous, uid) or value.version < previous.version or \
			(value.version == previous.version and value.status != previous.status): return false
	return true


## Monotone application; persistence failure never fabricates an offline receipt.
func apply_server(uid: String, value: Dictionary) -> bool:
	if not can_apply(uid, value) or not _write.is_valid(): return false
	var accepted: Dictionary = value.duplicate(true)
	# A confirmed revocation fences older disk data even when this write is unavailable.
	if accepted.status == "revoked": _records[uid] = accepted.duplicate(true)
	if not await _write.call(uid, accepted.duplicate(true)): return false
	if not can_apply(uid, accepted): return false
	_records[uid] = accepted.duplicate(true)
	return true


static func valid(value: Variant, uid: String) -> bool:
	if not value is Dictionary or value.size() != 3 or value.get("uid") != uid: return false
	var version: Variant = value.get("version")
	return value.get("status") in ["unknown", "active", "revoked"] and \
		(version is int or version is float) and is_finite(float(version)) and \
		float(version) == floor(float(version)) and version >= 0 and version <= MAX_VERSION
