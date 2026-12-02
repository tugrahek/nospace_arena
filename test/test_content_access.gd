extends GutTest

const H = preload("res://test/helpers/paid_store_session_fixture.gd")
var _economy: H.EconomyPort
var _paid: H.SessionPort


func before_each() -> void:
	_economy = H.EconomyPort.new(); _paid = H.SessionPort.new()
	add_child_autofree(_economy); add_child_autofree(_paid)


func test_free_and_independent_earned_ownership_survive_revocation_and_offline() -> void:
	_economy.data.unlock("arena", &"frost")
	for available: bool in [true, false]:
		_paid.valid = available
		assert_true(ContentAccess.selectable(_economy, _paid, "character", &"pulse"))
		assert_true(ContentAccess.selectable(_economy, _paid, "arena", &"void"))
		assert_true(ContentAccess.selectable(_economy, _paid, "arena", &"frost"))
		assert_eq(ContentAccess.selectable(_economy, _paid, "character", &"drag"), available)
		assert_false(ContentAccess.selectable(_economy, _paid, "character", &"ember"))
		assert_false(ContentAccess.selectable(_economy, _paid, "invalid", &"drag"))
	assert_false(_economy.is_unlocked("character", &"drag"))


func test_invalid_or_paid_only_saved_selection_is_not_adopted_as_paid_equipment() -> void:
	_economy.data.selected_character_id = "drag"; _economy.data.selected_arena_id = "unknown"
	var before: Dictionary = _economy.data.to_dict()
	assert_eq(ContentAccess.resolve(_economy, _paid, {}), {"character": &"pulse", "arena": &"void"})
	assert_eq(ContentAccess.resolve(_economy, _paid, {"character": &"drag"}).character, &"drag")
	_paid.valid = false
	assert_eq(ContentAccess.resolve(_economy, _paid, {"character": &"drag"}).character, &"pulse")
	assert_eq(_economy.data.to_dict(), before)


func test_valid_earned_preference_restores_without_an_account_or_paid_projection() -> void:
	_economy.data.unlock("character", &"halt"); _economy.data.selected_character_id = "halt"
	assert_eq(ContentAccess.resolve(_economy, null, {}).character, &"halt")
	assert_false(ContentAccess.selectable(_economy, null, "character", &"drag"))
	assert_false(ContentAccess.independent(_economy, "character", &"frost"))
