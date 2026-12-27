extends GutTest

## Match the actual canvas_items stretch, rather than treating output pixels as UI units.
const SETTINGS: PackedScene = preload("res://scenes/ui/Settings.tscn")
const TOUCH = preload("res://test/test_touch_target_sizing.gd")
var _window_state: Dictionary
var _saved_language: String

func before_each() -> void:
	_saved_language = AudioManager.settings().language
	var window: Window = get_tree().root
	_window_state = {"size": window.size, "content_scale_size": window.content_scale_size,
		"content_scale_mode": window.content_scale_mode, "content_scale_aspect": window.content_scale_aspect}

func after_each() -> void:
	for key: String in _window_state: get_tree().root.set(key, _window_state[key])
	AdsService.privacy_options_changed.emit(false, false)
	AudioManager.set_language(_saved_language)
	TranslationServer.set_locale("en")

func test_adaptive_single_page_keeps_all_locales_accessible_with_safe_areas() -> void:
	for output in [Vector2i(360, 640), Vector2i(393, 852), Vector2i(720, 1280)]:
		var host := SubViewportContainer.new()
		host.size = Vector2(output)
		add_child_autofree(host)
		var viewport := SubViewport.new()
		viewport.size = output
		viewport.size_2d_override = Vector2i(720, ceili(720.0 * output.y / output.x))
		viewport.size_2d_override_stretch = true
		host.add_child(viewport)
		var panel: Control = SETTINGS.instantiate()
		viewport.add_child(panel)
		var inset: int = ceili(24.0 * 720.0 / output.x)
		panel.get_node("SafeArea").content_padding = Vector4i(24, 24 + inset, 24, 24 + inset)
		for button: Button in panel.find_children("*", "Button", true, false):
			# Simulate the Android guard's 48 dp floor at the explicit output scale.
			# Offscreen host transforms are unrelated to the desktop's physical DPI.
			button.custom_minimum_size = button.custom_minimum_size.max(Vector2.ONE * ceilf(48.0 * 720.0 / output.x))
		for slider: HSlider in [panel._master, panel._sfx, panel._music]:
			slider.custom_minimum_size = slider.custom_minimum_size.max(Vector2.ONE * ceilf(48.0 * 720.0 / output.x))
		AdsService.privacy_options_changed.emit(true, false)
		assert_eq(panel.find_children("*", "ScrollContainer", true, false).size(), 1, "one content scroll, no nesting")
		assert_false(panel.has_node("SafeArea/Bounds/ContentScroll/Center/Views"), "no subpages or navigation cards")
		for locale: String in LocaleUtil.SUPPORTED:
			panel.call("_on_language", locale)
			for frame in 4:
				await get_tree().process_frame
			await _assert_composition(panel, viewport)
		host.queue_free()
		await get_tree().process_frame

func _assert_composition(panel: Control, viewport: SubViewport) -> void:
	var center: Control = panel._center
	var bottom: Control = panel._bottom
	var scroll: ScrollContainer = panel._scroll
	var bounds: Rect2 = panel._bounds.get_global_rect().grow(0.1)
	assert_true(bounds.encloses(scroll.get_global_rect()), "content viewport safe")
	assert_true(bounds.encloses(bottom.get_global_rect()), "fixed footer safe")
	assert_false(scroll.get_global_rect().intersects(bottom.get_global_rect()))
	assert_almost_eq(bottom.global_position.y - scroll.get_global_rect().end.y, 24.0, 0.1)
	var available: float = panel._bounds.size.y - bottom.get_combined_minimum_size().y - panel.FOOTER_GAP
	var overflow: bool = center.get_combined_minimum_size().y > available
	assert_eq(scroll.vertical_scroll_mode, ScrollContainer.SCROLL_MODE_AUTO if overflow else ScrollContainer.SCROLL_MODE_DISABLED)
	if not overflow: assert_eq(scroll.scroll_vertical, 0, "fitting content is a single page")
	var previous_end: float = center.global_position.y
	var inactive_recovery: Array[Control] = [center.get_node("AccountRow/RecoveryChoice/Explanation"),
		center.get_node("AccountRow/RecoveryChoice/ConfirmButton"), center.get_node("AccountRow/CancelRecoveryButton")]
	var sync: Control = center.get_node("AccountRow/ProgressSync")
	inactive_recovery.append_array([sync.get_node("Preview"), sync.get_node("Actions/Sync"),
		sync.get_node("Actions/Disable"), sync.get_node("Actions/Confirm"), sync.get_node("Actions/Cancel")])
	for section: String in ["Title", "Rows", "ControlsRow", "LanguageRow"]:
		var node: Control = center.get_node(section)
		assert_true(center.get_global_rect().grow(0.1).encloses(node.get_global_rect()), "section stays in content")
		assert_gte(node.global_position.y + 0.1, previous_end, "original section order")
		previous_end = node.get_global_rect().end.y
	for control: Control in panel.find_children("*", "Control", true, false):
		if inactive_recovery.has(control):
			assert_false(control.is_visible_in_tree(), "Inactive recovery and sync controls stay hidden")
			continue
		if control is Button or control is HSlider or control is Label:
			await _assert_control(control, panel, viewport)
	assert_true(center.get_node("ControlsRow/Segment") is HBoxContainer)
	for row: String in ["MasterRow", "SfxRow", "MusicRow"]:
		var audio_row: Control = center.get_node("Rows/" + row)
		var header: Control = audio_row.get_node("Header")
		var slider: HSlider = audio_row.get_node("Slider")
		assert_gte(slider.size.y, 54.0)
		assert_true(audio_row.get_global_rect().grow(0.1).encloses(header.get_global_rect()))
		assert_lte(header.get_global_rect().end.y, slider.get_global_rect().position.y)


