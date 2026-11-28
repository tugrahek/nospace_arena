extends GutTest

const Service = preload("res://scripts/autoload/AccountService.gd")
const Noop = preload("res://scripts/monetization/noop_account_backend.gd")
const Google = preload("res://scripts/monetization/google_account_bridge.gd")

class FakeAccount:
	extends "res://scripts/monetization/account_backend.gd"
	var requests: Dictionary = {}
	var sign_ins: int = 0
	var first_request: int = 0
	func initialize(request: int, generation: int) -> void:
		first_request = request
		requests[request] = {"generation": generation, "operation": &"initialize"}
	func sign_in(request: int, generation: int) -> void:
		sign_ins += 1
		requests[request] = {"generation": generation, "operation": &"sign_in"}
	func sign_out(request: int, generation: int) -> void:
		requests[request] = {"generation": generation, "operation": &"sign_out"}
	func request_id_token(request: int, generation: int, forced: bool) -> void:
		requests[request] = {"generation": generation, "operation": &"token", "forced": forced}
	func complete(request: int, kind: StringName, uid: String = "", token: String = "") -> void:
		account_event.emit(request, requests[request]["generation"], kind, uid, token)

var _service: Service
var _fake: FakeAccount
var _earned_before: int


func before_each() -> void:
	_earned_before = Economy.balance()
	_service = Service.new()
	_fake = FakeAccount.new()
	assert_true(_service.configure_backend(_fake))
	add_child_autofree(_service)
	watch_signals(_service)


func after_each() -> void:
	assert_eq(Economy.balance(), _earned_before, "Auth must not mutate local earned currency")
	assert_false(PurchaseService.REAL_PURCHASES_ENABLED)


func _initialize(uid: String = "") -> void:
	_fake.complete(_fake.first_request, &"initialized", uid)


func _sign_in() -> void:
	_initialize()
	_fake.complete(_service.sign_in(), &"signed_in", "owner-a")


func test_initialization_never_prompts_for_sign_in() -> void:
	assert_eq(_fake.sign_ins, 0)
	assert_eq(_service.sign_in(), 0)
	_initialize()
	assert_true(_service.is_available())
	assert_eq(_fake.sign_ins, 0)
	assert_eq(_service.current_uid(), "")


func test_desktop_autoload_and_noop_are_safe() -> void:
	var service: Service = Service.new()
	assert_true(service.configure_backend(Noop.new()))
	add_child_autofree(service)
	assert_false(service.is_available())
	assert_eq(service.sign_in(), 0)
	assert_eq(service.request_id_token(), 0)
	assert_gt(service.sign_out(), 0)
	assert_eq(service.current_uid(), "")
	if OS.get_name() != "Android":
		assert_false(AccountService.is_available())
		assert_false(Google.new().is_native_available())


func test_missing_configuration_is_unavailable_not_fake_session() -> void:
	_fake.complete(_fake.first_request, &"unavailable")
	assert_false(_service.is_available())
	assert_eq(_service.current_uid(), "")
	assert_eq(_service.sign_in(), 0)
	assert_eq(_fake.sign_ins, 0)


func test_same_process_session_reattachment_is_metadata_only() -> void:
	_initialize("restored-owner")
	assert_eq(_service.current_uid(), "restored-owner")
	assert_eq(_fake.sign_ins, 0)
	assert_signal_not_emitted(_service, "id_token_received")


func test_successful_and_concurrent_sign_in() -> void:
	_initialize()
	var request: int = _service.sign_in()
	assert_gt(request, 0)
	assert_eq(_service.sign_in(), 0)
	assert_eq(_fake.sign_ins, 1)
	_fake.complete(request, &"signed_in", "owner-a")
	assert_eq(_service.current_uid(), "owner-a")
	assert_eq(_service.sign_in(), 0)


func test_cancelled_and_unavailable_provider_can_retry() -> void:
	_initialize()
	for failure: StringName in [&"cancelled", &"provider_unavailable", &"sign_in_unavailable"]:
		var request: int = _service.sign_in()
		_fake.complete(request, failure)
		assert_eq(_service.current_uid(), "")
	assert_eq(_fake.sign_ins, 3)


func test_token_retrieval_force_refresh_and_offline_failure() -> void:
	_sign_in()
	var request: int = _service.request_id_token(true)
	assert_true(_fake.requests[request]["forced"])
	_fake.complete(request, &"token_received", "owner-a", "synthetic-Firebase-token")
	assert_signal_emitted_with_parameters(_service, "id_token_received",
		[request, "owner-a", 1, "synthetic-Firebase-token"])
	request = _service.request_id_token(false)
	assert_false(_fake.requests[request]["forced"])
	_fake.complete(request, &"token_unavailable")
	assert_eq(_service.current_uid(), "owner-a", "Network failure must not fabricate another session")


func test_logout_fences_pending_sign_in() -> void:
	_initialize()
	var request: int = _service.sign_in()
	var logout: int = _service.sign_out()
	assert_eq(_service.current_uid(), "")
	assert_eq(_service.session_generation(), 2)
	_fake.complete(request, &"signed_in", "late-owner")
	assert_eq(_service.current_uid(), "")
	_fake.complete(logout, &"logged_out")


func test_logout_drops_pending_token_and_unknown_callbacks() -> void:
	_sign_in()
	var request: int = _service.request_id_token()
	_service.sign_out()
	_fake.complete(request, &"token_received", "owner-a", "old-secret")
	_fake.account_event.emit(999, 2, &"token_received", "owner-a", "unknown-secret")
	assert_signal_not_emitted(_service, "id_token_received")


func test_account_switch_does_not_leak_previous_token() -> void:
	_sign_in()
	var old: int = _service.request_id_token()
	_fake.complete(_service.sign_out(), &"logged_out")
	_fake.complete(_service.sign_in(), &"signed_in", "owner-b")
	_fake.complete(old, &"token_received", "owner-a", "old-secret")
	assert_eq(_service.current_uid(), "owner-b")
	assert_signal_not_emitted(_service, "id_token_received")


func test_malformed_uid_and_wrong_operation_cannot_authenticate() -> void:
	_initialize()
	var request: int = _service.sign_in()
	_fake.complete(request, &"token_received", "owner-a", "wrong-operation")
	assert_eq(_service.current_uid(), "")
	_fake.complete(request, &"signed_in", "unsafe/owner")
	assert_eq(_service.current_uid(), "")
	assert_signal_not_emitted(_service, "id_token_received")


func test_token_for_wrong_owner_is_rejected() -> void:
	_sign_in()
	_fake.complete(_service.request_id_token(), &"token_received", "owner-b", "foreign-secret")
	assert_signal_not_emitted(_service, "id_token_received")


func test_backend_cannot_be_replaced_after_ready() -> void:
	assert_false(_service.configure_backend(Noop.new()))


func test_token_is_not_held_in_pending_requests_or_save_data() -> void:
	_sign_in()
	var request: int = _service.request_id_token()
	_fake.complete(request, &"token_received", "owner-a", "synthetic-Firebase-token")
	assert_false(str(_service.get("_pending")).contains("synthetic-Firebase-token"))
	assert_false(str(Economy.get("_data").to_dict()).contains("synthetic-Firebase-token"))
	var values: Array = []
	for property: Dictionary in _service.get_property_list():
		if property["name"] in [&"script", &"_backend"]:
			continue
		values.append(_service.get(property["name"]))
	assert_false(str(values).contains("synthetic-Firebase-token"))
