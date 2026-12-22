class_name SettingsAccount
extends VBoxContainer

## Optional identity UI; gameplay and financial state are never controlled here.
const PALETTE: PaletteData = preload("res://config/palette.tres")
var _account: Node
@onready var _heading: Label = $Heading
@onready var _status: Label = $Status
@onready var _recovery: Label = $Recovery
@onready var _action: Button = $LinkButton
@onready var _recover: Button = $RecoverButton
@onready var _choice: VBoxContainer = $RecoveryChoice
@onready var _explanation: Label = $RecoveryChoice/Explanation
@onready var _confirm: Button = $RecoveryChoice/ConfirmButton
@onready var _cancel: Button = $CancelRecoveryButton


## Tests inject a metadata service before entering the tree.
func configure(account: Node) -> void:
	if not is_inside_tree(): _account = account


func _ready() -> void:
	if _account == null: _account = AccountService
	_account.identity_changed.connect(_refresh)
	_action.pressed.connect(_on_action)
	_recover.pressed.connect(_account.prepare_recovery)
	_confirm.pressed.connect(_account.confirm_recovery)
	_cancel.pressed.connect(_account.cancel_recovery)
	for button: Button in [_action, _recover, _confirm, _cancel]: TouchTargetSizing.attach(button)
	_status.add_theme_color_override("font_color", PALETTE.text_secondary)
	_recovery.add_theme_color_override("font_color", PALETTE.text_secondary)
	_explanation.add_theme_color_override("font_color", PALETTE.text_secondary)
	_refresh()


func _exit_tree() -> void:
	if is_instance_valid(_account) and _account.recovery_cancellable(): _account.cancel_recovery()
	if is_instance_valid(_account) and _account.identity_changed.is_connected(_refresh):
		_account.identity_changed.disconnect(_refresh)


func _notification(what: int) -> void:
	if what == NOTIFICATION_TRANSLATION_CHANGED and is_node_ready(): _refresh()


func _refresh() -> void:
	_heading.text = tr("SETTINGS_ACCOUNT")
	var status: StringName = _account.identity_status()
	var linked: bool = _account.is_identity_linked()
	var has_identity: bool = not _account.identity_uid().is_empty()
	var key: String = "ACCOUNT_LINKED" if linked else "ACCOUNT_GUEST"
	if status == &"account_conflict": key = "ACCOUNT_CONFLICT"
	elif status == &"linking": key = "ACCOUNT_LINKING"
	elif status in [&"recovering", &"recovery_confirmation"]: key = "ACCOUNT_RECOVERY_SELECTING"
	elif status == &"recovery_not_found": key = "ACCOUNT_RECOVERY_NOT_FOUND"
	elif status in [&"recovery_failed", &"storage_unavailable"]: key = "ACCOUNT_RECOVERY_FAILED"
	elif status == &"connecting" or not has_identity: key = "ACCOUNT_OFFLINE"
	elif status not in [&"guest_ready", &"linked_ready"]: key = "ACCOUNT_LINK_FAILED"
	_status.text = tr(key)
	_recovery.text = tr("ACCOUNT_LINKED_NOTE" if linked else "ACCOUNT_GUEST_RECOVERY")
	_action.text = tr("ACCOUNT_LINK_GOOGLE" if has_identity else "ACCOUNT_RETRY")
	_action.visible = not linked
	_action.disabled = _account.identity_busy() or _account.recovery_prepared() or not _account.is_available()
	_action.accessibility_name = _action.text
	_refresh_recovery(linked)


func _refresh_recovery(linked: bool) -> void:
	var prepared: bool = _account.recovery_prepared()
	_recover.text = tr("ACCOUNT_RECOVER_EXISTING")
	_recover.visible = not linked and not prepared
	_recover.disabled = _account.identity_busy() or not _account.is_available()
	_choice.visible = prepared
	_explanation.text = tr("ACCOUNT_RECOVERY_CONFIRM")
	_confirm.text = tr("ACCOUNT_RECOVERY_CONFIRM_ACTION")
	_confirm.disabled = _account.identity_busy()
	_cancel.text = tr("ACCOUNT_RECOVERY_CANCEL")
	_cancel.visible = _account.recovery_cancellable() or prepared
	_cancel.disabled = not _account.recovery_cancellable()
	for button: Button in [_recover, _confirm, _cancel]: button.accessibility_name = button.text


func _on_action() -> void:
	if _account.identity_uid().is_empty(): _account.retry_guest()
	else: _account.link_google()