func _assert_control(control: Control, panel: Control, viewport: SubViewport) -> void:
	assert_true(control.is_visible_in_tree(), control.name + " remains visible")
	var footer: Rect2 = panel._bottom.get_global_rect()
	var inside_content: bool = panel._center.is_ancestor_of(control)
	if inside_content:
		panel._scroll.ensure_control_visible(control)
		await get_tree().process_frame
	var outer: Rect2 = panel._scroll.get_global_rect() if inside_content else panel._bounds.get_global_rect()
	assert_true(outer.grow(0.1).encloses(control.get_global_rect()), control.name + " fully reachable")
	assert_eq(panel._bottom.get_global_rect(), footer, "content scroll never moves footer")
	assert_gte(control.size.x + 0.1, control.get_combined_minimum_size().x, control.name + " text width")
	assert_gte(control.size.y + 0.1, control.get_combined_minimum_size().y, control.name + " text height")
	if control is Button or control is HSlider:
		var pixels: Vector2 = control.size * Vector2(viewport.size) / Vector2(viewport.size_2d_override)
		assert_gte(pixels.x + 0.1, 48.0, "button width at 160 dpi")
		assert_gte(pixels.y + 0.1, 48.0, "button height at 160 dpi")


func test_actual_density_profiles_live_locales_and_return_to_fit() -> void:
	var window: Window = get_tree().root
	window.content_scale_size = Vector2i(720, 1280)
	window.content_scale_mode = Window.CONTENT_SCALE_MODE_CANVAS_ITEMS
	window.content_scale_aspect = Window.CONTENT_SCALE_ASPECT_EXPAND
	window.size = Vector2i(720, 1280)
	var panel: Control = SETTINGS.instantiate()
	var safe: SafeAreaMargin = panel.get_node("SafeArea")
	var padding: Vector4i = safe.content_padding
	safe.set_script(TOUCH.SimulatedSafeArea); safe.content_padding = padding
	add_child_autofree(panel)
	AdsService.privacy_options_changed.emit(true, false)
	for profile: Vector3i in [Vector3i(720, 1280, 360), Vector3i(720, 960, 360),
			Vector3i(1080, 2400, 480), Vector3i(1440, 2560, 640), Vector3i(1080, 2400, 420),
			Vector3i(720, 1600, 360), Vector3i(960, 1280, 160)]:
		window.size = Vector2i(profile.x, profile.y)
		for button: Button in [panel._mute, panel._swipe, panel._tap, panel._dpad,
				panel._language_button, panel._back, panel._licenses, panel._privacy]:
			TouchTargetSizing.attach(button, profile.z)
		panel._fit_slider_touch_space(profile.z)
		for locale: String in LocaleUtil.SUPPORTED:
			panel.call("_on_language", locale)
			await wait_process_frames(8)
			await _assert_density_layout(panel, profile.z)
		var available: float = panel._bounds.size.y - panel._bottom.get_combined_minimum_size().y - panel.FOOTER_GAP
		var overflow: bool = panel._center.get_combined_minimum_size().y > available
		assert_eq(panel._scroll.vertical_scroll_mode, ScrollContainer.SCROLL_MODE_AUTO if overflow else ScrollContainer.SCROLL_MODE_DISABLED)
		if not overflow: assert_eq(panel._scroll.scroll_vertical, 0)


func _assert_density_layout(panel: Control, dpi: int) -> void:
	assert_eq(panel.is_layout_rtl(), TranslationServer.get_locale() == "ar")
	assert_true(panel._bounds.get_global_rect().encloses(panel._bottom.get_global_rect()))
	assert_false(panel._scroll.get_global_rect().intersects(panel._bottom.get_global_rect()))
	var footer: Rect2 = panel._bottom.get_global_rect()
	for button: Button in [panel._mute, panel._swipe, panel._tap, panel._dpad,
			panel._language_button, panel._back, panel._licenses, panel._privacy]:
		var guard: TouchTargetSizing = button.get_node("TouchTargetSizing")
		var dp: Vector2 = TouchTargetSizing.size_in_dp(button.size, guard.pixels_per_unit(), dpi)
		assert_gte(dp.x, 48.0 - 0.01); assert_gte(dp.y, 48.0 - 0.01)
		if panel._center.is_ancestor_of(button):
			panel._scroll.ensure_control_visible(button); await wait_process_frames(1)
			assert_true(panel._scroll.get_global_rect().grow(0.1).encloses(button.get_global_rect()))
		assert_eq(panel._bottom.get_global_rect(), footer)
		assert_gte(button.size.x, button.get_combined_minimum_size().x)
		assert_gte(button.size.y, button.get_combined_minimum_size().y)
	for slider: HSlider in [panel._master, panel._sfx, panel._music]:
		var transform: Transform2D = slider.get_viewport().get_screen_transform() * slider.get_global_transform_with_canvas()
		var dp: Vector2 = TouchTargetSizing.size_in_dp(slider.size, Vector2(transform.x.length(), transform.y.length()), dpi)
		assert_gte(dp.x, 48.0 - 0.01); assert_gte(dp.y, 48.0 - 0.01)
		panel._scroll.ensure_control_visible(slider); await wait_process_frames(1)
		assert_true(panel._scroll.get_global_rect().grow(0.1).encloses(slider.get_global_rect()))
		assert_eq(panel._bottom.get_global_rect(), footer)
	assert_eq(panel._title.text, tr("SETTINGS_TITLE"))
