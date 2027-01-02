extends MarginContainer
const Session = preload("session.gd")
var session: Session
var status: Label

func _ready() -> void:
	session = Session.new()
	add_child(session)
	add_theme_constant_override("margin_left", 24)
	add_theme_constant_override("margin_right", 24)
	add_theme_constant_override("margin_top", 48)
	var column: VBoxContainer = VBoxContainer.new()
	column.add_theme_constant_override("separation", 16)
	add_child(column)
	status = Label.new()
	status.text = "P3 LOCAL / synthetic accounts\nHTTPS via USB adb reverse\nNo purchases or cloud access"
	status.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	column.add_child(status)
	_button(column, "Account A", func() -> void: session.switch_account("alpha"); status.text = "Account A selected")
	_button(column, "Account B", func() -> void: session.switch_account("beta"); status.text = "Account B selected")
	_button(column, "Read account binding", func() -> void: session.api.account_binding())
	_button(column, "Read wallet", func() -> void: session.api.paid_wallet())
	_button(column, "Exercise token refresh", _refresh)
	_button(column, "Sign out", func() -> void: session.account.sign_out(); status.text = "Signed out")
	_button(column, "Play offline", func() -> void: get_tree().change_scene_to_file("res://scenes/main/MainMenu.tscn"))
	if session.api != null: session.api.request_completed.connect(_completed)

func _button(column: VBoxContainer, text: String, action: Callable) -> void:
	var button: Button = Button.new()
	button.text = text
	button.custom_minimum_size.y = 64
	button.pressed.connect(action)
	column.add_child(button)

func _refresh() -> void:
	session.identity.expire_next = true
	session.api.paid_wallet()

func _completed(_request: int, _uid: String, _generation: int, operation: StringName, result: StringName, _data: Dictionary) -> void:
	status.text = "%s: %s\nForced refreshes: %d" % [operation, result, session.identity.refresh_count]
