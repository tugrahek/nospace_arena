class_name ProgressSyncStore
extends RefCounted

## Separate checked capsule; never stores balances, ownership, purchases or credentials.
const PATH: String = "user://progress_sync.json"
const SUFFIXES: Array[String] = ["", ".bak", ".tmp"]
var blocked: bool = false
var _path: String


func _init(path: String = PATH) -> void:
	_path = path


## Corrupt or unsupported files are retained and block adoption rather than reset ownership.
func load_capsule() -> Dictionary:
	blocked = false
	var existed: bool = false
	for suffix: String in SUFFIXES:
		existed = existed or FileAccess.file_exists(_path + suffix)
		var value: Dictionary = _read(_path + suffix)
		if not value.is_empty(): return value
	blocked = existed
	return {} if blocked else ProgressSyncData.empty_capsule()


## Recover before reusing temp; a failed write retains the last valid owner/consent/pending.
func save_capsule(value: Dictionary) -> bool:
	if not ProgressSyncData.capsule_valid(value): return false
	var text: String = JSON.stringify(value)
	if text.to_utf8_buffer().size() > ProgressSyncData.MAX_BYTES: return false
	var old: Dictionary = load_capsule()
	if blocked or not ProgressSyncData.capsule_follows(value, old): return false
	if _read(_path).is_empty() and old.owner != "":
		for suffix: String in [".bak", ".tmp"]:
			if not _read(_path + suffix).is_empty():
				if not _remove(_path) or not _move(_path + suffix, _path): return false
				break
	if not _write_temp(text): return false
	if not _read(_path).is_empty():
		if not _remove(_path + ".bak") or not _move(_path, _path + ".bak"): return false
	elif not _remove(_path): return false
	return _move(_path + ".tmp", _path)


func _write_temp(text: String) -> bool:
	var file: FileAccess = FileAccess.open(_path + ".tmp", FileAccess.WRITE)
	if file == null: return false
	file.store_string(text)
	file.flush()
	var success: bool = file.get_error() == OK
	file.close()
	return success and FileAccess.get_file_as_string(_path + ".tmp") == text and not _read(_path + ".tmp").is_empty()


func _read(path: String) -> Dictionary:
	var file: FileAccess = FileAccess.open(path, FileAccess.READ)
	if file == null or file.get_length() > ProgressSyncData.MAX_BYTES: return {}
	var value: Dictionary = BackendApiContracts.decode(file.get_buffer(file.get_length()))
	return value if ProgressSyncData.capsule_valid(value) else {}


func _remove(path: String) -> bool:
	var absolute: String = ProjectSettings.globalize_path(path)
	if DirAccess.dir_exists_absolute(absolute): return false
	return not FileAccess.file_exists(path) or DirAccess.remove_absolute(absolute) == OK


func _move(source: String, target: String) -> bool:
	return DirAccess.rename_absolute(ProjectSettings.globalize_path(source), ProjectSettings.globalize_path(target)) == OK
