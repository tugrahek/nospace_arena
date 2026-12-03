extends "res://test/helpers/supply_acquisition_fixture.gd"

## Existing Store-specific Supply regressions; assertions preserved during the size-limit split.
const BoostIcon = preload("res://scripts/ui/boost_icon.gd")


func after_each() -> void:
	TranslationServer.set_locale("en")
	super.after_each()


func test_store_supply_category_is_reachable_without_changing_other_offers() -> void:
	var store: Control = preload("res://scenes/ui/Store.tscn").instantiate()
	var badge: SupplyStoreBadge = store.get_node("SafeArea/Bounds/Frame/CategoryStrip/Tabs/Supply/SupplyBadge")
	badge.acquisition = _acquisition
	badge.ads = _ads
	add_child_autofree(store)
	assert_eq(store.active_category(), store.Category.CHARACTERS)
	assert_true(badge.visible)
	_economy._data.supply_acquisition_days[str(_day[0])] = {"coin_count": 0, "rewarded_count": 1}
	badge.refresh()
	assert_false(badge.visible)
	_day[0] += 1
	badge.refresh()
	assert_true(badge.visible)
	assert_true(_ads.is_rewarded_available())
	assert_true(_ads.show_rewarded("badge-test") > 0)
	assert_false(badge.visible, "badge hides as soon as the ready ad is shown")
	_fake.close(_fake.show_tokens.back())
	assert_false(badge.visible, "badge stays hidden while no fresh ad is ready")
	_load()
	assert_true(badge.visible, "badge returns when an ad becomes ready again")
	store.get_node("SafeArea/Bounds/Frame/CategoryStrip/Tabs/Supply").pressed.emit()
	await wait_process_frames(2)
	assert_eq(store.active_category(), store.Category.SUPPLY)
	assert_same(badge.get_parent(), store.get_node("SafeArea/Bounds/Frame/CategoryStrip/Tabs/Supply"))
	assert_true(store.get_node("SafeArea/Bounds/Frame/CategoryStrip/Tabs/Supply").get_global_rect().encloses(badge.get_global_rect()))
	var tab: Button = store.get_node("SafeArea/Bounds/Frame/CategoryStrip/Tabs/Supply")
	assert_gt(badge.position.x, tab.size.x * 0.75, "badge is anchored at the tab's top-right")
	assert_lt(badge.position.y, tab.size.y * 0.3, "badge stays in the tab's upper edge")
	var offering: SupplyPopup = store.get_node("SafeArea/Bounds/Frame/Scroll/List/SupplyPopup")
	assert_true(offering.visible)
	assert_true(offering.embedded)
	assert_false(offering.has_node("Dim"))
	assert_false(offering.has_node("SafeArea/Bounds/Frame/Surface/Inventory"))
	assert_false(offering.has_node("SafeArea/Bounds/Frame/Surface/Hint"))
	store.set_category(store.Category.BOOSTS)
	await wait_process_frames(2)
	assert_eq(store.offer_count(), ContentCatalog.BOOSTS.size())
	assert_eq(store.MENU_SCENE, "res://scenes/main/MainMenu.tscn")


func test_coin_bonus_icons_are_distinct_in_store_selector_and_showcase() -> void:
	var tile := StoreOfferTile.new()
	tile.configure_selector(StoreOfferTile.Kind.BOOST, &"coin_bonus", 0, "Coin Bonus", true,
		BoostData.Effect.COIN_BONUS)
	var tile_icon: Control = tile.get_node("Content/Visual").get_child(0)
	assert_eq(tile_icon.get("effect"), BoostIcon.COIN_BONUS_ICON)
	tile.free()
	var showcase := StoreShowcase.new()
	var bonus: BoostData = ContentCatalog.boost_by_id(&"coin_bonus")
	showcase.configure_boost(bonus.id, bonus, 1, true)
	var showcase_icon: Control = showcase._preview
	assert_not_null(showcase_icon, "configured showcase owns the actual boost preview")
	assert_eq(showcase_icon.get("effect"), BoostIcon.COIN_BONUS_ICON)
	showcase.free()
