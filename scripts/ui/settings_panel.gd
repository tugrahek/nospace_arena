extends Control

## Adaptive single-page Settings; only overflowing content scrolls above a fixed safe footer. Backed by
## AudioManager (which owns AudioSettings + SettingsStore). Live-applies while dragging and
## persists once on drag end (debounced). Mute is a single event -> applied + saved at once.

const LEGAL_SCENE: PackedScene = preload("res://scenes/ui/Credits.tscn")
const MENU_SCENE: String = "res://scenes/main/MainMenu.tscn"
const PALETTE: PaletteData = preload("res://config/palette.tres")
const LANGUAGE_SELECTOR = preload("res://scripts/ui/settings_language_selector.gd")
const MAX_CONTENT_WIDTH: float = 800.0
const FOOTER_GAP: float = 24.0
const BASE_SECTION_SPACING: int = 8
const MAX_EXTRA_SECTION_SPACING: int = 16
const SECTION_GAP_COUNT: int = 3
const SPARE_HEIGHT_USAGE: float = 0.2

## When true the panel was opened as an overlay (e.g. from in-run Pause); Back closes it.
## When false (launched from MainMenu) Back returns to the main menu.
var embedded: bool = false
var _legal_view: Control
var _language_overlay: SettingsLanguageSelector

@onready var _title: Label = $SafeArea/Bounds/ContentScroll/Center/Title
@onready var _bounds: Control = $SafeArea/Bounds
@onready var _scroll: ScrollContainer = $SafeArea/Bounds/ContentScroll
var _layout_pending: bool = false
var _slider_minimums: Dictionary[HSlider, Vector2] = {}
var _touch_density_override: int = 0
@onready var _center: VBoxContainer = $SafeArea/Bounds/ContentScroll/Center
@onready var _bottom: VBoxContainer = $SafeArea/Bounds/Bottom
@onready var _audio_label: Label = $SafeArea/Bounds/ContentScroll/Center/Rows/AudioHeading
@onready var _controls_label: Label = $SafeArea/Bounds/ContentScroll/Center/ControlsRow/NameLabel
@onready var _language_label: Label = $SafeArea/Bounds/ContentScroll/Center/LanguageRow/NameLabel
@onready var _master: HSlider = $SafeArea/Bounds/ContentScroll/Center/Rows/MasterRow/Slider
@onready var _sfx: HSlider = $SafeArea/Bounds/ContentScroll/Center/Rows/SfxRow/Slider
@onready var _music: HSlider = $SafeArea/Bounds/ContentScroll/Center/Rows/MusicRow/Slider
@onready var _master_label: Label = $SafeArea/Bounds/ContentScroll/Center/Rows/MasterRow/Header/NameLabel
@onready var _sfx_label: Label = $SafeArea/Bounds/ContentScroll/Center/Rows/SfxRow/Header/NameLabel
@onready var _music_label: Label = $SafeArea/Bounds/ContentScroll/Center/Rows/MusicRow/Header/NameLabel
@onready var _master_value: Label = $SafeArea/Bounds/ContentScroll/Center/Rows/MasterRow/Header/ValueLabel
@onready var _sfx_value: Label = $SafeArea/Bounds/ContentScroll/Center/Rows/SfxRow/Header/ValueLabel
@onready var _music_value: Label = $SafeArea/Bounds/ContentScroll/Center/Rows/MusicRow/Header/ValueLabel
@onready var _mute_label: Label = $SafeArea/Bounds/ContentScroll/Center/Rows/MuteRow/Content/NameLabel
@onready var _mute_state: Label = $SafeArea/Bounds/ContentScroll/Center/Rows/MuteRow/Content/StateLabel
@onready var _mute: Button = $SafeArea/Bounds/ContentScroll/Center/Rows/MuteRow
@onready var _swipe: Button = $SafeArea/Bounds/ContentScroll/Center/ControlsRow/Segment/SwipeButton
@onready var _tap: Button = $SafeArea/Bounds/ContentScroll/Center/ControlsRow/Segment/TapButton
@onready var _dpad: Button = $SafeArea/Bounds/ContentScroll/Center/ControlsRow/Segment/DpadButton
@onready var _language_button: Button = $SafeArea/Bounds/ContentScroll/Center/LanguageRow/LanguageButton
@onready var _copyright: Label = $SafeArea/Bounds/Bottom/LegalFooter/Copyright
@onready var _licenses: Button = $SafeArea/Bounds/Bottom/LegalFooter/Actions/LicensesButton
@onready var _privacy: Button = $SafeArea/Bounds/Bottom/LegalFooter/Actions/PrivacyButton
@onready var _back: Button = $SafeArea/Bounds/Bottom/BackButton


