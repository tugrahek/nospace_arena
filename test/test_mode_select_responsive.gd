extends GutTest

## Isolated ModeSelect layout/state fixtures; production inventory and navigation remain untouched.
const SCENE: PackedScene = preload("res://scenes/ui/ModeSelect.tscn")
const CENTER: String = "SafeArea/Bounds/Center"
const SIZES: Array[Vector2i] = [Vector2i(720, 1280), Vector2i(720, 1440), Vector2i(720, 1560),
	Vector2i(720, 1600), Vector2i(720, 1680), Vector2i(960, 1280)]
const ROWS: Array[String] = ["DailyRow", "FreeRow", "LevelRow", "CampaignRow"]
var _original: Variant
var _window_state: Dictionary = {}
var _root_screen: Control


class SimulatedSafeArea:
	extends SafeAreaMargin
	var platform_rect: Rect2


	func _get_display_safe_area() -> Rect2:
		return platform_rect


	func _get_local_to_display() -> Transform2D:
		return Transform2D.IDENTITY


class RecordingModeSelect:
	extends "res://scripts/ui/mode_select.gd"
	var launches: Array[int] = []
	var campaign_requests: int = 0


	func _start(mode: int) -> void:
		launches.append(mode)


	func _open_campaign() -> void:
		campaign_requests += 1


func before_each() -> void:
	_original = Economy._data
	_set_fixture(0)


func after_each() -> void:
	if is_instance_valid(_root_screen):
		_root_screen.free()
	if not _window_state.is_empty():
		var window: Window = get_tree().root
		window.content_scale_size = _window_state.size_base
		window.content_scale_mode = _window_state.mode
		window.content_scale_aspect = _window_state.aspect
		window.size = _window_state.size
		_window_state.clear()
	Economy._data = _original
	TranslationServer.set_locale("en")


func _set_fixture(state: int) -> void:
	var fixture := SaveData.new_default()
	fixture.tutorial_seen = true
	fixture.last_claim_epoch_day = SeedManager.today_epoch()
	if state != 1:
		fixture.add_boost(&"extra_life", 2)
		fixture.add_boost(&"slow_start", 3)
	if state == 2:
		fixture.add_boost(&"coin_bonus", 5)
		fixture.set_boost_armed(&"coin_bonus", true)
	elif state == 0:
		fixture.set_boost_armed(&"extra_life", true)
	Economy._data = fixture


func _mount(dimensions: Vector2i, insets: Vector4i, record: bool = false) -> Control:
	var viewport := SubViewport.new()
	viewport.size = dimensions
	add_child_autofree(viewport)
	var screen: Control = SCENE.instantiate()
	if record:
		screen.set_script(RecordingModeSelect)
	var original: SafeAreaMargin = screen.get_node("SafeArea")
	var safe := SimulatedSafeArea.new()
	safe.name = "ReplacementSafeArea"
	screen.add_child(safe)
	safe.content_padding = original.content_padding
	safe.platform_rect = Rect2(Vector2(insets.x, insets.y),
		Vector2(dimensions) - Vector2(insets.x + insets.z, insets.y + insets.w))
	var bounds: Control = original.get_node("Bounds")
	bounds.owner = null
	original.remove_child(bounds)
	safe.add_child(bounds)
	screen.remove_child(original)
	original.free()
	safe.name = "SafeArea"
	screen.move_child(safe, 1)
	safe.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	viewport.add_child(screen)
	await wait_process_frames(5)
	return screen


func _safe_rect(screen: Control) -> Rect2:
	var safe: SafeAreaMargin = screen.get_node("SafeArea")
	var margin: Vector4i = safe.safe_insets() + safe.content_padding
	return Rect2(Vector2(margin.x, margin.y),
		screen.size - Vector2(margin.x + margin.z, margin.y + margin.w))


