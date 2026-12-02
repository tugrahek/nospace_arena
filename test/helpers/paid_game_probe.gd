extends "res://scripts/core/game.gd"

## Real Game scene wiring; only external navigation and persistent mission IO are intercepted.
var session_port: Node
var menu_calls: int = 0
var boost_calls: int = 0
var stages_started: int = 0
var characters_applied: int = 0
var after_boosts: Callable


func _access_session() -> Node:
	return session_port


func _resolve_boosts() -> Dictionary:
	boost_calls += 1
	var result: Dictionary = super._resolve_boosts()
	if after_boosts.is_valid(): after_boosts.call()
	return result


func _start_stage(stage: int) -> void:
	stages_started += 1
	super._start_stage(stage)


func _apply_character(index: int) -> void:
	characters_applied += 1
	super._apply_character(index)


func _on_menu() -> void:
	menu_calls += 1


func _setup_missions() -> void:
	pass


func _setup_leaderboard() -> void:
	pass