func _ready() -> void:
	for slider: HSlider in [_master, _sfx, _music]:
		_slider_minimums[slider] = slider.custom_minimum_size
	_bottom.minimum_size_changed.connect(_queue_layout)
	_center.minimum_size_changed.connect(_queue_layout)
	for button: Button in [_back, _licenses, _privacy, _language_button, _mute, _swipe, _tap, _dpad]:
		preload("res://scripts/ui/touch_target_sizing.gd").attach(button)
	_bounds.resized.connect(_queue_layout)
	_refresh_layout()
	_style_mute()
	_style_flat_actions()
	_apply_texts()
	# Fill controls from the persisted settings (round-trip).
	var s: AudioSettings = AudioManager.settings()
	_master.value = s.master
	_sfx.value = s.sfx
	_music.value = s.music
	_update_value_label(s.master, _master_value)
	_update_value_label(s.sfx, _sfx_value)
	_update_value_label(s.music, _music_value)
	_mute.button_pressed = s.muted
	_refresh_mute_state()
	# Controls segment: reflect saved scheme (SchemeId: 0=tap, 1=swipe, 2=dpad), save on press.
	_swipe.button_pressed = s.control_scheme == 1
	_tap.button_pressed = s.control_scheme == 0
	_dpad.button_pressed = s.control_scheme == 2
	_swipe.pressed.connect(func() -> void: AudioManager.set_control_scheme(1))
	_tap.pressed.connect(func() -> void: AudioManager.set_control_scheme(0))
	_dpad.pressed.connect(func() -> void: AudioManager.set_control_scheme(2))
	_style_language_button()
	_language_button.pressed.connect(_open_language_selector)
	_connect_audio()
	_mute.toggled.connect(_on_mute_toggled)
	_back.pressed.connect(_on_back)
	_licenses.pressed.connect(_open_legal)
	_connect_privacy_options()


func _connect_privacy_options() -> void:
	_privacy.pressed.connect(_open_privacy_options)
	AdsService.privacy_options_changed.connect(_on_privacy_options_changed)
	_on_privacy_options_changed(AdsService.is_privacy_options_required(), AdsService.is_privacy_options_busy())


## Defer minimum-size propagation so locale, density and safe-area changes settle together.
func _queue_layout() -> void:
	if _layout_pending or not is_inside_tree(): return
	_layout_pending = true
	_refresh_layout.call_deferred()


## Preserve the original centered composition when it fits; overflow scrolls above the footer.
func _refresh_layout() -> void:
	_layout_pending = false
	if not is_inside_tree() or is_queued_for_deletion(): return
	_fit_slider_touch_space()
	var width: float = minf(_bounds.size.x, MAX_CONTENT_WIDTH)
	_scroll.offset_left = -width * 0.5
	_scroll.offset_right = width * 0.5
	_bottom.offset_left = -width * 0.5
	_bottom.offset_right = width * 0.5
	var footer_height: float = _bottom.get_combined_minimum_size().y
	var content_height: float = _content_height(footer_height)
	var available: float = maxf(0.0, _bounds.size.y - footer_height - FOOTER_GAP)
	var shown: float = minf(content_height, available)
	var top: float = maxf(0.0, (_bounds.size.y - shown - footer_height - FOOTER_GAP) * 0.5)
	_scroll.offset_top = top
	_scroll.offset_bottom = top + shown
	_scroll.vertical_scroll_mode = ScrollContainer.SCROLL_MODE_AUTO if content_height > available else ScrollContainer.SCROLL_MODE_DISABLED
	if content_height <= available: _scroll.scroll_vertical = 0
	_bottom.offset_top = _scroll.offset_bottom + FOOTER_GAP
	_bottom.offset_bottom = _bottom.offset_top + footer_height