func _inside(control: Control, rect: Rect2, context: String) -> void:
	var actual: Rect2 = control.get_global_rect()
	assert_true(actual.position.x >= rect.position.x - 0.1 and actual.position.y >= rect.position.y - 0.1
		and actual.end.x <= rect.end.x + 0.1 and actual.end.y <= rect.end.y + 0.1,
		"%s: %s within %s" % [context, actual, rect])


func test_all_aspects_locales_insets_and_inventory_states_fit() -> void:
	for dimensions: Vector2i in SIZES:
		for locale: String in LocaleUtil.SUPPORTED:
			TranslationServer.set_locale(locale)
			for insets: Vector4i in [Vector4i.ZERO, Vector4i(24, 96, 24, 48)]:
				for state: int in [0, 1, 2]:
					_set_fixture(state)
					var before: Dictionary = Economy._data.to_dict().duplicate(true)
					var screen: Control = await _mount(dimensions, insets)
					var context: String = "%s %s %s state %d" % [dimensions, locale, insets, state]
					for path: String in ["Title", "ModeGrid", "BoostStrip", "BackButton"]:
						_inside(screen.get_node(CENTER + "/" + path), _safe_rect(screen), context + path)
					_check_tiles(screen, context)
					_check_chips(screen, context)
					assert_eq(Economy._data.to_dict(), before, "layout does not mutate inventory/save")
					screen.get_parent().free()


func _check_tiles(screen: Control, context: String) -> void:
	var grid: Control = screen.get_node(CENTER + "/ModeGrid")
	for row: String in ROWS:
		var button: Button = grid.get_node(row + "/Button")
		_inside(button, grid.get_global_rect(), context + row)
		for child: String in ["Art", "ModeLabel", "Desc"]:
			var item: Control = button.get_node("Content/" + child)
			_inside(item, button.get_global_rect(), context + row + child)
			if item is Label:
				assert_lte(item.get_minimum_size().x, item.size.x + 0.1, context + " label width")
				assert_lte(item.get_minimum_size().y, item.size.y + 0.1, context + " label height")
		var art: Control = button.get_node("Content/Art")
		assert_almost_eq(art.size.x / art.size.y, 1.75, 0.001, "art aspect is preserved")
		assert_gte(art.size.x, 160.0, "artwork minimum remains protected")
		assert_gte(button.size.y, 108.0)


func _check_chips(screen: Control, context: String) -> void:
	var rail: HBoxContainer = screen.get_node(CENTER + "/BoostStrip/Boosts")
	assert_eq(rail.get_child_count(), 3)
	for chip: BoostLoadoutChip in rail.get_children():
		_inside(chip, _safe_rect(screen), context + " chip")
		for child: String in ["Icon", "Name", "Count"]:
			var item: Control = chip.find_child(child, true, false)
			_inside(item, chip.get_global_rect(), context + " chip " + child)
			if item is Label:
				assert_lte(item.get_minimum_size().y, item.size.y + 0.1, context + " boost label height")
		_inside(chip._marker, chip.get_global_rect(), context + " selection marker")
		assert_eq(chip.disabled, Economy.boost_count(chip.boost_id) == 0)
		assert_eq(chip.button_pressed, Economy.is_boost_armed(chip.boost_id))
		assert_eq(chip._marker.visible, chip.button_pressed)
		assert_gte(chip.size.x * 320.0 / 720.0, 48.0)
		assert_gte(chip.size.y * 320.0 / 720.0, 48.0)


