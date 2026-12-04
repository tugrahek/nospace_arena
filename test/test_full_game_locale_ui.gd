extends GutTest

## Actual UI entry/return surfaces complement the existing per-mode and Store suites.
const SIZES: Array[Vector2i] = [Vector2i(720, 1280), Vector2i(720, 1600), Vector2i(960, 1280)]
const SAFE = preload("res://test/test_main_menu_responsive.gd")
const SCREENS: Array[Array] = [["ModeSelect", "MODE_SELECT_TITLE"], ["LevelSelect", "LEVELSELECT_TITLE"],
	["Missions", "MISSIONS_TITLE"], ["Leaderboard", "LEADERBOARD_TITLE"], ["Credits", "LEGAL_TITLE"]]
var _original: SaveData
var _save_path: String
var _mode: Array
var _language: String


func before_each() -> void:
	_original = Economy._data; _save_path = Economy._save_path
	_language = AudioManager.settings().language
	var data := SaveData.new_default(); data.tutorial_seen = true
	data.last_claim_epoch_day = SeedManager.today_epoch(); data.streak_day = 10
	Economy._data = data; Economy._save_path = "user://step34e4-ui-fixture.json"
	_mode = [SeedManager.mode, SeedManager.is_daily, SeedManager.daily_seed, SeedManager.campaign_level]
	SeedManager.enter_free()


func after_each() -> void:
	Economy._data = _original; Economy._save_path = _save_path
	SeedManager.mode = _mode[0]; SeedManager.is_daily = _mode[1]
	SeedManager.daily_seed = _mode[2]; SeedManager.campaign_level = _mode[3]
	AudioManager.set_language(_language); TranslationServer.set_locale("en")


func _safe_areas(node: Node, dimensions: Vector2i) -> void:
	if node is SafeAreaMargin:
		var padding: Vector4i = node.content_padding
		node.set_script(SAFE.SimulatedSafeArea); node.content_padding = padding
		node.set("platform_rect", Rect2(Vector2(24, 96), Vector2(dimensions) - Vector2(48, 144)))
	for child: Node in node.get_children(): _safe_areas(child, dimensions)


func _mount(path: String, dimensions: Vector2i) -> Node:
	var viewport := SubViewport.new(); viewport.size = dimensions; add_child(viewport)
	var screen: Node = load(path).instantiate(); _safe_areas(screen, dimensions)
	viewport.add_child(screen); await wait_process_frames(6)
	return screen


func _assert_actions(screen: Node) -> void:
	var viewport: Viewport = screen.get_viewport()
	for button: Button in screen.find_children("*", "Button", true, false):
		if not button.is_visible_in_tree(): continue
		var ancestor: Node = button.get_parent()
		while ancestor != null and ancestor != screen:
			if ancestor is ScrollContainer:
				ancestor.ensure_control_visible(button); await wait_process_frames(1)
				assert_true(ancestor.get_global_rect().grow(1).encloses(button.get_global_rect()), "scroll action accessible: " + button.name)
				break
			ancestor = ancestor.get_parent()
		assert_true(viewport.get_visible_rect().grow(1).encloses(button.get_global_rect()), "action on screen: " + button.name)
		assert_gte(button.size.x + 1, button.get_combined_minimum_size().x)
		assert_gte(button.size.y + 1, button.get_combined_minimum_size().y)


func test_navigation_and_tutorial_reenter_all_18_locales_at_three_sizes() -> void:
	for dimensions: Vector2i in SIZES:
		for locale: String in LocaleUtil.SUPPORTED:
			TranslationServer.set_locale(locale)
			for entry: Array in SCREENS:
				var screen: Control = await _mount("res://scenes/ui/%s.tscn" % entry[0], dimensions)
				assert_eq(screen.get("_title").text, tr(entry[1]))
				assert_eq(screen.is_layout_rtl(), locale == "ar")
				await _assert_actions(screen)
				screen.get_viewport().free()
			var tutorial: Control = await _mount("res://scenes/ui/HowToPlay.tscn", dimensions)
			for page: int in tutorial.PAGE_COUNT:
				tutorial.call("_show", page); await wait_process_frames(3)
				assert_eq(tutorial.get("_title").text, tr(tutorial.PAGE_TITLE_KEYS[page]))
				await _assert_actions(tutorial)
			tutorial.get_viewport().free()


func test_hud_pause_results_and_live_settings_return_in_all_locales() -> void:
	for dimensions: Vector2i in SIZES:
		for locale: String in LocaleUtil.SUPPORTED:
			TranslationServer.set_locale(locale)
			var hud: HUD = await _mount("res://scenes/ui/HUD.tscn", dimensions)
			hud.setup(3); hud.set_target(75); hud.update_percent(62); hud.set_daily(true, 20261203)
			hud.set_best(98765); hud.call("_on_score_changed", 12345, 2)
			await wait_process_frames(3)
			var pause: CanvasLayer = load("res://scenes/ui/PauseOverlay.tscn").instantiate()
			_safe_areas(pause, dimensions); hud.get_viewport().add_child(pause)
			pause.get("_overlay").visible = true; await wait_process_frames(3)
			assert_eq(pause.get("_title").text, tr("PAUSE_TITLE"))
			await _assert_actions(pause)
			pause.call("_on_settings")
			var settings: Control = pause.get("_settings_panel")
			settings.call("_on_language", "en"); settings.call("_on_language", locale)
			settings.call("close"); await wait_process_frames(3)
			assert_eq(pause.get("_resume_button").text, tr("PAUSE_RESUME"))
			pause.free()
			for won: bool in [false, true]:
				if won: hud.call("_on_run_won", 2345)
				else: hud.call("_on_game_over", 1234)
				await wait_seconds(0.3)
				assert_eq(hud.get("_result_title").text, tr("RESULT_WIN" if won else "RESULT_LOSE"))
				await _assert_actions(hud)
			hud.get_viewport().free()


func test_main_menu_and_manual_reward_presentation_never_claims_on_locale_entry() -> void:
	for dimensions: Vector2i in SIZES:
		for locale: String in LocaleUtil.SUPPORTED:
			TranslationServer.set_locale(locale)
			var menu: Control = await _mount("res://scenes/main/MainMenu.tscn", dimensions)
			assert_eq(menu.get("_store_label").text, tr("MENU_STORE"))
			var before: int = Economy.balance()
			var popup: DailyRewardPopup = menu.get("_reward_popup")
			assert_true(popup.present({"claimable": true, "new_streak": 4}, true))
			await wait_process_frames(6)
			assert_eq(popup.get_node("SafeArea/Bounds/Box/RewardTitle").text, tr("DAILY_REWARD_TITLE"))
			await _assert_actions(popup)
			assert_eq(Economy.balance(), before, "presentation never grants currency")
			popup.close()
			menu.get_viewport().free()
