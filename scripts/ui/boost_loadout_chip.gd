class_name BoostLoadoutChip
extends Button

## Whole-chip boost arm intent. Economy remains authoritative for inventory and arming.
signal armed_changed(pressed: bool, boost_id: StringName)
const PALETTE: PaletteData = preload("res://config/palette.tres")
const ICON = preload("res://scripts/ui/boost_icon.gd")
const CHIP_HEIGHT: float = 108.0
const CONTENT_INSET: float = 8.0
const ICON_SIZE: float = 32.0
const NAME_FONT_SIZE: int = 22
const COUNT_FONT_SIZE: int = 22
var boost_id: StringName
const MARKER_SIZE: float = 20.0
const MARKER_POSITION: Vector2 = Vector2(8.0, 15.0)
var _marker: Control
var _content: HBoxContainer
var _labels: VBoxContainer
var _icon_column: VBoxContainer
var _icon: Control
var _name_label: Label
var _count_label: Label
var _name_key: StringName
var _stacked: bool = false
var _layout_pending: bool = false


## Builds a compact icon/name/count target; zero charges disable the whole chip.
func configure(data: BoostData, count: int, armed: bool) -> void:
	boost_id = data.id
	_name_key = data.display_name_key
	toggle_mode = true
	armed = armed and count > 0
	button_pressed = armed
	disabled = count <= 0
	custom_minimum_size = Vector2(0, CHIP_HEIGHT)
	size_flags_horizontal = Control.SIZE_EXPAND_FILL
	modulate.a = 0.65 if disabled else 1.0
	_build_content(data, count)
	_style(armed)
	toggled.connect(_on_toggled)


func _build_content(data: BoostData, count: int) -> void:
	var content := HBoxContainer.new()
	_content = content
	content.name = "Content"
	content.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	content.offset_left = CONTENT_INSET
	content.offset_top = CONTENT_INSET
	content.offset_right = -CONTENT_INSET
	content.offset_bottom = -CONTENT_INSET
	content.mouse_filter = Control.MOUSE_FILTER_IGNORE
	content.alignment = BoxContainer.ALIGNMENT_CENTER
	content.add_theme_constant_override("separation", 8)
	var icon: Control = ICON.new()
	icon.name = "Icon"
	icon.set("effect", ICON.COIN_BONUS_ICON if data.id == &"coin_bonus" else data.effect)
	icon.custom_minimum_size = Vector2.ONE * ICON_SIZE
	icon.size_flags_vertical = Control.SIZE_SHRINK_CENTER
	icon.mouse_filter = Control.MOUSE_FILTER_IGNORE
	content.add_child(icon)
	_icon = icon
	var labels := VBoxContainer.new()
	labels.name = "Labels"
	labels.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	labels.alignment = BoxContainer.ALIGNMENT_CENTER
	labels.mouse_filter = Control.MOUSE_FILTER_IGNORE
	labels.add_theme_constant_override("separation", 2)
	content.add_child(labels)
	_labels = labels
	_build_labels(data, count)


func _build_labels(data: BoostData, count: int) -> void:
	var name_label: Label = _label(tr(data.display_name_key), NAME_FONT_SIZE)
	name_label.name = "Name"
	name_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_labels.add_child(name_label)
	_name_label = name_label
	var count_label: Label = _label("×%d" % count, COUNT_FONT_SIZE)
	count_label.name = "Count"
	_labels.add_child(count_label)
	_count_label = count_label
	add_child(_content)
	_build_marker()
	_icon_column = VBoxContainer.new()
	_icon_column.name = "IconColumn"
	_icon_column.alignment = BoxContainer.ALIGNMENT_CENTER
	_icon_column.add_theme_constant_override("separation", 0)
	_icon_column.mouse_filter = Control.MOUSE_FILTER_IGNORE
	_icon_column.visible = false
	_content.add_child(_icon_column)


func _build_marker() -> void:
	# The hit-free marker box follows the painted diamond, not the font's line spacing.
	_marker = Control.new()
	_marker.name = "Selected"
	_marker.layout_direction = Control.LAYOUT_DIRECTION_LTR
	_marker.mouse_filter = Control.MOUSE_FILTER_IGNORE
	_marker.custom_minimum_size = Vector2.ONE * MARKER_SIZE
	_marker.size = Vector2.ONE * MARKER_SIZE
	_marker.position = MARKER_POSITION
	_marker.size_flags_horizontal = Control.SIZE_SHRINK_CENTER
	var glyph: Label = _label("◆", 16)
	glyph.add_theme_color_override("font_color", PALETTE.accent)
	_marker.add_child(glyph)
	add_child(_marker)
	_marker.resized.connect(_center_marker_glyph)


func _center_marker_glyph() -> void:
	var glyph: Label = _marker.get_child(0)
	glyph.size = glyph.get_combined_minimum_size().max(Vector2(MARKER_SIZE, 0.0))
	glyph.position = (_marker.size - glyph.size) * 0.5


func _ready() -> void:
	resized.connect(_queue_layout)
	_name_label.minimum_size_changed.connect(_queue_layout)
	_name_label.resized.connect(_queue_layout)
	_marker.visibility_changed.connect(_queue_layout)
	_queue_layout()


func _notification(what: int) -> void:
	if what == NOTIFICATION_TRANSLATION_CHANGED and is_node_ready():
		_name_label.text = tr(_name_key)
		_queue_layout()


func _queue_layout() -> void:
	if _layout_pending or not is_inside_tree():
		return
	_layout_pending = true
	_reflow.call_deferred()


func _reflow() -> void:
	_layout_pending = false
	if not is_inside_tree() or is_queued_for_deletion():
		return
	var text_height: float = _name_label.get_combined_minimum_size().y
	text_height += _count_label.get_combined_minimum_size().y + _labels.get_theme_constant("separation")
	var overflow: bool = text_height > size.y - CONTENT_INSET
	if overflow != _stacked:
		_stacked = overflow
		if overflow:
			_icon_column.visible = true
			_content.move_child(_icon_column, 0)
			_marker.reparent(_icon_column, false)
			_icon.reparent(_icon_column, false)
			_count_label.reparent(_icon_column, false)
		else:
			_icon.reparent(_content, false)
			_content.move_child(_icon, 0)
			_count_label.reparent(_labels, false)
			_marker.reparent(self, false)
			_icon_column.visible = false
			_marker.position = MARKER_POSITION
			_marker.size = Vector2.ONE * MARKER_SIZE
	if not _stacked:
		_marker.position = Vector2(size.x - MARKER_POSITION.x - MARKER_SIZE if is_layout_rtl() else MARKER_POSITION.x, MARKER_POSITION.y)
	_center_marker_glyph()


func _label(value: String, font_size: int) -> Label:
	var label := Label.new()
	label.text = value
	label.mouse_filter = Control.MOUSE_FILTER_IGNORE
	label.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
	label.add_theme_font_size_override("font_size", font_size)
	return label


func _style(armed: bool) -> void:
	_marker.visible = armed
	var style := StyleBoxFlat.new()
	style.bg_color = PALETTE.panel
	style.border_color = PALETTE.accent if armed else PALETTE.border.darkened(0.6)
	style.set_border_width_all(2 if armed else 1)
	for key: String in ["normal", "hover", "pressed", "focus", "disabled"]:
		add_theme_stylebox_override(key, style)


func _on_toggled(pressed: bool) -> void:
	if disabled:
		set_pressed_no_signal(false)
		return
	_style(pressed)
	armed_changed.emit(pressed, boost_id)
