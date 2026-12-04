class_name HUD
extends CanvasLayer

## Heads-up display: lives, score, capture %, and combo during play.
## ResultPanel (win / lose) appears at run end with a retry button.

signal retry_pressed()
signal menu_pressed()
signal next_pressed()  # Campaign: advance to the next level from the win screen
signal missions_changed(missions: Array)

## Scale the score label punches to on each capture, then settles back to 1.0 (@export feel).
@export var score_punch: float = 1.3
# Feel-pass knobs (visual only):
@export var near_target_ratio: float = 0.9   # percent label turns accent + pulses past this share of the target
@export var result_pop_time: float = 0.2     # result panel scale-in duration
@export var star_stagger: float = 0.15       # delay between campaign star reveals
@export var star_punch: float = 1.5          # stars label scale punch per revealed star
# Combo escalation (feel P1-12, visual only): bigger chains punch harder and warm accent -> gold.
@export var combo_punch_base: float = 1.25   # combo label punch at x2
@export var combo_punch_step: float = 0.12   # extra punch per multiplier above x2
@export var combo_punch_max: float = 1.8     # punch ceiling
@export var combo_heat_start: int = 3        # multiplier where the gold shift begins
@export var combo_heat_full: int = 5         # multiplier that is fully gold

const PALETTE: PaletteData = preload("res://config/palette.tres")
const MAX_RESULTS_WIDTH: float = 720.0
const TouchTargets = preload("res://scripts/ui/touch_target_sizing.gd")
const PAUSE_RESERVE: float = 100.0
const PAUSE_EDGE_AND_GAP: float = 32.0
const BONUS_VIDEO_HEIGHT: float = 48.0

var _score_tween: Tween = null
var _target: float = 75.0                    # stage/level capture target (display only)
var _last_percent: float = 0.0               # latest real capture percent for the result motif
var _percent_tween: Tween = null
var _near_target_hot: bool = false
var _combo_tween: Tween = null
var _last_combo: int = 0                     # punch only when the chain actually grows
var _displayed_score: int = 0
var _displayed_combo: int = 0
var _daily_active: bool = false
var _daily_seed: int = 0
var _best_score: int = -1
var _currency_balance: int = 0
var _pause_density_override: int = 0
@onready var _pause_authored_padding: Vector4i = $TopSafeArea.content_padding

@onready var _hearts: HeartsHud = $TopSafeArea/InfoStack/TopBar/Hearts
@onready var _stage_banner: Label = $StageBanner
@onready var _score_label: Label = $TopSafeArea/InfoStack/TopBar/ScoreLabel
@onready var _percent_label: Label = $TopSafeArea/InfoStack/TopBar/PercentLabel
@onready var _combo_label: Label = $TopSafeArea/InfoStack/ActivityRow/ComboLabel
@onready var _daily_label: Label = $TopSafeArea/InfoStack/MetaRow/DailyLabel
@onready var _best_label: Label = $TopSafeArea/InfoStack/MetaRow/BestLabel
@onready var _currency_label: Label = $CoinSafeArea/Bounds/CurrencyLabel
@onready var _mission_status: HBoxContainer = $TopSafeArea/InfoStack/ActivityRow/MissionStatus
@onready var _mission_count: Label = $TopSafeArea/InfoStack/ActivityRow/MissionStatus/Count
@onready var _result_panel: Control = $ResultPanel
@onready var _result_bounds: Control = $ResultPanel/SafeArea/Bounds
@onready var _result_content: VBoxContainer = $ResultPanel/SafeArea/Bounds/VBox
@onready var _result_title: Label = $ResultPanel/SafeArea/Bounds/VBox/TitleLabel
@onready var _result_art: Control = $ResultPanel/SafeArea/Bounds/VBox/ResultArt
@onready var _result_score_caption: Label = $ResultPanel/SafeArea/Bounds/VBox/ScoreCaption
@onready var _result_score: Label = $ResultPanel/SafeArea/Bounds/VBox/ResultScore
@onready var _stage_reached_label: Label = $ResultPanel/SafeArea/Bounds/VBox/StageReachedLabel
@onready var _result_progress: Label = $ResultPanel/SafeArea/Bounds/VBox/ProgressLabel
@onready var _stars_label: Label = $ResultPanel/SafeArea/Bounds/VBox/StarsLabel
@onready var _new_best_label: Label = $ResultPanel/SafeArea/Bounds/VBox/NewBestLabel
@onready var _next_button: Button = $ResultPanel/SafeArea/Bounds/VBox/NextButton
@onready var _retry_button: Button = $ResultPanel/SafeArea/Bounds/VBox/ButtonRow/RetryButton
@onready var _menu_button: Button = $ResultPanel/SafeArea/Bounds/VBox/ButtonRow/MenuButton
@onready var _bonus_video: Control = $ResultPanel/SafeArea/Bounds/VBox/RewardedBonusButton/Content/VideoIcon


