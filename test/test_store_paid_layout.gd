extends GutTest

const SCENE: PackedScene = preload("res://scenes/ui/Store.tscn")
const R = preload("res://test/test_store_responsive.gd")
const SIZES: Array[Vector2i] = [Vector2i(720, 1280), Vector2i(720, 1600), Vector2i(960, 1280)]
var _original: SaveData


func before_each() -> void:
	_original = Economy._data; Economy._data = SaveData.new_default(); Economy._data.currency = 999999999


func after_each() -> void:
	Economy._data = _original; TranslationServer.set_locale("en")
	await wait_process_frames(2)


func _mount(dimensions: Vector2i) -> Control:
	var viewport := SubViewport.new(); viewport.size = dimensions; add_child_autofree(viewport)
	var view: Control = SCENE.instantiate()
	var original: SafeAreaMargin = view.get_node("SafeArea")
	var safe := R.SimulatedSafeArea.new(); safe.content_padding = original.content_padding
	safe.platform_rect = Rect2(Vector2(24, 96), Vector2(dimensions) - Vector2(48, 144))
	var bounds: Control = original.get_node("Bounds"); bounds.owner = null; original.remove_child(bounds)
	view.remove_child(original); original.free(); safe.name = "SafeArea"
	view.add_child(safe); safe.add_child(bounds); safe.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	viewport.add_child(view); await wait_process_frames(8); return view


func _inside(control: Control, outer: Rect2, context: String) -> void:
	var rect: Rect2 = control.get_global_rect()
	assert_true(rect.position.x >= outer.position.x - 1 and rect.position.y >= outer.position.y - 1
		and rect.end.x <= outer.end.x + 1 and rect.end.y <= outer.end.y + 1, context)


func _target(button: Button) -> void:
	assert_gte(button.size.x * 320.0 / 720.0, 48.0, "48dp at supported 320/720 scaling")
	assert_gte(button.size.y * 320.0 / 720.0, 48.0, "48dp at supported 320/720 scaling")


func test_wallets_expansion_recovery_and_last_pack_are_accessible_in_all_locales_and_sizes() -> void:
	for dimensions: Vector2i in SIZES:
		for locale: String in LocaleUtil.SUPPORTED:
			TranslationServer.set_locale(locale)
			var view: Control = await _mount(dimensions)
			var panel: StorePaidPanel = view._paid_panel
			_inside(panel._earned, panel.get_global_rect(), "earned wallet fits")
			_inside(panel._paid, panel.get_global_rect(), "paid wallet fits")
			assert_false(panel._earned.get_global_rect().intersects(panel._paid.get_global_rect()), "wallets separate")
			_target(panel._toggle); _target(view._back)
			panel._toggle_details(); panel._toggle_packs(); await wait_process_frames(6)
			assert_eq(panel._packs.get_child_count(), 3)
			assert_false(panel._sign.visible, "Optional account linking belongs in Settings")
			var generation: int = AccountService.session_generation()
			panel._sign.pressed.emit()
			assert_eq(AccountService.session_generation(), generation, "Hidden legacy action cannot alter identity")
			_inside(panel, view._bounds.get_global_rect(), "expanded panel stays safe")
			assert_false(panel.get_global_rect().intersects(view._back.get_global_rect()))
			for button: Button in [panel._sync, panel._packs_toggle, panel._packs.get_child(2)]:
				panel._details.ensure_control_visible(button); await wait_process_frames(2)
				_inside(button, panel._details.get_global_rect(), "detail action can scroll fully into view")
				_target(button)
			assert_true(panel._packs.get_child(0).disabled); assert_true(panel._packs.get_child(2).disabled)
			assert_string_contains(panel._packs.get_child(0).text, tr("STORE_PRICE_UNAVAILABLE"))
			view.get_parent().free()


func test_confirmation_is_readable_scrollable_and_rtl_correct_without_dispatch() -> void:
	for dimensions: Vector2i in SIZES:
		for locale: String in LocaleUtil.SUPPORTED:
			TranslationServer.set_locale(locale)
			var view: Control = await _mount(dimensions)
			view._on_buy("character", &"drag", 300)
			var dialog: StorePaymentDialog = view._dialog
			dialog._choose(&"earned", dialog._revision); await wait_process_frames(6)
			assert_true(dialog.visible); assert_eq(dialog.is_layout_rtl(), locale == "ar")
			for button: Button in [dialog._confirm, dialog._cancel]:
				dialog._scroll.ensure_control_visible(button); await wait_process_frames(2)
				_inside(button, dialog._scroll.get_global_rect(), "dialog action accessible"); _target(button)
			for label: Label in [dialog._title, dialog._summary, dialog._notice]:
				assert_lte(label.get_minimum_size().y, label.size.y + 1, "translated label has enough height")
			assert_eq(Economy.balance(), 999999999)
			dialog.cancel(); view.get_parent().free()