## Keep slider hit areas at the same physical floor as buttons; explicit DPI is test-only.
func _fit_slider_touch_space(density_dpi: int = 0) -> void:
	if density_dpi > 0: _touch_density_override = density_dpi
	var dpi: int = _touch_density_override if _touch_density_override > 0 else TouchTargetSizing.android_density_dpi()
	if dpi <= 0: return
	for slider: HSlider in _slider_minimums:
		var minimum: Vector2 = _slider_minimums[slider].max(TouchTargetSizing.minimum_ui_size(slider, dpi))
		if slider.custom_minimum_size != minimum: slider.custom_minimum_size = minimum


func _content_height(footer_height: float) -> float:
	var current_spacing: int = _center.get_theme_constant("separation")
	var base_height: float = _center.get_combined_minimum_size().y - current_spacing * SECTION_GAP_COUNT
	var spare: float = maxf(0.0, _bounds.size.y - base_height - BASE_SECTION_SPACING * SECTION_GAP_COUNT - footer_height - FOOTER_GAP)
	var spacing: int = BASE_SECTION_SPACING + mini(MAX_EXTRA_SECTION_SPACING, floori(spare * SPARE_HEIGHT_USAGE / SECTION_GAP_COUNT))
	if current_spacing != spacing: _center.add_theme_constant_override("separation", spacing)
	return base_height + spacing * SECTION_GAP_COUNT


func _connect_audio() -> void:
	# Live-apply on change; persist once on drag end (debounced).
	_master.value_changed.connect(func(v: float) -> void: AudioManager.apply_master(v))
	_sfx.value_changed.connect(func(v: float) -> void: AudioManager.apply_sfx(v))
	_music.value_changed.connect(func(v: float) -> void: AudioManager.apply_music(v))
	_master.value_changed.connect(_update_value_label.bind(_master_value))
	_sfx.value_changed.connect(_update_value_label.bind(_sfx_value))
	_music.value_changed.connect(_update_value_label.bind(_music_value))
	_master.drag_ended.connect(func(_c: bool) -> void: AudioManager.commit_settings())
	_sfx.drag_ended.connect(func(_c: bool) -> void: AudioManager.commit_settings())
	_music.drag_ended.connect(func(_c: bool) -> void: AudioManager.commit_settings())


## Rebuilds this panel's code-assigned text after Godot changes the active translation.
func _notification(what: int) -> void:
	if what == NOTIFICATION_TRANSLATION_CHANGED and is_node_ready():
		_apply_texts()
	if what in [NOTIFICATION_APPLICATION_RESUMED, NOTIFICATION_APPLICATION_FOCUS_IN] and is_node_ready():
		_queue_layout()


## All panel texts from the ACTIVE locale — called on ready and again after a language switch
## so the panel itself updates in place. (Language names stay endonyms: English / Türkçe.)
func _apply_texts() -> void:
	_copyright.text = tr("SETTINGS_COPYRIGHT")
	_licenses.text = tr("SETTINGS_LICENSES")
	_privacy.text = tr("SETTINGS_PRIVACY_CHOICES")
	_title.text = tr("SETTINGS_TITLE")
	_audio_label.text = tr("SETTINGS_AUDIO")
	_master_label.text = tr("SETTINGS_MASTER")
	_sfx_label.text = tr("SETTINGS_SFX")
	_music_label.text = tr("SETTINGS_MUSIC")
	_mute_label.text = tr("SETTINGS_MUTE")
	_refresh_mute_state()
	_controls_label.text = tr("SETTINGS_CONTROLS")
	_swipe.text = tr("CONTROL_SWIPE")
	_tap.text = tr("CONTROL_TAP")
	_dpad.text = tr("CONTROL_DPAD")
	var language: String = AudioManager.settings().language
	var key: String = "LANG_AUTO" if language.is_empty() else "LANG_" + language.to_upper()
	_language_label.text = tr("SETTINGS_LANGUAGE")
	_language_button.text = tr(key)
	_back.text = tr("SETTINGS_BACK")
	_back.tooltip_text = tr("SETTINGS_BACK")
	_back.accessibility_name = tr("SETTINGS_BACK")
	_queue_layout()