func _ready() -> void:
	_bonus_video.size_flags_vertical = Control.SIZE_SHRINK_CENTER
	_bonus_video.custom_minimum_size.y = BONUS_VIDEO_HEIGHT
	get_viewport().size_changed.connect(_fit_pause_touch_space)
	_fit_pause_touch_space.call_deferred()
	for button: Button in [_next_button, _retry_button, _menu_button, $ResultPanel/SafeArea/Bounds/VBox/RewardedBonusButton]:
		TouchTargets.attach(button)
	_result_bounds.resized.connect(_layout_results_content)
	_layout_results_content.call_deferred()
	GameState.game_started.connect(_on_game_started)
	GameState.life_lost.connect(_on_life_lost)
	GameState.score_changed.connect(_on_score_changed)
	GameState.game_over.connect(_on_game_over)
	GameState.run_won.connect(_on_run_won)
	Economy.currency_changed.connect(_on_currency_changed)
	_on_currency_changed(Economy.balance())  # seed the coins readout
	_result_panel.visible = false
	_combo_label.visible = false
	_daily_label.visible = false
	_best_label.visible = false
	_retry_button.text = tr("RESULT_RETRY")
	_menu_button.text = tr("RESULT_MENU")
	_next_button.text = tr("RESULT_NEXT")
	_new_best_label.text = tr("RESULT_NEW_BEST")
	_result_score_caption.text = tr("HUD_SCORE")
	_retry_button.pressed.connect(func() -> void: retry_pressed.emit())
	_menu_button.pressed.connect(func() -> void: menu_pressed.emit())
	_next_button.pressed.connect(func() -> void: next_pressed.emit())


## Refreshes labels assigned in code after the active locale changes.
func _notification(what: int) -> void:
	if what == NOTIFICATION_TRANSLATION_CHANGED and is_node_ready():
		_refresh_localized_text()
		_fit_pause_touch_space.call_deferred()
	if what in [NOTIFICATION_APPLICATION_RESUMED, NOTIFICATION_APPLICATION_FOCUS_IN] and is_node_ready():
		_fit_pause_touch_space.call_deferred()


func _refresh_localized_text() -> void:
	_render_score_text()
	set_daily(_daily_active, _daily_seed)
	set_best(_best_score)
	_on_currency_changed(_currency_balance)
	_result_score_caption.text = tr("HUD_SCORE")


## Reserve the enlarged Pause hit area without changing the arena or camera.
func _fit_pause_touch_space(density_dpi: int = 0) -> void:
	if density_dpi > 0:
		_pause_density_override = density_dpi
	var dpi: int = _pause_density_override if _pause_density_override > 0 else TouchTargets.android_density_dpi()
	var safe: SafeAreaMargin = $TopSafeArea
	var reserve: int = ceili(PAUSE_RESERVE)
	if dpi > 0:
		reserve = ceili(maxf(PAUSE_RESERVE, TouchTargets.minimum_ui_size(safe, dpi).x + PAUSE_EDGE_AND_GAP))
	var padding: Vector4i = _pause_authored_padding
	if safe.is_layout_rtl():
		padding = Vector4i(reserve, padding.y, padding.x, padding.w)
	else:
		padding.z = reserve
	safe.content_padding = padding


## Centers result content in the safe area and caps its width on large screens.
func _layout_results_content() -> void:
	if not is_inside_tree():
		return
	var width: float = minf(_result_bounds.size.x, MAX_RESULTS_WIDTH)
	_result_content.offset_left = -width * 0.5
	_result_content.offset_right = width * 0.5


## Enables the optional ad offer only after the game's run-end bookkeeping is complete.
func finalize_result_rewards() -> void:
	$ResultPanel/SafeArea/Bounds/VBox/RewardedBonusButton.present()


## Shows/hides the daily-mode badge.
func set_daily(active: bool, seed: int) -> void:
	_daily_active = active
	_daily_seed = seed
	if active:
		_daily_label.text = tr("HUD_DAILY_VALUE") % DailySeed.date_string(seed)
	_daily_label.visible = active


## Shows today's best score (daily only). score < 0 hides it.
func set_best(score: int) -> void:
	_best_score = score
	if score >= 0:
		_best_label.text = tr("HUD_BEST_VALUE") % score
		_best_label.visible = true
	else:
		_best_label.visible = false


