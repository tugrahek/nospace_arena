extends GutTest

const H = preload("res://test/helpers/paid_store_session_fixture.gd")
const Probe = preload("res://test/helpers/paid_game_probe.gd")
const SCENE: PackedScene = preload("res://scenes/main/Game.tscn")
const PATH: String = "user://step34e3a-game-test.json"
var _session: H.SessionPort
var _original: Variant
var _original_path: String
var _mode: Array


func before_each() -> void:
	_original = Economy.get("_data"); _original_path = Economy.get("_save_path")
	Economy.set("_data", SaveData.new_default()); Economy.set("_save_path", PATH)
	_mode = [SeedManager.mode, SeedManager.is_daily, SeedManager.daily_seed, SeedManager.campaign_level]
	SeedManager.enter_free(); GameState.reset()
	_session = H.SessionPort.new(); add_child_autofree(_session)


func after_each() -> void:
	get_tree().paused = false; Engine.time_scale = 1.0; GameState.reset()
	Economy.set("_data", _original); Economy.set("_save_path", _original_path)
	SeedManager.mode = _mode[0]; SeedManager.is_daily = _mode[1]
	SeedManager.daily_seed = _mode[2]; SeedManager.campaign_level = _mode[3]
	for suffix: String in ["", ".tmp", ".bak"]:
		if FileAccess.file_exists(PATH + suffix): DirAccess.remove_absolute(PATH + suffix)


func _game(after_boosts: Callable = Callable()) -> Probe:
	var scene: Node = SCENE.instantiate(); scene.set_script(Probe)
	var game: Probe = scene as Probe
	game.session_port = _session; game.after_boosts = after_boosts
	game.process_mode = Node.PROCESS_MODE_DISABLED
	add_child_autofree(game)
	return game


func _frames() -> void:
	for _i: int in 4: await get_tree().process_frame


func test_actual_game_rejects_entry_before_boosts_initialization_and_any_rewards() -> void:
	_session.during_loadout = _session.invalidate
	var before: Dictionary = Economy.get("_data").to_dict().duplicate(true)
	var game: Probe = _game()
	assert_eq(game.boost_calls, 0); assert_eq(game.stages_started, 0); assert_eq(game.characters_applied, 0)
	await _frames(); assert_eq(game.menu_calls, 1); assert_false(get_tree().paused)
	game._on_run_ended(10000); game._on_retry(); game._on_next(); game._advance_stage()
	await _frames(); assert_eq(game.menu_calls, 1); assert_eq(game.stages_started, 0)
	assert_eq(Economy.get("_data").to_dict(), before); assert_eq(GameState.status, GameState.Status.IDLE)


func test_loss_after_valid_boost_consumption_exits_before_arena_without_refund_or_second_consumption() -> void:
	var data: SaveData = Economy.get("_data")
	data.add_boost(&"extra_life", 1); data.set_boost_armed(&"extra_life", true)
	var game: Probe = _game(_session.invalidate)
	assert_eq(game.boost_calls, 1); assert_eq(game.stages_started, 0)
	assert_eq(Economy.boost_count(&"extra_life"), 0)
	await _frames(); assert_eq(game.menu_calls, 1)
	game._on_retry(); game._on_next(); game._advance_stage(); await _frames()
	assert_eq(game.boost_calls, 1); assert_eq(game.menu_calls, 1)
	assert_eq(Economy.boost_count(&"extra_life"), 0); assert_eq(Economy.balance(), 0)


func test_reentrant_game_started_invalidation_cannot_initialize_paid_arena_or_character() -> void:
	GameState.game_started.connect(_session.invalidate, CONNECT_ONE_SHOT)
	var game: Probe = _game()
	assert_eq(game.stages_started, 0); assert_eq(game.characters_applied, 0)
	await _frames(); assert_eq(game.menu_calls, 1); assert_eq(Economy.balance(), 0)


func test_active_paid_run_loss_pauses_and_exits_idempotently_without_fabricated_completion() -> void:
	var before: Dictionary = Economy.get("_data").to_dict().duplicate(true)
	var game: Probe = _game(); assert_eq(game.stages_started, 1); assert_eq(game.characters_applied, 1)
	_session.invalidate(); assert_true(get_tree().paused)
	_session.invalidate(); game._on_run_ended(99999)
	await _frames(); assert_eq(game.menu_calls, 1); assert_false(get_tree().paused)
	assert_eq(Economy.get("_data").to_dict(), before)
	assert_eq(GameState.status, GameState.Status.IDLE)


func test_earned_run_survives_offline_and_stage_transition_stays_usable() -> void:
	Economy.get("_data").unlock("character", &"drag")
	SeedManager.enter_level_endless()
	var game: Probe = _game(); _session.invalidate()
	assert_true(game._paid_guard.check_access()); assert_false(get_tree().paused)
	game._advance_stage(); assert_eq(game.stages_started, 2)
	await _frames(); assert_eq(game.menu_calls, 0)
	assert_true(Economy.is_unlocked("character", &"drag"))


func test_daily_uses_original_seed_assignments_without_paid_dependency() -> void:
	SeedManager.enter_daily(); _session.valid = false
	var game: Probe = _game()
	var loadout: Dictionary = game._paid_guard.loadout()
	assert_eq(loadout.character, ContentCatalog.CHARACTERS[DailySeed.to_index(SeedManager.daily_seed, 2, 3)].id)
	assert_eq(game._arena_data.id, loadout.arena)
	_session.invalidate(); await _frames(); assert_eq(game.menu_calls, 0)
	assert_eq(game.boost_calls, 1)


func test_campaign_assigned_arena_does_not_bypass_selected_character_access() -> void:
	SeedManager.enter_campaign(0)
	_session.equipment.character = &"pulse"; _session.equipment.arena = &"ember"; _session.valid = false
	var game: Probe = _game()
	assert_eq(game._arena_data.id, ContentCatalog.level_at(0).arena.id)
	_session.invalidate(); await _frames(); assert_eq(game.menu_calls, 0)
	assert_true(game._paid_guard.check_access())
