extends GutTest

const Service = preload("res://scripts/autoload/AccountService.gd")
const ACCOUNT = preload("res://scenes/ui/SettingsAccount.tscn")
const MENU = preload("res://scenes/main/MainMenu.tscn")

class FakeIdentity:
	extends "res://scripts/monetization/account_backend.gd"
	var requests: Dictionary = {}
	var initial: int = 0
	var guest_requests: Array[int] = []
	var links: Array[int] = []
	var tokens: int = 0
	func initialize(request: int, generation: int) -> void:
		initial = request
		requests[request] = generation
	func ensure_guest(request: int, generation: int) -> void:
		guest_requests.append(request)
		requests[request] = generation
	func link_google(request: int, generation: int) -> void:
		links.append(request)
		requests[request] = generation
	func request_id_token(_request: int, _generation: int, _forced: bool) -> void:
		tokens += 1
	func complete(request: int, kind: StringName, uid: String = "") -> void:
		account_event.emit(request, requests[request], kind, uid, "")

var service: Service
var backend: FakeIdentity
var earned_before: int


func before_each() -> void:
	earned_before = Economy.balance()
	service = Service.new()
	service.guest_retry_delays = PackedFloat32Array([0.01, 0.01])
	backend = FakeIdentity.new()
	service.configure_backend(backend)
	add_child_autofree(service)
	watch_signals(service)


func after_each() -> void:
	assert_eq(Economy.balance(), earned_before)
	assert_false(PurchaseService.REAL_PURCHASES_ENABLED)
	assert_eq(service.current_uid(), "", "Identity metadata never authorizes finance")
	assert_eq(service.request_id_token(), 0)
	assert_eq(backend.tokens, 0)


func _guest() -> void:
	backend.complete(backend.initial, &"guest_ready", "guest-a")


func test_offline_startup_does_not_wait_for_auth_or_block_menu() -> void:
	var menu: Control = MENU.instantiate()
	add_child_autofree(menu)
	await get_tree().process_frame
	assert_true(menu.is_node_ready())
	assert_eq(service.identity_uid(), "")
	assert_eq(backend.links.size(), 0)
	backend.complete(backend.initial, &"initialized")
	await get_tree().process_frame
	assert_eq(backend.guest_requests.size(), 1)
	assert_true(menu.is_inside_tree(), "Pending network work cannot block local menu")


func test_background_retries_are_bounded_and_never_open_google_ui() -> void:
	backend.complete(backend.initial, &"initialized")
	await get_tree().process_frame
	for index: int in range(3):
		backend.complete(backend.guest_requests[index], &"identity_unavailable")
		await get_tree().create_timer(0.04).timeout
	assert_eq(backend.guest_requests.size(), 3)
	assert_eq(backend.links.size(), 0)
	assert_eq(service.identity_status(), &"identity_unavailable")
	service.retry_guest()
	assert_eq(backend.guest_requests.size(), 4)


func test_restart_metadata_preserves_uid_without_token_or_creation() -> void:
	_guest()
	assert_eq(service.identity_uid(), "guest-a")
	assert_false(service.is_identity_linked())
	await get_tree().process_frame
	assert_eq(backend.guest_requests.size(), 0)
	assert_signal_not_emitted(service, "id_token_received")


func test_link_success_keeps_uid_and_advances_generation() -> void:
	_guest()
	var request: int = service.link_google()
	assert_gt(request, 0)
	assert_eq(service.link_google(), 0)
	assert_eq(service.session_generation(), 2)
	backend.complete(request, &"linked_ready", "guest-a")
	assert_eq(service.identity_uid(), "guest-a")
	assert_true(service.is_identity_linked())
	assert_eq(service.link_google(), 0)


func test_collision_preserves_guest_and_shows_explanation_without_switch() -> void:
	_guest()
	var panel: SettingsAccount = ACCOUNT.instantiate()
	panel.configure(service)
	add_child_autofree(panel)
	panel.get_node("LinkButton").pressed.emit()
	backend.complete(backend.links[0], &"account_conflict", "guest-a")
	assert_eq(service.identity_uid(), "guest-a")
	assert_false(service.is_identity_linked())
	assert_eq(panel.get_node("Status").text, tr("ACCOUNT_CONFLICT"))
	assert_eq(panel.get_node("Recovery").text, tr("ACCOUNT_GUEST_RECOVERY"))
	assert_false(panel.get_node("LinkButton").disabled)
	assert_eq(backend.links.size(), 1)


func test_cancelled_link_can_retry_without_losing_guest() -> void:
	_guest()
	for result: StringName in [&"cancelled", &"link_failed", &"provider_unavailable"]:
		backend.complete(service.link_google(), result, "guest-a")
		assert_eq(service.identity_uid(), "guest-a")
		assert_false(service.identity_busy())


func test_wrong_uid_link_response_cannot_replace_guest() -> void:
	_guest()
	var request: int = service.link_google()
	backend.complete(request, &"linked_ready", "foreign-owner")
	assert_eq(service.identity_uid(), "guest-a")
	assert_false(service.is_identity_linked())
	assert_eq(service.identity_status(), &"invalid_response")
	assert_signal_emitted_with_parameters(service, "operation_completed", [request, &"link_google", &"invalid_response"])


func test_old_callbacks_are_dropped_after_link_and_logout() -> void:
	_guest()
	var old_request: int = service.link_google()
	backend.complete(old_request, &"account_conflict", "guest-a")
	var next_request: int = service.link_google()
	backend.complete(old_request, &"linked_ready", "foreign-owner")
	assert_true(service.identity_busy())
	service.sign_out()
	backend.complete(next_request, &"linked_ready", "guest-a")
	assert_eq(service.identity_uid(), "")
	assert_false(service.is_identity_linked())


func test_settings_offline_explanation_and_linked_state() -> void:
	var panel: SettingsAccount = ACCOUNT.instantiate()
	panel.configure(service)
	add_child_autofree(panel)
	assert_eq(panel.get_node("Status").text, tr("ACCOUNT_OFFLINE"))
	assert_true(panel.get_node("LinkButton").disabled)
	backend.complete(backend.initial, &"linked_ready", "guest-a")
	assert_eq(panel.get_node("Status").text, tr("ACCOUNT_LINKED"))
	assert_false(panel.get_node("LinkButton").visible)


func test_queued_startup_cannot_recreate_identity_after_explicit_logout() -> void:
	backend.complete(backend.initial, &"initialized")
	service.sign_out()
	await get_tree().process_frame
	assert_eq(backend.guest_requests.size(), 0)
	assert_eq(service.identity_uid(), "")


func test_guest_metadata_rejects_legacy_financial_sign_in() -> void:
	_guest()
	assert_eq(service.sign_in(), 0)
	assert_eq(backend.links.size(), 0)


func test_request_exhaustion_cannot_dispatch_an_untracked_link() -> void:
	_guest()
	service.set("_next_request", Service.MAX_ID)
	assert_eq(service.link_google(), 0)
	assert_eq(backend.links.size(), 0)
	assert_false(service.identity_busy())


func test_production_bridge_keeps_legacy_financial_sign_in_disabled() -> void:
	var bridge := GoogleAccountBridge.new()
	watch_signals(bridge)
	bridge.sign_in(7, 3)
	assert_signal_emitted_with_parameters(bridge, "account_event", [7, 3, &"sign_in_unavailable", "", ""])
