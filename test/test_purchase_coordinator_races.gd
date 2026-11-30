extends GutTest

const F = preload("res://test/helpers/purchase_coordinator_fixture.gd")
const R = preload("res://test/helpers/purchase_race_fixture.gd")
const C = preload("res://test/test_purchase_coordinator.gd")
const Service = preload("res://scripts/monetization/purchase_service.gd")
const Coordinator = preload("res://scripts/monetization/purchase_coordinator.gd")
const Api = preload("res://scripts/monetization/backend_api_client.gd")
const Policy = preload("res://scripts/monetization/purchase_retry_policy.gd")
var _account: F.Account
var _store: R.NativeStore
var _billing: R.Billing
var _service: Service
var _api: Api
var _coordinator: Coordinator
var _requests: R.Inbox
var _sent: Array[Dictionary]
var _economy: Dictionary


func before_each() -> void:
	_sent = []; _requests = R.Inbox.new()
	_economy = Economy.get("_data").to_dict().duplicate(true)
	_account = F.Account.new(); add_child_autofree(_account)
	_store = R.NativeStore.new(); _store.account = _account; add_child_autofree(_store)
	_billing = R.Billing.new(); _service = Service.new(); _service.configure_backend(_billing)
	_api = Api.new(); _api.configure(_account, _factory, Api.MOCK_ORIGIN)
	_coordinator = Coordinator.new(); _coordinator.configure(_account, _api, _store, _billing, _service)
	_service.configure_purchase_coordinator(_coordinator)
	add_child_autofree(_api); add_child_autofree(_service); _service.query_products()
	watch_signals(_coordinator); watch_signals(_service)


func after_each() -> void:
	_account.switch()
	await get_tree().process_frame # Drain cancellation before GUT frees the service tree.
	assert_eq(Economy.get("_data").to_dict(), _economy)
	assert_false(Service.REAL_PURCHASES_ENABLED)


func _factory() -> Node:
	var wire: R.Wire = R.Wire.new(); wire.sent = _sent; wire.inbox = _requests; return wire


func _respond(wire: R.Wire, data: Dictionary) -> void:
	wire.request_completed.emit(0, 200, C.HEADERS, JSON.stringify(data).to_utf8_buffer())


func _intent() -> Dictionary:
	return {"intentId": C.ID, "sku": "coins_500", "obfuscatedAccountId": C.BINDING,
		"obfuscatedProfileId": C.ID, "expiresAt": "2026-11-29T19:00:00.000Z"}


func _status() -> Dictionary:
	return {"intentId": C.ID, "intentStatus": "open", "expiresAt": "2026-11-29T19:00:00.000Z",
		"wallet": {"paidBalance": 0, "version": 0, "status": "active", "updatedAt": null},
		"historicalCredit": null, "purchaseStatus": null, "consumptionStatus": null}


func _checkout() -> Dictionary:
	assert_gt(_service.purchase(&"coins_500"), 0)
	_respond(await _requests.take(), {"accountBinding": C.BINDING})
	_respond(await _requests.take(), _intent())
	var context: Dictionary = await _billing.launched.take()
	_respond(await _requests.take(), _status())
	return context


func _assert_released(token: int) -> void:
	assert_eq(_service.get("_active_token"), 0)
	assert_eq(_service.state, Service.State.IDLE)
	assert_signal_emitted_with_parameters(_service, "purchase_failed", [token, &"coins_500", &"checkout_unavailable"])


func test_logout_during_binding_releases_real_service_and_stale_http_cannot_finish_new_purchase() -> void:
	var old: int = _service.purchase(&"coins_500")
	var binding: R.Wire = await _requests.take()
	_account.switch(); _assert_released(old)
	_account.switch("owner-b")
	var current: int = _service.purchase(&"coins_500")
	assert_gt(current, old); await _requests.take()
	_respond(binding, {"accountBinding": C.BINDING})
	assert_eq(_service.get("_active_token"), current)
	assert_eq(_service.state, Service.State.PURCHASING)
	assert_eq(_coordinator.get("_purchase").token, current)
	_account.switch(); _assert_released(current)


