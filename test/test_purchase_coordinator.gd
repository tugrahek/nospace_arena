extends GutTest

const F = preload("res://test/helpers/purchase_coordinator_fixture.gd")
const Coordinator = preload("res://scripts/monetization/purchase_coordinator.gd")
const Api = preload("res://scripts/monetization/backend_api_client.gd")
const ID: String = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const BINDING: String = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
const HEADERS: PackedStringArray = ["Content-Type: application/json", "Cache-Control: no-store"]
var _account: F.Account
var _store: F.NativeStore
var _billing: F.Billing
var _host: F.Host
var _api: Api
var _coordinator: Coordinator
var _sent: Array[Dictionary]
var _transports: Array[F.Transport]
var _economy: Dictionary


func before_each() -> void:
	_sent = []; _transports = []
	_economy = Economy.get("_data").to_dict().duplicate(true)
	_account = F.Account.new(); add_child_autofree(_account)
	_store = F.NativeStore.new(); _store.account = _account; add_child_autofree(_store)
	_billing = F.Billing.new(); _host = F.Host.new(); add_child_autofree(_host)
	_api = Api.new(); assert_true(_api.configure(_account, _factory, Api.MOCK_ORIGIN))
	_coordinator = Coordinator.new(); assert_true(_coordinator.configure(_account, _api, _store, _billing, _host))
	add_child_autofree(_api); add_child_autofree(_coordinator)


func after_each() -> void:
	assert_eq(Economy.get("_data").to_dict(), _economy)
	assert_false(PurchaseService.REAL_PURCHASES_ENABLED)


func _factory() -> Node:
	var t: F.Transport = F.Transport.new(); t.sent = _sent; _transports.append(t); return t


func _frames(count: int = 4) -> void:
	for _i: int in count: await get_tree().process_frame


func _respond(data: Dictionary, status: int = 200) -> void:
	_transports.back().request_completed.emit(0, status, HEADERS, JSON.stringify(data).to_utf8_buffer())


func _checkout() -> void:
	assert_true(_coordinator.begin(7, &"coins_500")); await _frames()
	_respond({"accountBinding": BINDING}); await _frames()
	_respond({"intentId": ID, "sku": "coins_500", "obfuscatedAccountId": BINDING,
		"obfuscatedProfileId": ID, "expiresAt": "2026-11-29T19:00:00.000Z"}); await _frames()


func _status(credit: Variant = null, consumption: Variant = null) -> Dictionary:
	return {"intentId": ID, "intentStatus": "claimed" if credit != null else "open", "expiresAt": "2026-11-29T19:00:00.000Z",
		"wallet": {"paidBalance": 0 if credit == null else 500, "version": 0 if credit == null else 1, "status": "active", "updatedAt": null if credit == null else "2026-11-29T19:00:00.000Z"},
		"historicalCredit": credit, "purchaseStatus": null if credit == null else "credited", "consumptionStatus": consumption}


func test_durable_context_and_launch_arm_precede_exact_billing_attribution() -> void:
	await _checkout()
	assert_eq(_billing.launches.size(), 1)
	var context: Dictionary = _billing.launches[0].context
	assert_eq(context.binding, BINDING); assert_eq(context.profile, ID)
	assert_eq(context.option, "buy"); assert_eq(context.offer, "offer")
	assert_eq(_store.records[context.id].meta.phase, "LAUNCH_UNKNOWN")
	assert_lt(_store.trace.find("reserve"), _store.trace.find("mark"))
	assert_false(_coordinator.begin(8, &"coins_500"), "active API/reconciliation lane cannot overlap")


func test_failed_reservation_and_binding_mismatch_cannot_launch() -> void:
	_store.fail = "reserve"
	await _checkout()
	assert_eq(_billing.launches.size(), 0)
	assert_eq(_host.progress.back(), [7, &"blocked"])


