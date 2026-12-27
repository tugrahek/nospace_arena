class_name ProgressSyncPanel
extends VBoxContainer

## Optional campaign-only consent/preview UI; no financial or completion commands.
var coordinator: ProgressSyncCoordinator
@onready var _description: Label = $Description
@onready var _status: Label = $Status
@onready var _preview: Label = $Preview
@onready var _enable: Button = $Actions/Enable
@onready var _sync: Button = $Actions/Sync
@onready var _disable: Button = $Actions/Disable
@onready var _confirm: Button = $Actions/Confirm
@onready var _cancel: Button = $Actions/Cancel


func _ready() -> void:
	if coordinator == null: coordinator = AccountService.progress_sync()
	coordinator.changed.connect(_refresh)
	_enable.pressed.connect(coordinator.preview)
	_sync.pressed.connect(coordinator.sync_now)
	_disable.pressed.connect(coordinator.disable)
	_confirm.pressed.connect(coordinator.confirm)
	_cancel.pressed.connect(coordinator.cancel_preview)
	for button: Button in [_enable, _sync, _disable, _confirm, _cancel]: TouchTargetSizing.attach(button)
	_refresh()


func _exit_tree() -> void:
	if is_instance_valid(coordinator) and coordinator.changed.is_connected(_refresh): coordinator.changed.disconnect(_refresh)


func _notification(what: int) -> void:
	if what == NOTIFICATION_TRANSLATION_CHANGED and is_node_ready(): _refresh()


func _refresh() -> void:
	$Heading.text = tr("SYNC_HEADING")
	_description.text = tr("SYNC_DESCRIPTION")
	_status.text = tr("SYNC_STATUS_" + String(coordinator.presentation_status()).to_upper())
	var preview: Dictionary = coordinator.preview_stars()
	_preview.visible = not preview.is_empty()
	_preview.text = _preview_text(preview)
	_enable.text = tr("SYNC_ENABLE"); _sync.text = tr("SYNC_NOW"); _disable.text = tr("SYNC_DISABLE")
	_confirm.text = tr("SYNC_CONFIRM"); _cancel.text = tr("SYNC_CANCEL")
	_enable.visible = not coordinator.consented() and preview.is_empty()
	_sync.visible = coordinator.consented() and preview.is_empty()
	_disable.visible = coordinator.consented()
	_confirm.visible = not preview.is_empty(); _cancel.visible = not preview.is_empty()
	for button: Button in [_enable, _sync, _confirm]: button.disabled = not coordinator.can_sync()
	for button: Button in [_enable, _sync, _disable, _confirm, _cancel]: button.accessibility_name = button.text


func _preview_text(preview: Dictionary) -> String:
	if preview.is_empty(): return ""
	var rows: PackedStringArray = [tr("SYNC_PREVIEW_HEADER")]
	for level: LevelData in ContentCatalog.LEVELS:
		var id: String = String(level.id)
		if preview.merged.get(id, 0) == 0: continue
		rows.append(tr("SYNC_PREVIEW_ROW").format({"level": id,
			"local": preview.local.get(id, 0), "cloud": preview.cloud.get(id, 0), "merged": preview.merged.get(id, 0)}))
	return "\n".join(rows)