func test_logout_during_intent_releases_once_without_checkout_or_launch() -> void:
	var token: int = _service.purchase(&"coins_500")
	_respond(await _requests.take(), {"accountBinding": C.BINDING})
	var intent: R.Wire = await _requests.take()
	_account.switch(); _assert_released(token)
	_account.switch(); _respond(intent, _intent())
	assert_signal_emit_count(_service, "purchase_failed", 1)
	assert_true(_coordinator.get("_checkout").is_empty()); assert_true(_billing.launches.is_empty())


func test_same_session_preparation_failure_cannot_launch_from_old_http_completion() -> void:
	var old: int = _service.purchase(&"coins_500")
	var binding: R.Wire = await _requests.take()
	_billing.availability_changed.emit(false)
	_billing.availability_changed.emit(true)
	var current: int = _service.purchase(&"coins_500")
	assert_gt(current, old); await _requests.take()
	_respond(binding, {"accountBinding": C.BINDING})
	assert_eq(_service.get("_active_token"), current)
	assert_eq(_coordinator.get("_purchase").token, current)
	assert_true(_store.records.is_empty()); assert_true(_billing.launches.is_empty())


func test_logout_before_checkout_during_initial_native_list_fences_stale_preparation() -> void:
	_store.hold("list")
	var old: int = _service.purchase(&"coins_500")
	await _store.entered.take()
	_account.switch(); _assert_released(old)
	_account.switch("owner-b")
	var current: int = _service.purchase(&"coins_500")
	await _requests.take()
	_store.released.emit()
	assert_eq(_service.get("_active_token"), current)
	assert_eq(_coordinator.get("_purchase").token, current)
	assert_true(_billing.launches.is_empty())


func _logout_at_callback_boundary(operation: String, after_commit: bool = false) -> void:
	var context: Dictionary = await _checkout()
	_store.hold(operation, after_commit)
	var entry: Dictionary = F.purchase(C.ID)
	_billing.coin_observed.emit(entry, context)
	await _store.entered.take()
	assert_true(_coordinator.get("_incoming").is_empty(), "already dequeued")
	_billing.coin_observed.emit(entry, context) # Duplicate while in-flight.
	var sent: int = _sent.size()
	_account.switch("owner-b")
	assert_eq(_store.records[context.id].owner, "owner-a")
	assert_eq(_store.records[context.id].token, entry.purchase_token)
	assert_eq(_store.trace.count("late"), 1)
	_store.released.emit()
	assert_eq(_sent.size(), sent); assert_eq(_store.records[context.id].meta.verifyCount, 0)
	assert_true(_coordinator.get("_evidence").get("_pending").is_empty())


func test_account_switch_after_dequeue_during_list_preserves_original_late_handle() -> void:
	await _logout_at_callback_boundary("list")


func test_logout_during_capture_before_commit_preserves_evidence_without_submission() -> void:
	await _logout_at_callback_boundary("capture")


func test_logout_after_capture_commit_before_delivery_is_idempotent_and_preserves_budget() -> void:
	await _logout_at_callback_boundary("capture", true)


func test_logout_preserves_both_dequeued_pending_and_queued_purchased_callbacks() -> void:
	var context: Dictionary = await _checkout(); _store.hold("list")
	_billing.coin_observed.emit(F.purchase(C.ID, C.BINDING, 2), context)
	await _store.entered.take()
	_billing.coin_observed.emit(F.purchase(C.ID, C.BINDING, 1), context)
	assert_eq(_coordinator.get("_incoming").size(), 1)
	var sent: int = _sent.size(); _account.switch()
	assert_eq(_store.records[context.id].token, "synthetic-play-token")
	assert_eq(_store.records[context.id].meta.phase, "PURCHASED")
	assert_eq(_store.trace.count("late"), 2)
	_store.released.emit()
	assert_eq(_sent.size(), sent); assert_eq(_store.records[context.id].meta.verifyCount, 0)


