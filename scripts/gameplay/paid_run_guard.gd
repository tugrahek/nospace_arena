class_name PaidRunGuard
extends Node

## Run-local access lease. It never modifies procedural content or gameplay algorithms.
const Access = preload("res://scripts/meta/content_access.gd")
const CHARACTER_SALT: int = 2
const ARENA_SALT: int = 1
signal authority_lost
var _session: Node
var _economy: Node
var _entered: bool = false
var _stopped: bool = false
var _stamp: Dictionary = {}
var _dependencies: Dictionary = {}
var _loadout: Dictionary = {}
var _consumed: Dictionary = {}


## Configure before tree entry; the persistent session outlives this guard.
func configure(session: Node, economy: Node) -> bool:
	if is_inside_tree() or _session != null or session == null or economy == null: return false
	_session = session; _economy = economy
	return true


func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	_session.changed.connect(_changed)


func _exit_tree() -> void:
	if is_instance_valid(_session): _session.changed.disconnect(_changed)


## Exactly one entry. Only the actual mode's authored rules exempt selected dependencies.
func enter(mode: int, seed: int, campaign_level: int = -1) -> bool:
	if _entered or _stopped: return false
	_entered = true; _stamp = _session.access_stamp(); _loadout = _session.loadout()
	if mode == SeedManager.Mode.DAILY:
		_loadout.character = ContentCatalog.CHARACTERS[DailySeed.to_index(seed, CHARACTER_SALT, ContentCatalog.CHARACTERS.size())].id
		_loadout.arena = ContentCatalog.ARENAS[DailySeed.to_index(seed, ARENA_SALT, ContentCatalog.ARENAS.size())].id
	else:
		_depend("character", _loadout.character)
		if mode == SeedManager.Mode.CAMPAIGN:
			var level: LevelData = ContentCatalog.level_at(campaign_level)
			if level == null: _stop(); return false
			_loadout.arena = level.arena.id
		else: _depend("arena", _loadout.arena)
	return check_access()


func _depend(kind: String, id: StringName) -> void:
	if not Access.independent(_economy, kind, id): _dependencies[kind] = id


## Defensive resolved selection; invalidation never substitutes an arena in an active run.
func loadout() -> Dictionary:
	return _loadout.duplicate()


## Independently earned access survives logout; another account cannot adopt a paid run.
func check_access() -> bool:
	if not _entered or _stopped: return false
	for kind: String in _dependencies:
		var id: StringName = _dependencies[kind]
		if Access.independent(_economy, kind, id): continue
		if _session.access_stamp() != _stamp or not Access.selectable(_economy, _session, kind, id):
			_stop(); return false
	return true


## Commit resource use once, checking before and after reentrant boost/currency callbacks.
func consume_once(key: StringName, action: Callable) -> bool:
	if _consumed.has(key) or not check_access(): return false
	_consumed[key] = true
	var result: Variant = action.call()
	return check_access() and result is bool and result


func _changed() -> void:
	if _entered and not _stopped: check_access()


func _stop() -> void:
	if _stopped: return
	_stopped = true
	authority_lost.emit()
