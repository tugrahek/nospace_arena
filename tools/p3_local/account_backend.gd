extends "res://scripts/monetization/account_backend.gd"
## Synthetic identity adapter for the isolated local integration build only.
var selected: String = "alpha"
var expire_next: bool = false
var refresh_count: int = 0

func initialize(request: int, generation: int) -> void:
	account_event.emit(request, generation, &"initialized", "p3-local-" + selected, "")

func sign_in(request: int, generation: int) -> void:
	account_event.emit(request, generation, &"signed_in", "p3-local-" + selected, "")

func sign_out(request: int, generation: int) -> void:
	account_event.emit(request, generation, &"logged_out", "", "")

func request_id_token(request: int, generation: int, force_refresh: bool) -> void:
	if force_refresh: refresh_count += 1
	var token: String = "p3-local-" + selected + "-token"
	if expire_next and not force_refresh: token = "p3-local-expired-token"
	expire_next = false
	account_event.emit(request, generation, &"token_received", "p3-local-" + selected, token)