func test_received_evidence_and_original_checkout_are_immutable_across_async_boundary() -> void:
	var context: Dictionary = await _checkout(); _store.hold("list")
	var entry: Dictionary = F.purchase(C.ID)
	_billing.coin_observed.emit(entry, context); await _store.entered.take()
	entry.purchase_token = "replacement-token"; context.handle = "forged-handle"
	context.binding = "c".repeat(64); context.uid = "owner-b"
	_account.switch("owner-b")
	assert_eq(_store.records[context.id].token, "synthetic-play-token")
	assert_eq(_store.records[context.id].owner, "owner-a")
	assert_eq(_store.records[context.id].meta.binding, C.BINDING)
	_store.released.emit()


func test_owned_callback_without_handle_is_quarantined_on_logout_after_dequeue() -> void:
	await _checkout(); _store.hold("list")
	_billing.coin_observed.emit(F.purchase(C.ID), {})
	await _store.entered.take(); var sent: int = _sent.size()
	_account.switch()
	assert_eq(_store.quarantined.size(), 1)
	assert_eq(_store.quarantined[0][0], "synthetic-play-token")
	_store.released.emit(); assert_eq(_sent.size(), sent)


func test_failed_preservation_retains_ram_evidence_and_reports_failure_without_capture_success() -> void:
	var context: Dictionary = await _checkout(); _store.hold("list")
	_store.blocked = ["late", "quarantine"]
	_billing.coin_observed.emit(F.purchase(C.ID), context)
	await _store.entered.take(); _account.switch()
	assert_eq(_store.records[context.id].token, "")
	assert_eq(_coordinator.get("_evidence").get("_pending").size(), 1)
	assert_signal_emitted_with_parameters(_coordinator, "recovery_changed", ["", &"storage_unavailable"])
	_store.released.emit()
	assert_eq(_store.records[context.id].meta.verifyCount, 0)
	_store.blocked = []; _coordinator.get("_evidence").preserve_all()
	assert_eq(_store.records[context.id].token, "synthetic-play-token")
	assert_true(_coordinator.get("_evidence").get("_pending").is_empty())


func test_lost_late_acknowledgement_keeps_evidence_unconfirmed_even_after_native_commit() -> void:
	var context: Dictionary = await _checkout(); _store.hold("list"); _store.lose_ack = true
	_billing.coin_observed.emit(F.purchase(C.ID), context)
	await _store.entered.take(); _account.switch()
	assert_eq(_store.records[context.id].token, "synthetic-play-token")
	assert_eq(_coordinator.get("_evidence").get("_pending").size(), 1)
	_store.released.emit()
	assert_signal_emitted_with_parameters(_coordinator, "recovery_changed", ["", &"storage_unavailable"])
	assert_signal_not_emitted(_service, "purchase_succeeded")


func test_status_only_failures_progress_through_backoff_restart_and_ten_dispatch_exhaustion() -> void:
	var reserved: Dictionary = await _store.execute("reserve", "", 0,
		[C.ID, "coins_500", C.BINDING, C.ID, "old-buy", "old-offer", "2026-11-29T19:00:00.000Z"])
	var id: String = reserved.data.record.id
	await _store.execute("mark", id, 1, ["LAUNCH_UNKNOWN", ""])
	for attempt: int in range(1, 11):
		var wire: R.Wire = await _requests.take()
		assert_true(_sent.back().url.ends_with("/status"))
		wire.request_completed.emit(HTTPRequest.RESULT_TIMEOUT, 0, [], PackedByteArray())
		var delay: float = _coordinator.get("_retry").remaining(id, attempt, Time.get_ticks_msec())
		var base: int = Policy.DELAYS[mini(attempt - 1, 3)]
		assert_between(delay, float(base) - 1.0, float(base + 5))
		var restart: Policy = Policy.new()
		assert_between(restart.remaining(id, attempt, 0), float(base), float(base + 5))
		assert_eq(_store.records[id].meta.statusCount, attempt)
		assert_eq(_store.records[id].meta.verifyCount, 0)
		_coordinator.get("_retry").set("_due", {id: 0}); _coordinator.wake()
	assert_eq(_store.records[id].meta.phase, "PAUSED")
	assert_eq(_sent.size(), 10); assert_true(_billing.launches.is_empty())