func _on_language(lang: String) -> void:
	AudioManager.set_language(lang)  # applies the locale + persists
	# Auto -> explicit may resolve to the same locale without a translation notification.
	_apply_texts()
	if is_instance_valid(_language_overlay):
		_language_overlay.selected_code = lang
		_language_overlay.refresh()


func _open_language_selector() -> void:
	if is_instance_valid(_language_overlay):
		return
	_language_overlay = LANGUAGE_SELECTOR.new()
	_language_overlay.selected_code = AudioManager.settings().language
	_language_overlay.language_selected.connect(_on_language)
	_language_overlay.tree_exited.connect(func() -> void: _language_overlay = null, CONNECT_ONE_SHOT)
	add_child(_language_overlay)


func _style_language_button() -> void:
	var style := StyleBoxFlat.new()
	style.bg_color = PALETTE.panel.darkened(0.25)
	style.border_width_bottom = 2
	style.border_color = PALETTE.text_secondary.darkened(0.35)
	style.content_margin_left = 48.0
	style.content_margin_right = 48.0
	for state in ["normal", "hover", "pressed", "focus"]:
		_language_button.add_theme_stylebox_override(state, style)


func _on_mute_toggled(on: bool) -> void:
	AudioManager.set_muted(on)
	_refresh_mute_state()


func _update_value_label(value: float, label: Label) -> void:
	label.text = "%d%%" % roundi(value * 100.0)


func _refresh_mute_state() -> void:
	_mute_state.text = tr("SETTINGS_STATE_ON") if _mute.button_pressed else tr("SETTINGS_STATE_OFF")
	_mute_state.add_theme_color_override("font_color", PALETTE.accent if _mute.button_pressed else PALETTE.text_secondary)
	var state_style := StyleBoxFlat.new()
	state_style.bg_color = PALETTE.accent.darkened(0.82) if _mute.button_pressed else PALETTE.panel.darkened(0.25)
	state_style.border_color = PALETTE.accent if _mute.button_pressed else PALETTE.text_secondary.darkened(0.4)
	state_style.set_border_width_all(1)
	state_style.content_margin_left = 14.0
	state_style.content_margin_right = 14.0
	state_style.content_margin_top = 8.0
	state_style.content_margin_bottom = 8.0
	_mute_state.add_theme_stylebox_override("normal", state_style)


## Flat header/footer actions retain their hit minima without themed panel padding.
func _style_flat_actions() -> void:
	for button: Button in [_back, _licenses, _privacy]:
		for state: String in ["normal", "hover", "pressed", "focus"]:
			var style: StyleBox = button.get_theme_stylebox(state).duplicate()
			style.content_margin_top = 0.0
			style.content_margin_bottom = 0.0
			style.content_margin_left = 6.0
			style.content_margin_right = 6.0
			button.add_theme_stylebox_override(state, style)


func _style_mute() -> void:
	var empty := StyleBoxEmpty.new()
	for state in ["normal", "hover", "pressed", "hover_pressed", "focus"]:
		_mute.add_theme_stylebox_override(state, empty)


## Back closes the top overlay before returning to Pause or Main Menu.
func close() -> void:
	if is_instance_valid(_legal_view):
		_legal_view.close()
	elif is_instance_valid(_language_overlay):
		_language_overlay.queue_free()
	elif embedded:
		queue_free()
	else:
		get_tree().change_scene_to_file(MENU_SCENE)


func _on_back() -> void:
	close()


func _unhandled_input(event: InputEvent) -> void:
	if event.is_action_pressed("ui_cancel"):
		get_viewport().set_input_as_handled()
		close()


func _open_privacy_options() -> void:
	AdsService.show_privacy_options()


func _on_privacy_options_changed(required: bool, busy: bool) -> void:
	_privacy.visible = required
	_privacy.disabled = busy


## Opens licenses above this same Settings instance, preserving paused/embedded context.
func _open_legal() -> void:
	if is_instance_valid(_legal_view):
		return
	_legal_view = LEGAL_SCENE.instantiate() as Control
	_legal_view.tree_exited.connect(func() -> void: _legal_view = null, CONNECT_ONE_SHOT)
	add_child(_legal_view)