func test_compact_group_and_boosts_fit_portrait_and_narrow_safe_areas() -> void:
	for dimensions: Vector2i in [Vector2i(720, 1280), Vector2i(720, 1600), Vector2i(640, 1280)]:
		for locale: String in LocaleUtil.SUPPORTED:
			TranslationServer.set_locale(locale)
			_set_fixture(2)
			var screen: Control = await _mount(dimensions, Vector4i(24, 96, 24, 48))
			for path: String in ["Title", "ModeGrid", "BoostStrip", "BackButton"]:
				_inside(screen.get_node(CENTER + "/" + path), _safe_rect(screen), "compact " + path)
			_check_tiles(screen, "compact tiles")
			_check_chips(screen, "compact chips")
			var grid: Control = screen.get_node(CENTER + "/ModeGrid")
			var required: float = 0.0
			for row: String in ROWS:
				var content: VBoxContainer = grid.get_node(row + "/Button/Content")
				required = maxf(required, content.get_combined_minimum_size().y + 32.0)
			assert_lte(grid.size.y, maxf(520.0, ceilf(required * 2.0)), "expansion is bounded by measured text minima")
			assert_gte(grid.size.y, required * 2.0, "expanded rows retain their readable content")
			var bounds: Control = screen.get_node("SafeArea/Bounds")
			var room: float = clampf((bounds.size.y - 1200.0) / 400.0, 0.0, 1.0)
			var target: float = roundf(lerpf(480.0, 520.0, room))
			assert_almost_eq(grid.size.y, maxf(target, ceilf(required * 2.0)), 0.1, "no unnecessary grid expansion")
			var rail: HBoxContainer = screen.get_node(CENTER + "/BoostStrip/Boosts")
			for chip: BoostLoadoutChip in rail.get_children():
				assert_almost_eq(chip.size.y, 108.0, 0.1, "compact chip keeps a full touch target")
				assert_eq(chip.find_child("Count", true, false).text, "×%d" % Economy.boost_count(chip.boost_id))
				if chip._marker.visible:
					var icon: Control = chip.find_child("Icon", true, false)
					assert_false(chip._marker.get_global_rect().intersects(icon.get_global_rect()), "selection marker does not cover icon")
			screen.get_parent().free()


func test_mode_buttons_dispatch_immediately_once_without_extra_confirm() -> void:
	var screen: RecordingModeSelect = await _mount(Vector2i(720, 1280), Vector4i.ZERO, true)
	var grid: Control = screen.get_node(CENTER + "/ModeGrid")
	for row: String in ["DailyRow", "FreeRow", "LevelRow"]:
		grid.get_node(row + "/Button").pressed.emit()
	assert_eq(screen.launches, [SeedManager.Mode.DAILY, SeedManager.Mode.FREE, SeedManager.Mode.LEVEL_ENDLESS])
	grid.get_node("CampaignRow/Button").pressed.emit()
	assert_eq(screen.campaign_requests, 1)
	assert_true(screen.get_node(CENTER + "/BackButton").pressed.get_connections().size() > 0)
	assert_eq(screen.MENU_SCENE, "res://scenes/main/MainMenu.tscn")
	assert_eq(screen.LEVEL_SELECT_SCENE, "res://scenes/ui/LevelSelect.tscn")


func test_daily_resolution_ignores_prepared_boosts_without_consumption() -> void:
	_set_fixture(2)
	Economy._data.set_boost_armed(&"extra_life", true)
	Economy._data.set_boost_armed(&"slow_start", true)
	var snapshot: Dictionary = Economy._data.to_dict().duplicate(true)
	var armed: Dictionary = {}
	for id: StringName in Economy._data.armed_boosts:
		armed[id] = true
	assert_eq(armed.size(), 3, "all boost types are prepared")
	var result: Dictionary = BoostEffects.resolve(SeedManager.Mode.DAILY, ContentCatalog.BOOSTS,
		armed, Economy._data.boost_charges)
	assert_true(result["consume"].is_empty())
	assert_eq(result["coin_multiplier"], 1.0)
	assert_eq(result["extra_lives"], 0)
	assert_eq(result["slow_scale"], 1.0)
	assert_eq(Economy._data.to_dict(), snapshot)


