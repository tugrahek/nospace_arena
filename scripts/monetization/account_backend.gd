class_name AccountBackend
extends RefCounted

## Narrow account transport. Only Firebase ID tokens may appear in token events.
signal account_event(request: int, generation: int, kind: StringName, uid: String, id_token: String)

## Creates or restores metadata without credential UI or financial authorization.
func ensure_guest(request: int, generation: int) -> void:
	account_event.emit(request, generation, &"unavailable", "", "")

## Links Google to the existing identity; never switches accounts on collision.
func link_google(request: int, generation: int) -> void:
	account_event.emit(request, generation, &"unavailable", "", "")

## Restores metadata without showing sign-in UI.
func initialize(request: int, generation: int) -> void:
	account_event.emit(request, generation, &"unavailable", "", "")

## Starts an explicitly requested sign-in.
func sign_in(request: int, generation: int) -> void:
	account_event.emit(request, generation, &"unavailable", "", "")

## Clears the current native session and provider credential state.
func sign_out(request: int, generation: int) -> void:
	account_event.emit(request, generation, &"logged_out", "", "")

## Requests a transient Firebase token; refresh credentials never cross this boundary.
func request_id_token(request: int, generation: int, _force_refresh: bool) -> void:
	account_event.emit(request, generation, &"unavailable", "", "")

## Disconnects engine listeners without erasing an accepted same-process session.
func shutdown() -> void:
	pass
