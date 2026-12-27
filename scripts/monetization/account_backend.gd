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

## Prepares a separate existing-account candidate without replacing the active identity.
func prepare_recovery(request: int, generation: int) -> void:
	account_event.emit(request, generation, &"unavailable", "", "")

## Selects only the previously prepared candidate after explicit user confirmation.
func confirm_recovery(request: int, generation: int) -> void:
	account_event.emit(request, generation, &"unavailable", "", "")

## Cancels selection and invalidates callbacks without erasing local journals.
func cancel_recovery(request: int, generation: int) -> void:
	account_event.emit(request, generation, &"cancelled", "", "")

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

## Identity-scoped Firebase proof is separate from the financial session token lane.
func request_identity_id_token(request: int, generation: int) -> void:
	account_event.emit(request, generation, &"unavailable", "", "")

## Disconnects engine listeners without erasing an accepted same-process session.
func shutdown() -> void:
	pass