## Called by game.gd after start_run to seed the initial display.
func setup(lives: int) -> void:
	_hearts.set_max(lives)
	_displayed_score = 0
	_displayed_combo = 0
	_render_score_text()
	_percent_label.text = "0%"
	_last_percent = 0.0
	_combo_label.visible = false
	_result_panel.visible = false
	_stars_label.visible = false
	_new_best_label.visible = false
	_next_button.visible = false
	_stage_reached_label.visible = false
	_result_progress.visible = false
	_retry_button.theme_type_variation = &"Secondary"
	_result_art.set_result(_last_percent, _target, false)
	_stage_banner.visible = false


## The capture target for the current stage/level — shown next to the live percent so the
## goal is always on screen ("62 / 75%"). Called by game.gd whenever a stage/level starts.
func set_target(target: float) -> void:
	_target = target
	_near_target_hot = false
	_percent_label.remove_theme_color_override("font_color")


func update_percent(percent: float) -> void:
	_last_percent = percent
	_percent_label.text = "%.0f / %.0f%%" % [percent, _target]
	# Closing in on the goal: accent color + a small pulse per update (tension cue).
	var hot: bool = _target > 0.0 and percent >= _target * near_target_ratio
	if hot:
		_percent_label.add_theme_color_override("font_color", PALETTE.accent)
		if _percent_tween != null and _percent_tween.is_running():
			_percent_tween.kill()
		_percent_label.pivot_offset = _percent_label.size * 0.5
		_percent_label.scale = Vector2.ONE * 1.15
		_percent_tween = _percent_label.create_tween()
		_percent_tween.tween_property(_percent_label, "scale", Vector2.ONE, 0.16) \
			.set_trans(Tween.TRANS_BACK).set_ease(Tween.EASE_OUT)
	elif _near_target_hot:
		_percent_label.remove_theme_color_override("font_color")
	_near_target_hot = hot


## Stage-clear flourish (Level-Endless): "Stage N" banner scales in, holds, then fades out.
func show_stage_banner(stage_number: int) -> void:
	_stage_banner.text = tr("HUD_STAGE") % stage_number
	_stage_banner.visible = true
	_stage_banner.pivot_offset = _stage_banner.size * 0.5
	_stage_banner.scale = Vector2(0.6, 0.6)
	_stage_banner.modulate.a = 0.0
	var t: Tween = create_tween()
	t.tween_property(_stage_banner, "scale", Vector2.ONE, 0.22).set_trans(Tween.TRANS_BACK).set_ease(Tween.EASE_OUT)
	t.parallel().tween_property(_stage_banner, "modulate:a", 1.0, 0.18)
	t.tween_interval(0.45)
	t.tween_property(_stage_banner, "modulate:a", 0.0, 0.3)
	t.tween_callback(func() -> void: _stage_banner.visible = false)


func _on_game_started() -> void:
	_result_panel.visible = false
	_combo_label.visible = false


func _on_life_lost(remaining: int) -> void:
	_hearts.set_current(remaining)  # lost heart fades to a dim slot (+ punch)


func _on_score_changed(score: int, combo: int) -> void:
	_displayed_score = score
	_displayed_combo = combo
	_render_score_text()
	_punch_score()
	if combo > 0:
		if combo > _last_combo:
			_punch_combo(combo + 1)
	else:
		_combo_label.visible = false
	_last_combo = combo


func _render_score_text() -> void:
	_score_label.text = tr("HUD_SCORE_VALUE") % _displayed_score
	_combo_label.visible = _displayed_combo > 0
	if _combo_label.visible:
		_combo_label.text = tr("HUD_COMBO_VALUE") % (_displayed_combo + 1)


## Combo escalation: punch grows with the multiplier and the label warms accent -> gold from
## combo_heat_start. Visual only (the multiplier itself comes from ScoreKeeper).
func _punch_combo(mult: int) -> void:
	var heat: float = JuiceMath.combo_heat(mult, combo_heat_start, combo_heat_full)
	_combo_label.add_theme_color_override("font_color", PALETTE.accent.lerp(PALETTE.coin, heat))
	if _combo_tween != null and _combo_tween.is_running():
		_combo_tween.kill()
	_combo_label.pivot_offset = _combo_label.size * 0.5
	_combo_label.scale = Vector2.ONE * JuiceMath.combo_punch(mult, combo_punch_base, combo_punch_step, combo_punch_max)
	_combo_tween = _combo_label.create_tween()
	_combo_tween.tween_property(_combo_label, "scale", Vector2.ONE, 0.2) \
		.set_trans(Tween.TRANS_BACK).set_ease(Tween.EASE_OUT)


## A quick scale punch on the score label (settles back to 1.0). Pivot is re-centered each
## time because the label resizes as the score grows.
func _punch_score() -> void:
	if _score_tween != null and _score_tween.is_running():
		_score_tween.kill()
	_score_label.pivot_offset = _score_label.size * 0.5
	_score_label.scale = Vector2.ONE * score_punch
	_score_tween = _score_label.create_tween()
	_score_tween.tween_property(_score_label, "scale", Vector2.ONE, 0.18) \
		.set_trans(Tween.TRANS_BACK).set_ease(Tween.EASE_OUT)


