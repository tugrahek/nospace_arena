extends VBoxContainer

## ModeSelect-only bounded sizing; native containers retain layout and input ownership.
@export var maximum_content_width: float = 800.0
@export var height_range: Vector2 = Vector2(1200.0, 1600.0)
@export var grid_heights: Vector2 = Vector2(480.0, 520.0)
@export var art_widths: Vector2 = Vector2(160.0, 184.0)
@export var title_font_sizes: Vector2i = Vector2i(52, 56)
@export var section_separations: Vector2i = Vector2i(20, 24)
@export_range(0.0, 0.5) var spare_height_top_share: float = 0.30
const ART_HEIGHT_RATIO: float = 4.0 / 7.0
const TILE_WIDTH_INSET: float = 40.0
const TILE_VERTICAL_INSET: float = 32.0
@onready var _bounds: Control = get_parent() as Control
@onready var _grid: Control = $ModeGrid
@onready var _title: Label = $Title
@onready var _artworks: Array[Control] = [$ModeGrid/DailyRow/Button/Content/Art,
	$ModeGrid/FreeRow/Button/Content/Art, $ModeGrid/LevelRow/Button/Content/Art,
	$ModeGrid/CampaignRow/Button/Content/Art]
var _pending: bool = false
var _density_override: int = 0
@onready var _boost_strip: VBoxContainer = $BoostStrip


func _ready() -> void:
	_bounds.resized.connect(_queue_layout)
	minimum_size_changed.connect(_queue_layout)
	_boost_strip.child_entered_tree.connect(_on_boost_added)
	for art: Control in _artworks:
		art.get_parent().minimum_size_changed.connect(_queue_layout)
	_queue_layout()


func _on_boost_added(_child: Node) -> void:
	_queue_layout()


## Keep authored minima where sufficient; guards measure the complete native display transform.
func _fit_touch_targets(density_dpi: int = 0) -> void:
	if density_dpi > 0:
		_density_override = density_dpi
	TouchTargetSizing.attach($BackButton, _density_override)
	for art: Control in _artworks:
		TouchTargetSizing.attach(art.get_parent().get_parent() as Button, _density_override)
	var rail: HBoxContainer = _boost_strip.get_node_or_null("Boosts") as HBoxContainer
	if rail == null:
		return
	if not rail.child_entered_tree.is_connected(_on_boost_added):
		rail.child_entered_tree.connect(_on_boost_added)
	for chip: Button in rail.get_children():
		TouchTargetSizing.attach(chip, _density_override)


func _queue_layout() -> void:
	if _pending or not is_inside_tree():
		return
	_pending = true
	_refresh_layout.call_deferred()


func _refresh_layout() -> void:
	_pending = false
	if not is_inside_tree() or is_queued_for_deletion():
		return
	_fit_touch_targets()
	var width: float = minf(_bounds.size.x, maximum_content_width)
	offset_left = -width * 0.5
	offset_right = width * 0.5
	var room: float = clampf((_bounds.size.y - height_range.x) / maxf(height_range.y - height_range.x, 1.0), 0.0, 1.0)
	_title.add_theme_font_size_override("font_size", roundi(lerpf(title_font_sizes.x, title_font_sizes.y, room)))
	add_theme_constant_override("separation", roundi(lerpf(section_separations.x, section_separations.y, room)))
	# Fit artwork by width as well as height; preserve its aspect on narrow inset screens.
	var art_width: float = maxf(art_widths.x, minf(roundf(lerpf(art_widths.x, art_widths.y, room)), width * 0.5 - TILE_WIDTH_INSET))
	var row_height: float = 0.0
	for art: Control in _artworks:
		art.custom_minimum_size = Vector2(art_width, art_width * ART_HEIGHT_RATIO)
		var content: VBoxContainer = art.get_parent() as VBoxContainer
		row_height = maxf(row_height, content.get_combined_minimum_size().y + TILE_VERTICAL_INSET)
	# The compact height is a target; measured localized minima may require a taller grid.
	_grid.custom_minimum_size.y = maxf(roundf(lerpf(grid_heights.x, grid_heights.y, room)), ceilf(row_height * 2.0))
	# Keep the compact group slightly above center instead of accumulating blank space above it.
	offset_top = roundf(maxf(0.0, _bounds.size.y - get_combined_minimum_size().y) * spare_height_top_share)
