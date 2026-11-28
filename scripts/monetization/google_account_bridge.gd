class_name GoogleAccountBridge
extends "res://scripts/monetization/account_backend.gd"

var _plugin: Object

## Returns false without instantiating JNI on non-Android platforms.
func is_native_available() -> bool:
	return OS.get_name() == "Android" and Engine.has_singleton("NoSpaceAccount")

## Hooks native events before process-local session initialization; does not start sign-in.
func initialize(request: int, generation: int) -> void:
	if not is_native_available():
		account_event.emit(request, generation, &"unavailable", "", "")
		return
	_plugin = Engine.get_singleton("NoSpaceAccount")
	if not _plugin.is_connected("account_event", _on_account_event):
		_plugin.connect("account_event", _on_account_event)
	_plugin.initialize(request, generation)

## The caller must originate from a deliberate user action.
func sign_in(request: int, generation: int) -> void:
	if _plugin != null:
		_plugin.signIn(request, generation)

## Native logout uses a new generation to fence uncancellable SDK operations.
func sign_out(request: int, generation: int) -> void:
	if _plugin != null:
		_plugin.signOut(request, generation)
	else:
		account_event.emit(request, generation, &"logged_out", "", "")

## Tokens are forwarded once by signal; they are not retained by this bridge.
func request_id_token(request: int, generation: int, force_refresh: bool) -> void:
	if _plugin != null:
		_plugin.requestIdToken(request, generation, force_refresh)

## SDK persistence belongs to native Firebase; disconnect only the Godot listener.
func shutdown() -> void:
	if _plugin != null and _plugin.is_connected("account_event", _on_account_event):
		_plugin.disconnect("account_event", _on_account_event)
	_plugin = null

func _on_account_event(request: int, generation: int, kind: String, uid: String, id_token: String) -> void:
	account_event.emit(request, generation, StringName(kind), uid, id_token)