func _on_game_over(final_score: int) -> void:
	_result_title.text = tr("RESULT_LOSE")
	_result_title.add_theme_color_override("font_color", Color(1.0, 0.45, 0.45, 1.0))  # danger (soft)
	_show_result_data(final_score, false)
	_next_button.visible = false
	_retry_button.theme_type_variation = &"HeroButton"
	_show_result_panel()


func _on_run_won(final_score: int) -> void:
	_result_title.text = tr("RESULT_WIN")
	_result_title.add_theme_color_override("font_color", Color(0.4, 1.0, 0.55, 1.0))  # success
	_show_result_data(final_score, true)
	_retry_button.theme_type_variation = &"HeroButton" if not _next_button.visible else &"Secondary"
	_show_result_panel()


## Binds only real run values to the compact result presentation.
func _show_result_data(final_score: int, did_win: bool) -> void:
	_result_score_caption.text = tr("HUD_SCORE")
	_result_score.text = str(final_score)
	_result_progress.visible = _target > 0.0
	if _result_progress.visible:
		_result_progress.text = "%.0f / %.0f%%" % [_last_percent, _target]
	_result_art.set_result(_last_percent, _target, did_win)


## Shows the reached stage for the Endless run only.
func show_endless_stage_reached(stage_number: int) -> void:
	_stage_reached_label.text = tr("RESULT_STAGE_REACHED") % maxi(stage_number, 1)
	_stage_reached_label.visible = true


## Result entrance: quick scale-in + fade instead of popping into existence.
func _show_result_panel() -> void:
	_result_panel.visible = true
	_result_panel.pivot_offset = _result_panel.size * 0.5
	_result_panel.scale = Vector2.ONE * 0.9
	_result_panel.modulate.a = 0.0
	var t: Tween = _result_panel.create_tween().set_parallel(true)
	t.tween_property(_result_panel, "scale", Vector2.ONE, result_pop_time) \
		.set_trans(Tween.TRANS_BACK).set_ease(Tween.EASE_OUT)
	t.tween_property(_result_panel, "modulate:a", 1.0, result_pop_time * 0.75)


## Campaign win: reveal the earned stars ONE BY ONE (staggered punch + sfx hook), then pop the
## "new best" tag last. Called by game.gd after recording the result. Visual only.
func show_campaign_stars(stars: int, improved: bool, has_next: bool) -> void:
	var s: int = clampi(stars, 0, 3)
	_stars_label.visible = true
	_stars_label.text = ""
	_new_best_label.visible = false
	_next_button.visible = has_next
	_retry_button.theme_type_variation = &"Secondary" if has_next else &"HeroButton"
	var t: Tween = _stars_label.create_tween()
	for i in 3:
		t.tween_interval(star_stagger)
		t.tween_callback(_reveal_star.bind(i, s))
	if improved:
		t.tween_interval(star_stagger)
		t.tween_callback(_pop_new_best)


func _reveal_star(index: int, filled: int) -> void:
	var shown: int = index + 1
	_stars_label.text = "★".repeat(mini(shown, filled)) + "☆".repeat(maxi(shown - filled, 0))
	if index < filled:
		AudioManager.play_sfx("star")  # hook — silent until an asset is bound
		_stars_label.pivot_offset = _stars_label.size * 0.5
		_stars_label.scale = Vector2.ONE * star_punch
		var t: Tween = _stars_label.create_tween()
		t.tween_property(_stars_label, "scale", Vector2.ONE, 0.16) \
			.set_trans(Tween.TRANS_BACK).set_ease(Tween.EASE_OUT)


func _pop_new_best() -> void:
	_new_best_label.visible = true
	_new_best_label.pivot_offset = _new_best_label.size * 0.5
	_new_best_label.scale = Vector2.ONE * 1.3
	var t: Tween = _new_best_label.create_tween()
	t.tween_property(_new_best_label, "scale", Vector2.ONE, 0.18) \
		.set_trans(Tween.TRANS_BACK).set_ease(Tween.EASE_OUT)


## In-run coins readout (full economy UI lives in the menu/store screens).
func _on_currency_changed(balance: int) -> void:
	_currency_balance = balance
	_currency_label.text = tr("HUD_CURRENCY_VALUE") % balance


## Compact mission count on the HUD; full run details belong to the pause view.
func show_missions(missions: Array) -> void:
	var completed: int = 0
	for m in missions:
		if m.is_complete():
			completed += 1
	_mission_status.visible = not missions.is_empty()
	_mission_count.text = "%d/%d" % [completed, missions.size()]
	missions_changed.emit(missions)
