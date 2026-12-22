extends GutTest

const Service = preload("res://scripts/autoload/AccountService.gd")
const ACCOUNT: PackedScene = preload("res://scenes/ui/SettingsAccount.tscn")

class RecoveryBackend:
	extends "res://scripts/monetization/account_backend.gd"
	var requests: Dictionary = {}
	var initial: int
	var prepares: Array[int] = []
	var confirms: Array[int] = []
	var cancels: Array[int] = []
	var links: int = 0
	func initialize(request: int, generation: int) -> void:
		initial = request
		requests[request] = generation
	func prepare_recovery(request: int, generation: int) -> void:
		prepares.append(request)
		requests[request] = generation
	func confirm_recovery(request: int, generation: int) -> void:
		confirms.append(request)
		requests[request] = generation
	func cancel_recovery(request: int, generation: int) -> void:
		cancels.append(request)
		requests[request] = generation
	func link_google(_request: int, _generation: int) -> void: links += 1
	func complete(request: int, kind: StringName, uid: String = "") -> void:
		account_event.emit(request, requests[request], kind, uid, "")

var service: Service
var backend: RecoveryBackend
var profile_before: Dictionary
var disk_before: String


func before_each() -> void:
	profile_before = Economy.get("_data").to_dict().duplicate(true)
	disk_before = FileAccess.get_sha256(Economy.get("_save_path"))
	service = Service.new()
	backend = RecoveryBackend.new()
	service.configure_backend(backend)
	add_child_autofree(service)
	watch_signals(service)


func after_each() -> void:
	assert_eq(Economy.get("_data").to_dict(), profile_before, "Identity never overwrites local progress or IAP state")
	assert_eq(FileAccess.get_sha256(Economy.get("_save_path")), disk_before)
	assert_eq(service.current_uid(), "", "Recovered identity is metadata, not financial authorization")
	assert_eq(service.request_id_token(), 0)
	assert_false(PurchaseService.REAL_PURCHASES_ENABLED)


func _guest() -> void:
	backend.complete(backend.initial, &"guest_ready", "guest-a")


func _prepare() -> int:
	var request: int = service.prepare_recovery()
	backend.complete(request, &"recovery_prepared", "owner-a")
	return request


func _panel() -> SettingsAccount:
	var panel: SettingsAccount = ACCOUNT.instantiate()
	panel.configure(service)
	add_child_autofree(panel)
	return panel


func test_offline_initialization_has_no_recovery_or_confirmation() -> void:
	assert_eq(backend.prepares.size(), 0)
	assert_eq(service.confirm_recovery(), 0)
	assert_false(service.recovery_prepared())
	var panel: SettingsAccount = _panel()
	assert_true(panel.get_node("RecoverButton").disabled)
	assert_false(panel.get_node("RecoveryChoice").visible)


func test_recovery_and_link_are_distinct_actions_with_no_automatic_switch() -> void:
	_guest()
	var panel: SettingsAccount = _panel()
	panel.get_node("RecoverButton").pressed.emit()
	assert_eq(backend.links, 0)
	assert_eq(backend.prepares.size(), 1)
	backend.complete(backend.prepares[0], &"recovery_prepared", "owner-a")
	assert_eq(service.identity_uid(), "guest-a")
	assert_true(panel.get_node("RecoveryChoice").visible)
	assert_eq(panel.get_node("RecoveryChoice/Explanation").text, tr("ACCOUNT_RECOVERY_CONFIRM"))
	assert_true(panel.get_node("LinkButton").disabled)
	assert_eq(backend.confirms.size(), 0)


func test_explicit_confirmation_alone_recovers_selected_uid_without_financial_session() -> void:
	_guest()
	_prepare()
	var panel: SettingsAccount = _panel()
	panel.get_node("RecoveryChoice/ConfirmButton").pressed.emit()
	assert_eq(backend.confirms.size(), 1)
	assert_eq(service.session_generation(), 3)
	assert_eq(service.cancel_recovery(), 0, "A confirmed commit must drain, not be cancelled by closing UI")
	backend.complete(backend.confirms[0], &"recovered_ready", "owner-a")
	assert_eq(service.identity_uid(), "owner-a")
	assert_true(service.is_identity_linked())
	assert_false(panel.get_node("RecoveryChoice").visible)
	assert_false(panel.get_node("RecoverButton").visible)


func test_cancel_before_confirmation_preserves_guest_and_ignores_late_prepare() -> void:
	_guest()
	var old_request: int = _prepare()
	backend.complete(service.cancel_recovery(), &"cancelled", "guest-a")
	backend.complete(old_request, &"recovery_prepared", "owner-a")
	assert_eq(service.identity_uid(), "guest-a")
	assert_false(service.recovery_prepared())
	assert_eq(service.confirm_recovery(), 0)
	assert_eq(backend.confirms.size(), 0)


func test_chooser_cancel_conflict_network_and_unknown_account_leave_guest_unchanged() -> void:
	_guest()
	for result: StringName in [&"cancelled", &"account_conflict", &"recovery_failed", &"recovery_not_found"]:
		backend.complete(service.prepare_recovery(), result, "guest-a")
		assert_eq(service.identity_uid(), "guest-a")
		assert_false(service.recovery_prepared())
		assert_false(service.identity_busy())
	assert_eq(backend.confirms.size(), 0)


