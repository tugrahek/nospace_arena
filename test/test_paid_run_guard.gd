extends GutTest

const H = preload("res://test/helpers/paid_store_session_fixture.gd")
var _economy: H.EconomyPort
var _session: H.SessionPort
var _guard: PaidRunGuard
var _consumptions: int


func before_each() -> void:
	_economy = H.EconomyPort.new(); _session = H.SessionPort.new()
	add_child_autofree(_economy); add_child_autofree(_session)
	_guard = PaidRunGuard.new(); _guard.configure(_session, _economy); add_child_autofree(_guard)
	_consumptions = 0; watch_signals(_guard)


func _consume() -> bool:
	_consumptions += 1; return true


func test_paid_run_cannot_enter_or_consume_when_authority_is_lost_during_selection() -> void:
	_session.during_loadout = _session.invalidate
	assert_false(_guard.enter(SeedManager.Mode.FREE, 0))
	assert_false(_guard.consume_once(&"boost", _consume)); assert_eq(_consumptions, 0)
	assert_signal_emit_count(_guard, "authority_lost", 1)


func test_paid_run_terminates_once_and_cannot_retry_advance_or_consume() -> void:
	assert_true(_guard.enter(SeedManager.Mode.LEVEL_ENDLESS, 0))
	assert_true(_guard.consume_once(&"boost", _consume))
	assert_false(_guard.consume_once(&"boost", _consume)); assert_eq(_consumptions, 1)
	_session.invalidate(); _session.invalidate()
	assert_false(_guard.check_access()); assert_false(_guard.enter(SeedManager.Mode.FREE, 0))
	assert_false(_guard.consume_once(&"other", _consume)); assert_eq(_consumptions, 1)
	assert_signal_emit_count(_guard, "authority_lost", 1)
	assert_eq(_guard.loadout().character, &"drag", "no mid-run substitution")


func test_valid_resource_commit_is_not_reversed_but_reentrant_loss_stops_further_consumption() -> void:
	assert_true(_guard.enter(SeedManager.Mode.FREE, 0))
	assert_false(_guard.consume_once(&"boost", func() -> bool:
		_consumptions += 1; _session.invalidate(); return true))
	assert_false(_guard.consume_once(&"supply", _consume)); assert_eq(_consumptions, 1)
	assert_signal_emit_count(_guard, "authority_lost", 1)


func test_free_and_earned_runs_ignore_paid_session_changes() -> void:
	_economy.data.unlock("character", &"drag")
	assert_true(_guard.enter(SeedManager.Mode.FREE, 0))
	_session.invalidate(); _session.stamp.uid = "owner-b"; _session.changed.emit()
	assert_true(_guard.check_access()); assert_true(_guard.consume_once(&"boost", _consume))
	assert_signal_not_emitted(_guard, "authority_lost")


func test_new_independent_ownership_keeps_an_existing_run_usable_after_logout() -> void:
	assert_true(_guard.enter(SeedManager.Mode.FREE, 0))
	_economy.data.unlock("character", &"drag"); _session.invalidate()
	assert_true(_guard.check_access()); assert_signal_not_emitted(_guard, "authority_lost")


func test_switch_to_another_account_with_same_right_cannot_adopt_the_original_run() -> void:
	assert_true(_guard.enter(SeedManager.Mode.FREE, 0))
	_session.stamp.uid = "owner-b"; _session.stamp.generation += 1; _session.changed.emit()
	assert_false(_guard.check_access()); assert_signal_emit_count(_guard, "authority_lost", 1)


func test_daily_assignments_match_existing_seed_and_have_no_selected_paid_dependency() -> void:
	_session.valid = false
	var seed: int = 20261202
	assert_true(_guard.enter(SeedManager.Mode.DAILY, seed))
	assert_eq(_guard.loadout().character, ContentCatalog.CHARACTERS[DailySeed.to_index(seed, 2, ContentCatalog.CHARACTERS.size())].id)
	assert_eq(_guard.loadout().arena, ContentCatalog.ARENAS[DailySeed.to_index(seed, 1, ContentCatalog.ARENAS.size())].id)
	_session.invalidate(); assert_true(_guard.check_access())
	assert_signal_not_emitted(_guard, "authority_lost")


func test_campaign_arena_is_assigned_but_selected_character_still_requires_access() -> void:
	_economy.data.unlock("character", &"drag"); _session.valid = false
	_session.equipment.arena = &"ember"
	assert_true(_guard.enter(SeedManager.Mode.CAMPAIGN, 0, 0))
	assert_eq(_guard.loadout().arena, ContentCatalog.level_at(0).arena.id)
	_session.invalidate(); assert_true(_guard.check_access())
	var other: PaidRunGuard = PaidRunGuard.new(); other.configure(_session, _economy); add_child_autofree(other)
	_economy.data.unlocked = {}; assert_false(other.enter(SeedManager.Mode.CAMPAIGN, 0, 0))


func test_invalid_campaign_level_cannot_be_used_as_an_arbitrary_ownership_exemption() -> void:
	assert_false(_guard.enter(SeedManager.Mode.CAMPAIGN, 0, -1))
	assert_false(_guard.check_access()); assert_signal_emit_count(_guard, "authority_lost", 1)


func test_automatic_rotation_stays_available_without_unlocking_a_user_selected_base() -> void:
	_session.equipment = {"character": &"pulse", "arena": &"void"}; _session.valid = false
	assert_true(_guard.enter(SeedManager.Mode.LEVEL_ENDLESS, 0))
	var generated: Dictionary = StagePlan.compute(false, 0, 0, 1, 3, 0.0, 1.0, 0, 0, 0.0)
	assert_eq(generated.arena_index, 1); assert_false(_economy.is_unlocked("arena", &"ember"))
	_session.invalidate(); assert_true(_guard.check_access())
	var other: PaidRunGuard = PaidRunGuard.new(); other.configure(_session, _economy); add_child_autofree(other)
	_session.equipment.arena = &"ember"; assert_false(other.enter(SeedManager.Mode.LEVEL_ENDLESS, 0))