func test_resize_reflows_bounded_width_and_back_touch_target() -> void:
	var screen: Control = await _mount(Vector2i(720, 1280), Vector4i.ZERO)
	var viewport: SubViewport = screen.get_parent()
	var safe: SimulatedSafeArea = screen.get_node("SafeArea")
	viewport.size = Vector2i(960, 1280)
	safe.platform_rect = Rect2(24, 96, 912, 1136)
	await wait_process_frames(5)
	var center: Control = screen.get_node(CENTER)
	assert_lte(center.size.x, 800.0)
	assert_almost_eq(center.get_global_rect().get_center().x, 480.0, 0.1)
	_inside(center, _safe_rect(screen), "resized center")
	var back: Button = screen.get_node(CENTER + "/BackButton")
	assert_gte(back.size.y * 320.0 / 720.0, 48.0)


func test_boost_overflow_reflows_live_and_restores_the_fitting_composition() -> void:
	_set_fixture(2)
	var screen: Control = await _mount(Vector2i(640,1280), Vector4i(24,96,24,48))
	var viewport: SubViewport = screen.get_parent()
	var safe: SimulatedSafeArea = screen.get_node("SafeArea")
	for locale: String in LocaleUtil.SUPPORTED:
		TranslationServer.set_locale(locale)
		for dimensions: Vector2i in [Vector2i(640,1280), Vector2i(960,1280)]:
			viewport.size = dimensions
			safe.platform_rect = Rect2(Vector2(24,96), Vector2(dimensions) - Vector2(48,144))
			await wait_process_frames(8)
			_check_chips(screen, "live boost reflow " + locale)
			for chip: BoostLoadoutChip in screen.get_node(CENTER + "/BoostStrip/Boosts").get_children():
				var data: BoostData = ContentCatalog.boost_by_id(chip.boost_id)
				assert_eq(chip.find_child("Name", true, false).text, tr(data.display_name_key))
				assert_almost_eq(chip.size.y, 108.0, 0.1)
				assert_eq(chip._marker.get_child(0).get_theme_font_size("font_size"), 16)
				if dimensions.x == 960:
					assert_false(chip._stacked, "fitting names retain the original composition")


func _physical_profile(dimensions: Vector2i, dpi: int) -> void:
	var window: Window = get_tree().root
	window.size = dimensions
	await wait_process_frames(5)
	var safe: SimulatedSafeArea = _root_screen.get_node("SafeArea")
	safe.platform_rect = Rect2(Vector2(24,96), window.get_visible_rect().size - Vector2(48,144))
	safe.refresh_safe_area()
	_root_screen.get_node(CENTER)._fit_touch_targets(dpi)
	await wait_process_frames(12)


func _physical_targets(screen: Control) -> Array[Button]:
	var targets: Array[Button] = [screen.get_node(CENTER + "/BackButton")]
	for chip: Button in screen.get_node(CENTER + "/BoostStrip/Boosts").get_children():
		targets.append(chip)
	for row: String in ROWS:
		targets.append(screen.get_node(CENTER + "/ModeGrid/" + row + "/Button"))
	return targets


func _check_physical_targets(dpi: int, context: String) -> void:
	var targets: Array[Button] = _physical_targets(_root_screen)
	assert_eq(targets.size(), 8, "all modes, boosts and Back are audited")
	for target: Button in targets:
		var guard: TouchTargetSizing = target.get_node("TouchTargetSizing")
		var dp: Vector2 = TouchTargetSizing.size_in_dp(target.size, guard.pixels_per_unit(), dpi)
		assert_gte(dp.x, 48.0 - 0.01, context + " physical width " + target.name)
		assert_gte(dp.y, 48.0 - 0.01, context + " physical height " + target.name)
		_inside(target, _safe_rect(_root_screen), context + " accessible target")
		for other: Button in targets:
			if target != other:
				assert_false(target.get_global_rect().intersects(other.get_global_rect()), context + " disjoint input")
	for path: String in ["Title", "ModeGrid", "BoostStrip", "BackButton"]:
		_inside(_root_screen.get_node(CENTER + "/" + path), _safe_rect(_root_screen), context + path)
	_check_tiles(_root_screen, context)
	_check_chips(_root_screen, context)