func test_failed_confirmation_persistence_preserves_guest_and_requires_new_selection() -> void:
	_guest()
	_prepare()
	backend.complete(service.confirm_recovery(), &"storage_unavailable", "guest-a")
	assert_eq(service.identity_uid(), "guest-a")
	assert_eq(service.confirm_recovery(), 0)
	assert_eq(service.identity_status(), &"storage_unavailable")


func test_wrong_candidate_or_wrong_success_uid_cannot_replace_guest() -> void:
	_guest()
	backend.complete(service.prepare_recovery(), &"recovery_prepared", "../invalid")
	assert_eq(service.identity_status(), &"invalid_response")
	assert_eq(service.confirm_recovery(), 0)
	_prepare()
	backend.complete(service.confirm_recovery(), &"recovered_ready", "foreign-owner")
	assert_eq(service.identity_uid(), "guest-a")
	assert_false(service.is_identity_linked())
	assert_eq(service.identity_status(), &"invalid_response")


func test_old_success_after_logout_cannot_restore_identity_or_authority() -> void:
	_guest()
	_prepare()
	var confirm: int = service.confirm_recovery()
	service.sign_out()
	backend.complete(confirm, &"recovered_ready", "owner-a")
	assert_eq(service.identity_uid(), "")
	assert_false(service.is_identity_linked())


func test_restart_restores_native_metadata_but_never_restores_a_confirmation() -> void:
	_guest()
	_prepare()
	var restarted: Service = Service.new()
	var next_backend := RecoveryBackend.new()
	restarted.configure_backend(next_backend)
	add_child_autofree(restarted)
	next_backend.complete(next_backend.initial, &"guest_ready", "guest-a")
	assert_eq(restarted.confirm_recovery(), 0)
	assert_eq(restarted.identity_uid(), "guest-a")
	assert_false(restarted.recovery_prepared())
	var after_commit: Service = Service.new()
	var committed_backend := RecoveryBackend.new()
	after_commit.configure_backend(committed_backend)
	add_child_autofree(after_commit)
	committed_backend.complete(committed_backend.initial, &"linked_ready", "owner-a")
	assert_eq(after_commit.identity_uid(), "owner-a")
	assert_true(after_commit.is_identity_linked())
	assert_eq(after_commit.current_uid(), "")


func test_closing_settings_cancels_an_unconfirmed_choice() -> void:
	_guest()
	_prepare()
	var panel: SettingsAccount = _panel()
	panel.queue_free()
	await get_tree().process_frame
	assert_eq(backend.cancels.size(), 1)
	backend.complete(backend.cancels[0], &"cancelled", "guest-a")
	assert_eq(service.identity_uid(), "guest-a")


func test_closing_settings_after_confirmation_does_not_drop_accepted_result() -> void:
	_guest()
	_prepare()
	var panel: SettingsAccount = _panel()
	var request: int = service.confirm_recovery()
	panel.queue_free()
	await get_tree().process_frame
	assert_eq(backend.cancels.size(), 0)
	backend.complete(request, &"recovered_ready", "owner-a")
	assert_eq(service.identity_uid(), "owner-a")


func test_recovery_exhaustion_and_overlap_never_dispatch_untracked_work() -> void:
	_guest()
	var request: int = service.prepare_recovery()
	assert_eq(service.prepare_recovery(), 0)
	assert_eq(service.link_google(), 0)
	backend.complete(request, &"cancelled")
	service.set("_next_request", Service.MAX_ID)
	assert_eq(service.prepare_recovery(), 0)
	assert_eq(backend.prepares.size(), 1)


func test_recovery_copy_and_confirmation_fit_reference_viewports() -> void:
	_guest()
	_prepare()
	var saved_locale: String = TranslationServer.get_locale()
	for output: Vector2i in [Vector2i(360, 640), Vector2i(393, 852), Vector2i(720, 1280)]:
		for locale: String in ["en", "tr"]:
			TranslationServer.set_locale(locale)
			var settings: Control = _settings_for_output(output)
			var account: SettingsAccount = settings.get_node("SafeArea/Bounds/ContentScroll/Center/AccountRow")
			await wait_process_frames(4)
			var confirm: Button = account.get_node("RecoveryChoice/ConfirmButton")
			assert_gt(confirm.size.y, 95.0)
			assert_gte(confirm.size.x, confirm.get_minimum_size().x)
			settings._scroll.ensure_control_visible(confirm)
			await wait_process_frames(2)
			assert_true(settings._scroll.get_global_rect().encloses(confirm.get_global_rect()), "Confirmation remains reachable above the fixed footer")
			settings.hide()
	TranslationServer.set_locale(saved_locale)


func _settings_for_output(output: Vector2i) -> Control:
	var host := SubViewportContainer.new()
	host.size = Vector2(output)
	add_child_autofree(host)
	var viewport := SubViewport.new()
	viewport.size = output
	viewport.size_2d_override = Vector2i(720, ceili(720.0 * output.y / output.x))
	viewport.size_2d_override_stretch = true
	host.add_child(viewport)
	var settings: Control = load("res://scenes/ui/Settings.tscn").instantiate()
	var account: SettingsAccount = settings.get_node("SafeArea/Bounds/ContentScroll/Center/AccountRow")
	account.configure(service)
	viewport.add_child(settings)
	return settings
