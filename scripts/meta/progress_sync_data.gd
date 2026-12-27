class_name ProgressSyncData
extends RefCounted

## Campaign-only protocol. Never serialize SaveData or accept financial fields.
const SCHEMA: int = 1
const CATALOG: int = 1
const MAX_BYTES: int = 8192
const MAX_REVISION: int = 9007199254740991


static func owner_valid(uid: Variant) -> bool:
	if not uid is String or uid.is_empty() or uid.length() > 128 or uid.strip_edges() != uid: return false
	if uid.contains("/") or uid in [".", ".."] or (uid.begins_with("__") and uid.ends_with("__")): return false
	for index: int in uid.length():
		if uid.unicode_at(index) < 32 or uid.unicode_at(index) == 127: return false
	return true


static func stars_valid(value: Variant) -> bool:
	if not value is Dictionary or value.size() > ContentCatalog.LEVELS.size(): return false
	var ids: Array[String] = []
	for level: LevelData in ContentCatalog.LEVELS: ids.append(String(level.id))
	for id: Variant in value:
		if not id is String or not ids.has(id) or not integer(value[id], 3): return false
	return true


static func integer(value: Variant, maximum: int = MAX_REVISION) -> bool:
	return (value is int or value is float) and is_finite(float(value)) and \
		float(value) == floor(float(value)) and value >= 0 and value <= maximum


## Max is associative, commutative and idempotent. Zero is canonicalized to absence.
static func merge(a: Dictionary, b: Dictionary) -> Dictionary:
	var result: Dictionary = {}
	for source: Dictionary in [a, b]:
		for id: String in source:
			var best: int = maxi(int(result.get(id, 0)), int(source[id]))
			if best > 0: result[id] = best
	return result


static func uncovered(local: Dictionary, cloud: Dictionary) -> Dictionary:
	var result: Dictionary = {}
	for id: String in local:
		if local[id] > cloud.get(id, 0): result[id] = int(local[id])
	return result


static func projection_valid(value: Variant, uid: String) -> bool:
	return value is Dictionary and value.size() == 5 and value.get("schema") == SCHEMA and \
		value.get("catalog") == CATALOG and owner_valid(uid) and value.get("uid") == uid and \
		integer(value.get("revision")) and stars_valid(value.get("stars"))


## JSON readers may return integral floats; checked storage writes canonical integer lexemes.
static func canonical_projection(value: Dictionary) -> Dictionary:
	return {"schema": SCHEMA, "catalog": CATALOG, "uid": String(value.uid),
		"revision": int(value.revision), "stars": merge({}, value.stars)}


## Reject stale, conflicting equal revisions and newer snapshots that lose known bests.
static func follows(value: Variant, uid: String, previous: Dictionary) -> bool:
	if not projection_valid(value, uid): return false
	if previous.is_empty(): return true
	if not projection_valid(previous, uid) or value.revision < previous.revision: return false
	var stars: Dictionary = merge({}, value.stars)
	var old: Dictionary = merge({}, previous.stars)
	return stars == old if value.revision == previous.revision else merge(old, stars) == stars


static func empty_capsule() -> Dictionary:
	return {"schema": SCHEMA, "owner": "", "consent": false, "cloud": {}, "pending": {}}


static func capsule_valid(value: Variant) -> bool:
	if not value is Dictionary or value.size() != 5 or value.get("schema") != SCHEMA: return false
	if not value.get("consent") is bool or not value.get("cloud") is Dictionary: return false
	if not stars_valid(value.get("pending")): return false
	if value.get("owner") == "":
		return not value.consent and value.cloud.is_empty() and value.pending.is_empty()
	return owner_valid(value.get("owner")) and \
		(value.cloud.is_empty() or projection_valid(value.cloud, value.owner))


## Recovery/temp files cannot be re-owned; pending may clear only into a confirmed cloud maximum.
static func capsule_follows(value: Dictionary, previous: Dictionary) -> bool:
	if not capsule_valid(value) or not capsule_valid(previous): return false
	if previous.owner == "": return true
	if value.owner != previous.owner: return false
	if not previous.cloud.is_empty() and not follows(value.cloud, previous.owner, previous.cloud): return false
	var retained: Dictionary = merge(value.pending, value.cloud.get("stars", {}))
	return uncovered(previous.pending, retained).is_empty()


static func request(stars: Dictionary = {}) -> Dictionary:
	return {"schema": SCHEMA, "catalog": CATALOG, "stars": merge({}, stars)}