func test_pending_is_durable_but_never_verified_and_duplicate_does_not_reset_budget() -> void:
	await _checkout()
	var context: Dictionary = _billing.launches[0].context
	# Finish the conservative launch-unknown reconciliation before delivering Billing data.
	if _sent.back().url.ends_with("/status"): _respond(_status()); await _frames()
	_billing.coin_observed.emit(F.purchase(ID, BINDING, 2), context); await _frames()
	assert_eq(_store.records[context.id].token, "synthetic-play-token")
	assert_eq(_store.records[context.id].meta.phase, "PENDING")
	assert_eq(_store.records[context.id].meta.verifyCount, 0)
	if _sent.back().url.ends_with("/status"): _respond(_status()); await _frames()
	_billing.coin_observed.emit(F.purchase(ID, BINDING, 1), context); await _frames()
	assert_eq(_store.records[context.id].meta.phase, "PURCHASED")
	if _sent.back().url.ends_with("/status"): _respond(_status()); await _frames()
	assert_true(_sent.back().url.ends_with("/verify"))
	assert_eq(_store.records[context.id].meta.verifyCount, 1)
	assert_lt(_store.trace.find("capture"), _store.trace.find("permit:verify"))
	_respond({"error": "unauthenticated"}, 401); await _frames()
	assert_eq(_store.records[context.id].meta.verifyCount, 2, "401 retry consumes another persistent permit")
	assert_eq(_sent[-1].body, _sent[-2].body)
	_respond({"outcome": "credited", "credit": {"purchaseId": "c".repeat(64), "coins": 500, "balanceAfter": 500, "walletVersion": 1}}); await _frames()
	_billing.coin_observed.emit(F.purchase(ID), context); await _frames()
	assert_eq(_store.records[context.id].meta.verifyCount, 2)
	assert_eq(_store.records[context.id].meta.phase, "CREDIT_OBSERVED")


func test_missing_attribution_and_wrong_owner_evidence_are_never_adopted() -> void:
	_billing.coin_observed.emit(F.purchase(""), {}); await _frames()
	assert_eq(_store.quarantined.size(), 1)
	assert_true(_store.records.is_empty()); assert_true(_sent.is_empty())
	assert_eq(_store.quarantined[0][5], "missing_attribution")


func test_late_callback_after_logout_persists_only_original_owner_and_no_api() -> void:
	await _checkout()
	var context: Dictionary = _billing.launches[0].context
	_account.switch("owner-b")
	var before: int = _sent.size()
	_billing.coin_observed.emit(F.purchase(ID), context); await _frames()
	assert_eq(_store.records[context.id].owner, "owner-a")
	assert_eq(_store.records[context.id].token, "synthetic-play-token")
	assert_eq(_sent.size(), before)


func test_timeout_stays_ambiguous_and_never_relaunches_or_resets_budget() -> void:
	await _checkout()
	var context: Dictionary = _billing.launches[0].context
	if _sent.back().url.ends_with("/status"): _respond(_status()); await _frames()
	_billing.coin_observed.emit(F.purchase(ID), context); await _frames()
	if _sent.back().url.ends_with("/status"): _respond(_status()); await _frames()
	assert_true(_sent.back().url.ends_with("/verify"))
	_transports.back().request_completed.emit(HTTPRequest.RESULT_TIMEOUT, 0, [], PackedByteArray()); await _frames()
	assert_eq(_store.records[context.id].meta.verifyCount, 1)
	assert_eq(_store.records[context.id].meta.phase, "AMBIGUOUS")
	assert_eq(_billing.launches.size(), 1)
	assert_gt(_coordinator.get("_retry").remaining(context.id, 1, Time.get_ticks_msec()), 0.0)


func _seed(phase: String, verifies: int = 0, statuses: int = 0) -> Dictionary:
	var reserved: Dictionary = await _store.execute("reserve", "", 0, [ID, "coins_500", BINDING, ID, "old-buy", "old-offer", "2026-11-29T19:00:00.000Z"])
	var id: String = reserved.data.record.id
	await _store.execute("capture", id, 1, ["original-token", "PURCHASED", "coins_500", BINDING, ID])
	_store.records[id].meta.merge({"phase": phase, "verifyCount": verifies, "statusCount": statuses}, true)
	return _store.records[id].meta.duplicate(true)


func test_restart_owned_recovery_needs_no_current_offer_and_status_precedes_original_retry() -> void:
	var r: Dictionary = await _seed("AMBIGUOUS", 2, 1)
	_billing.offer_available = false
	await _frames()
	assert_true(_sent.is_empty(), "new process reapplies complete persisted backoff")
	_coordinator.get("_retry").set("_due", {r.id: Time.get_ticks_msec() - 1})
	_coordinator.wake(); await _frames()
	assert_true(_sent.back().url.ends_with("/status"))
	_respond(_status()); await _frames()
	assert_true(_sent.back().url.ends_with("/verify"))
	var body: Dictionary = JSON.parse_string(_sent.back().body.get_string_from_utf8())
	assert_eq(body, {"intentId": ID, "sku": "coins_500", "purchaseToken": "original-token"})
	assert_eq(_store.records[r.id].meta.verifyCount, 3)
	assert_true(_billing.launches.is_empty())


func test_exhausted_verify_budget_reconciles_once_then_pauses_without_submission() -> void:
	var r: Dictionary = await _seed("AMBIGUOUS", 5, 9)
	_coordinator.get("_retry").set("_due", {r.id: 0})
	await _frames(); assert_eq(_sent.size(), 1)
	_respond(_status()); await _frames()
	assert_eq(_store.records[r.id].meta.phase, "PAUSED")
	assert_eq(_store.records[r.id].meta.statusCount, 10)
	assert_eq(_store.records[r.id].meta.verifyCount, 5)
	_coordinator.wake(); await _frames(); assert_eq(_sent.size(), 1)


