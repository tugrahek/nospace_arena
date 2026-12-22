class_name SettingsAccount
extends VBoxContainer

## Optional identity UI; gameplay and financial state are never controlled here.
const PALETTE: PaletteData = preload("res://config/palette.tres")
var _account: Node
@onready var _heading: Label = $Heading
@onready var _status: Label = $Status
@onready var _recovery: Label = $Recovery
@onready var _action: Button = $LinkButton


## Tests inject a metadata service before entering the tree.
func configure(account: Node) -> void:
	if not is_inside_tree(): _account = account


func _ready() -> void:
	if _account == null: _account = AccountService
	_account.identity_changed.connect(_refresh)
	_action.pressed.connect(_on_action)
	TouchTargetSizing.attach(_action)
	_status.add_theme_color_override("font_color", PALETTE.text_secondary)
	_recovery.add_theme_color_override("font_color", PALETTE.text_secondary)
	_refresh()


func _exit_tree() -> void:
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
	elif status == &"connecting" or not has_identity: key = "ACCOUNT_OFFLINE"
	elif status not in [&"guest_ready", &"linked_ready"]: key = "ACCOUNT_LINK_FAILED"
	_status.text = tr(key)
	_recovery.text = tr("ACCOUNT_LINKED_NOTE" if linked else "ACCOUNT_GUEST_RECOVERY")
	_action.text = tr("ACCOUNT_LINK_GOOGLE" if has_identity else "ACCOUNT_RETRY")
	_action.visible = not linked
	_action.disabled = _account.identity_busy() or not _account.is_available()
	_action.accessibility_name = _action.text


func _on_action() -> void:
	if _account.identity_uid().is_empty(): _account.retry_guest()
	else: _account.link_google()
