class_name RemoveAdsFixture
extends RefCounted

## Synthetic encrypted user-data fixture only; never wired to the production service.
const PATH: String = "user://step40d_projection_fixture.bin"
const PASSWORD: String = "synthetic-fixture-only-no-production-key"
var records: Dictionary = {}
var projection: Dictionary = {"uid": "ads-a", "status": "active", "version": 1}
var tokens: Array = []
var failure: bool = false
var write_failure: bool = false
var write_calls: int = 0
var server_calls: Array[StringName] = []
var before_server: Callable


func read_owner(uid: String) -> Dictionary:
	if not FileAccess.file_exists(PATH): return {}
	var file: FileAccess = FileAccess.open_encrypted_with_pass(PATH, FileAccess.READ, PASSWORD)
	if file == null: return {}
	var value: Variant = file.get_var(false)
	return value.get(uid, {}) if value is Dictionary else {}


func write_owner(uid: String, value: Dictionary) -> bool:
	write_calls += 1
	if write_failure: return false
	records[uid] = value.duplicate(true)
	var file: FileAccess = FileAccess.open_encrypted_with_pass(PATH, FileAccess.WRITE, PASSWORD)
	if file == null: return false
	file.store_var(records)
	file.close()
	return FileAccess.get_open_error() == OK


func server(operation: StringName, _fields: Dictionary) -> Dictionary:
	server_calls.append(operation)
	if before_server.is_valid(): before_server.call()
	return {"ok": not failure, "data": projection.duplicate(true)}


func owned() -> Dictionary:
	return {"ok": not failure, "tokens": tokens.duplicate()}


func cache() -> RemoveAdsCache:
	var result: RemoveAdsCache = RemoveAdsCache.new()
	result.configure(read_owner, write_owner)
	return result