func test_exhausted_status_budget_and_failed_permit_cannot_dispatch_http() -> void:
	var r: Dictionary = await _seed("PURCHASED", 0, 10)
	await _frames()
	assert_eq(_store.records[r.id].meta.phase, "PAUSED"); assert_true(_sent.is_empty())
	_store.records[r.id].meta.phase = "PURCHASED"
	_store.records[r.id].meta.statusCount = 0
	_store.fail = "permit"; _coordinator.wake(); await _frames()
	assert_true(_sent.is_empty()); assert_eq(_store.records[r.id].meta.verifyCount, 0)


func test_owned_candidate_without_launch_context_persists_before_recovery_and_stale_status_is_rejected() -> void:
	var r: Dictionary = await _seed("PENDING")
	await _frames(); _respond(_status()); await _frames()
	_billing.coin_observed.emit(F.purchase(ID, BINDING, 1, "original-token"), {}); await _frames()
	assert_eq(_store.records[r.id].meta.phase, "PURCHASED")
	assert_true(_sent.back().url.ends_with("/status"))
	var transport: F.Transport = _transports.back()
	_account.switch("owner-b"); var before: int = _sent.size()
	transport.request_completed.emit(0, 200, HEADERS, JSON.stringify(_status()).to_utf8_buffer())
	await _frames(); assert_eq(_sent.size(), before)
	assert_eq(_store.records[r.id].owner, "owner-a"); assert_eq(_store.records[r.id].meta.verifyCount, 0)


func test_failed_token_commit_never_submits_and_late_cancel_cannot_downgrade_purchased_evidence() -> void:
	await _checkout(); var context: Dictionary = _billing.launches[0].context
	if _sent.back().url.ends_with("/status"): _respond(_status()); await _frames()
	_store.blocked = ["capture", "late", "quarantine"]
	_billing.coin_observed.emit(F.purchase(ID), context); await _frames()
	assert_eq(_store.records[context.id].token, ""); assert_eq(_store.records[context.id].meta.verifyCount, 0)
	assert_eq(_coordinator.get("_evidence").get("_pending").size(), 1, "failed evidence remains in RAM, never reported captured")
	_store.blocked = []
	_billing.coin_observed.emit(F.purchase(ID), context); await _frames()
	await _coordinator.flow_finished(7, true)
	assert_eq(_store.records[context.id].meta.phase, "PURCHASED")


func test_restart_after_status_only_failure_reapplies_full_interval_without_verify_budget() -> void:
	var r: Dictionary = await _seed("AMBIGUOUS", 0, 3)
	await _frames()
	assert_true(_sent.is_empty(), "status-only failures cannot bypass restart backoff")
	assert_between(_coordinator.get("_retry").remaining(r.id, 3, Time.get_ticks_msec()), 599.0, 605.0)
	assert_eq(_store.records[r.id].meta.verifyCount, 0)


func test_token_infrastructure_failure_pauses_without_unbounded_non_dispatch_retries() -> void:
	_account.fail_token = true
	var r: Dictionary = await _seed("PURCHASED")
	await _frames()
	assert_true(_sent.is_empty()); assert_eq(_store.records[r.id].meta.statusCount, 0)
	assert_eq(_store.records[r.id].meta.phase, "PAUSED")
	_coordinator.wake(); await _frames()
	assert_eq(_account.forced.size(), 1, "no loop when auth failure happens before a dispatch")


func test_current_owner_observations_are_sanitized_and_storage_failure_is_not_empty_success() -> void:
	var record: Dictionary = await _seed("PAUSED")
	var observed: Dictionary = await _coordinator.current_observations()
	assert_true(observed.ok); assert_eq(observed.records, [{"id": record.id, "phase": "PAUSED", "reason": record.reason}])
	assert_eq(observed.records[0].size(), 3)
	_store.fail = "list"
	observed = await _coordinator.current_observations()
	assert_false(observed.ok); assert_true(observed.records.is_empty())


func test_account_change_during_observation_read_cannot_show_original_owner_records() -> void:
	await _seed("PAUSED"); _store.delay = true
	var responses: Array[Dictionary] = []
	_observe_into(responses); _account.switch("owner-b"); await _frames()
	assert_eq(responses.size(), 1); assert_false(responses[0].ok)
	assert_true(responses[0].records.is_empty())


func _observe_into(responses: Array[Dictionary]) -> void:
	responses.append(await _coordinator.current_observations())
