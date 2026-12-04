class_name DailyRewardRoute
extends Control

## Ten presentation-only checkpoints; no reward mutation or date logic.
signal day_selected(day: int)
const PALETTE: PaletteData = preload("res://config/palette.tres")
const DAYS: int = 10
const COLUMNS: int = 5
const ROWS: int = 2
const CELL_HEIGHT: float = 108.0
const CELL_GAP: float = 8.0
const LABEL_BOTTOM_INSET: float = 8.0
const TouchTargets = preload("res://scripts/ui/touch_target_sizing.gd")
@export var checkpoint_radius: float = 14.0
@export var endpoint_scale: float = 1.4
var current_day: int = 1
var completed_days: int = 0
var selected_day: int = 1
var checkpoints: Array[Button] = []
var _density_override: int = 0


func _ready() -> void:
	custom_minimum_size = Vector2(0.0, CELL_HEIGHT * ROWS + CELL_GAP)
	for index in DAYS:
		var button := Button.new()
		button.flat = true
		button.add_theme_stylebox_override("normal", StyleBoxEmpty.new())
		button.add_theme_stylebox_override("hover", StyleBoxEmpty.new())
		button.add_theme_stylebox_override("pressed", StyleBoxEmpty.new())
		button.add_theme_stylebox_override("focus", StyleBoxEmpty.new())
		button.pressed.connect(func() -> void: day_selected.emit(index + 1))
		add_child(button)
		checkpoints.append(button)
		var label := Label.new()
		label.text = str(index + 1)
		label.set_anchors_and_offsets_preset(Control.PRESET_BOTTOM_WIDE)
		label.offset_top = -40.0
		label.offset_bottom = -8.0
		label.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
		label.add_theme_font_size_override("font_size", 22)
		label.mouse_filter = Control.MOUSE_FILTER_IGNORE
		button.add_child(label)
		label.minimum_size_changed.connect(_layout)
	resized.connect(_layout)
	get_viewport().size_changed.connect(_layout)
	_layout()


func _notification(what: int) -> void:
	if what in [NOTIFICATION_APPLICATION_RESUMED, NOTIFICATION_APPLICATION_FOCUS_IN] and is_node_ready():
		_layout.call_deferred()


## Binds the canonical day and a read-only preview selection.
func bind(day: int, completed: int, selected: int, _rewards: Array[int]) -> void:
	current_day = day
	completed_days = completed
	selected_day = selected
	queue_redraw()


## Canonical center of each checkpoint, also used by the hit targets.
func checkpoint_center(index: int) -> Vector2:
	var row: int = index / COLUMNS
	var row_height: float = (size.y - CELL_GAP) / ROWS
	return Vector2(size.x * (float(index % COLUMNS) + 0.5) / COLUMNS,
		float(row) * (row_height + CELL_GAP) + row_height * 0.35)


## Cell ownership prevents expanded targets from overlapping their neighbours.
func _layout(density_dpi: int = 0) -> void:
	if density_dpi > 0:
		_density_override = density_dpi
	var dpi: int = _density_override if _density_override > 0 else TouchTargets.android_density_dpi()
	var minimum := Vector2.ONE * CELL_HEIGHT
	if dpi > 0:
		minimum = minimum.max(TouchTargets.minimum_ui_size(self, dpi))
	custom_minimum_size.y = minimum.y * ROWS + CELL_GAP
	var row_height: float = (size.y - CELL_GAP) / ROWS
	var cell_width: float = size.x / COLUMNS
	var gap: float = minf(CELL_GAP, maxf(0.0, cell_width - minimum.x))
	for index in checkpoints.size():
		var row: int = index / COLUMNS
		var button: Button = checkpoints[index]
		button.position = Vector2(cell_width * (index % COLUMNS) + gap * 0.5,
			float(row) * (row_height + CELL_GAP))
		button.size = Vector2(cell_width - gap, row_height)
		var label: Label = button.get_child(0)
		label.offset_top = -LABEL_BOTTOM_INSET - label.get_combined_minimum_size().y
		label.offset_bottom = -LABEL_BOTTOM_INSET
	queue_redraw()


func _draw() -> void:
	for row: int in ROWS:
		draw_line(checkpoint_center(row * COLUMNS), checkpoint_center((row + 1) * COLUMNS - 1),
			PALETTE.text_secondary.darkened(0.6), 2.0, true)
	for index in DAYS:
		var day: int = index + 1
		var center: Vector2 = checkpoint_center(index)
		var radius: float = checkpoint_radius * (endpoint_scale if day == DAYS else 1.0)
		var points := PackedVector2Array([center + Vector2(0, -radius), center + Vector2(radius, 0), center + Vector2(0, radius), center + Vector2(-radius, 0)])
		var final_accent: Color = PALETTE.coin.lerp(PALETTE.accent, 0.2)
		var color: Color = final_accent.darkened(0.5) if day == DAYS else PALETTE.text_secondary.darkened(0.45)
		if day <= completed_days:
			var completed_color: Color = PALETTE.accent.lerp(PALETTE.coin, 0.2) if day == DAYS else PALETTE.accent
			draw_colored_polygon(points, completed_color.darkened(0.35))
			color = completed_color
		elif day == current_day:
			draw_colored_polygon(points, PALETTE.coin.darkened(0.15))
			color = final_accent if day == DAYS else PALETTE.coin
		else:
			draw_colored_polygon(points, PALETTE.void_bg)
		points.append(points[0])
		draw_polyline(points, color, 2.0, true)
		if day == selected_day:
			draw_line(center + Vector2(-radius, checkpoint_radius + 10), center + Vector2(radius, checkpoint_radius + 10), PALETTE.coin, 2.0, true)