func _mount_physical() -> void:
	var window: Window = get_tree().root
	_window_state = {"size":window.size, "size_base":window.content_scale_size,
		"mode":window.content_scale_mode, "aspect":window.content_scale_aspect}
	window.content_scale_size = Vector2i(720,1280)
	window.content_scale_mode = Window.CONTENT_SCALE_MODE_CANVAS_ITEMS
	window.content_scale_aspect = Window.CONTENT_SCALE_ASPECT_EXPAND
	window.size = Vector2i(720,1280)
	await wait_process_frames(5)
	await _replace_physical_screen()


func _replace_physical_screen() -> void:
	if is_instance_valid(_root_screen):
		_root_screen.free()
	_root_screen = SCENE.instantiate()
	var window: Window = get_tree().root
	var safe: SafeAreaMargin = _root_screen.get_node("SafeArea")
	var padding: Vector4i = safe.content_padding
	safe.set_script(SimulatedSafeArea)
	safe.content_padding = padding
	safe.platform_rect = Rect2(Vector2(24,96), window.get_visible_rect().size - Vector2(48,144))
	add_child(_root_screen)
	await wait_process_frames(5)


func test_native_targets_adapt_to_density_and_stretch_across_all_locales() -> void:
	_set_fixture(2)
	await _mount_physical()
	var profiles: Array[Vector3i] = [Vector3i(720,1280,360), Vector3i(720,960,360),
		Vector3i(640,1280,320), Vector3i(1080,2400,480), Vector3i(1440,2560,640),
		Vector3i(1080,2400,420), Vector3i(720,1600,360), Vector3i(960,1280,160)]
	for locale: String in LocaleUtil.SUPPORTED:
		TranslationServer.set_locale(locale)
		await _replace_physical_screen()
		for profile: Vector3i in profiles:
			await _physical_profile(Vector2i(profile.x,profile.y), profile.z)
			_check_physical_targets(profile.z, "%s %s" % [locale,profile])
			assert_eq(_root_screen.is_layout_rtl(), locale == "ar", "effective direction follows the locale")
			assert_eq(_root_screen.get_node(CENTER + "/Title").text, tr("MODE_SELECT_TITLE"))
			for chip: BoostLoadoutChip in _root_screen.get_node(CENTER + "/BoostStrip/Boosts").get_children():
				assert_eq(chip.find_child("Name",true,false).text, tr(ContentCatalog.boost_by_id(chip.boost_id).display_name_key))
			for target: Button in _physical_targets(_root_screen):
				if target.get_parent().name == "Boosts" or target.name == "BackButton":
					var required: float = maxf(108.0, TouchTargetSizing.minimum_ui_size(target,profile.z).y)
					assert_almost_eq(target.size.y, required, 0.1, "only necessary target expansion")
		await _physical_profile(Vector2i(720,1280),360)
		for target: Button in _physical_targets(_root_screen):
			if target.get_parent().name == "Boosts" or target.name == "BackButton":
				assert_almost_eq(target.size.y,108.0,0.1,"return restores the normal authored height")


func test_rebuilt_boost_targets_keep_native_minima_and_inventory_behavior() -> void:
	_set_fixture(2)
	await _mount_physical()
	await _physical_profile(Vector2i(720,960),360)
	var snapshot: Dictionary = Economy._data.to_dict().duplicate(true)
	_root_screen._build_boost_strip()
	await wait_process_frames(12)
	_check_physical_targets(360,"rebuilt boosts")
	assert_eq(Economy._data.to_dict(),snapshot,"target guards do not mutate inventory")
	await _physical_profile(Vector2i(720,960),160)
	_check_physical_targets(160,"live density change")
	for target: Button in _physical_targets(_root_screen):
		if target.get_parent().name == "Boosts" or target.name == "BackButton":
			assert_almost_eq(target.size.y,108.0,0.1,"lower density restores authored targets")
