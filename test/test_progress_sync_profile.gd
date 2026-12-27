extends GutTest

const Service = preload("res://scripts/autoload/Economy.gd")
const Fixture = preload("res://test/helpers/progress_sync_fixture.gd")

class CheckedEconomy extends Service:
	var fail: bool = false
	func _persist_iap_data(data: SaveData) -> bool:
		return false if fail else super._persist_iap_data(data)

var _economy: CheckedEconomy
var _before: Dictionary


func before_each() -> void:
	Fixture.clean()
	var data: SaveData = SaveData.new_default()
	data.currency = 321; data.unlock("character", &"drag")
	data.boost_charges = {"coin_bonus": 2}; data.armed_boosts = ["coin_bonus"]
	data.last_claim_epoch_day = 20000; data.streak_day = 4; data.rewarded_mission_bonus_epoch_day = 20000
	data.iap_entitlements = ["synthetic-permanent"]
	data.iap_transactions = {"synthetic-receipt": {"product_id": "synthetic-permanent", "kind": "non_consumable", "status": "delivered"}}
	data.supply_boxes = {"synthetic-box": {"retained": true}}
	data.supply_acquisition_days = {"20000": {"retained": 1}}
	data.campaign_stars = {"c01": 1}
	assert_true(SaveStore.save_to(Fixture.PROFILE, data))
	_before = SaveStore.load_from(Fixture.PROFILE).to_dict()
	_economy = CheckedEconomy.new(); _economy._save_path = Fixture.PROFILE
	add_child_autofree(_economy); watch_signals(_economy)


func after_all() -> void:
	Fixture.clean()


func test_import_and_replay_change_only_campaign_and_never_complete_rewards() -> void:
	assert_true(_economy.apply_campaign_sync({"c01": 3, "c02": 2}))
	assert_true(_economy.apply_campaign_sync({"c01": 3, "c02": 2}))
	assert_true(_economy.apply_campaign_sync({"c01": 1}))
	var persisted: Dictionary = SaveStore.load_from(Fixture.PROFILE).to_dict()
	assert_eq(persisted.campaign_stars, {"c01": 3, "c02": 2})
	persisted.erase("campaign_stars"); _before.erase("campaign_stars")
	assert_eq(persisted, _before, "every financial, ownership, claim and consumable field stays identical")
	assert_signal_emit_count(_economy, "campaign_changed", 1)
	for event: String in ["currency_changed", "unlocks_changed", "boosts_changed", "login_reward_claimed",
		"iap_entitlement_granted", "iap_transaction_delivered"]:
		assert_signal_not_emitted(_economy, event)
	assert_true(_economy.is_level_unlocked(2), "only the existing campaign progression rule applies")


func test_failed_checked_import_keeps_profile_and_financial_state() -> void:
	_economy.fail = true
	assert_false(_economy.apply_campaign_sync({"c01": 3}))
	assert_eq(_economy.campaign_progress(), {"c01": 1})
	assert_eq(SaveStore.load_from(Fixture.PROFILE).to_dict(), _before)
	assert_signal_not_emitted(_economy, "campaign_changed")


func test_unknown_or_financial_import_is_rejected_without_changing_save() -> void:
	assert_false(_economy.apply_campaign_sync({"currency": 2000}))
	assert_false(_economy.apply_campaign_sync({"c01": 3, "iap_entitlements": []}))
	assert_eq(SaveStore.load_from(Fixture.PROFILE).to_dict(), _before)


func test_current_balance_change_before_import_is_preserved() -> void:
	_economy.earn(7)
	assert_true(_economy.apply_campaign_sync({"c01": 3}))
	assert_eq(_economy.balance(), 328)
	assert_eq(SaveStore.load_from(Fixture.PROFILE).currency, 328)
