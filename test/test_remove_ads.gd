extends GutTest

const Fixture = preload("res://test/helpers/remove_ads_fixture.gd")
const Service = preload("res://scripts/monetization/purchase_service.gd")
const Fake = preload("res://scripts/monetization/fake_purchase_backend.gd")
const Native = preload("res://scripts/monetization/google_play_purchase_backend.gd")
const BridgeFixture = preload("res://test/test_google_play_purchase_backend.gd")
const PANEL: PackedScene = preload("res://scenes/ui/RemoveAdsPanel.tscn")
class Account extends Node:
	signal session_changed(uid: String, generation: int)
	var uid: String = "ads-a"
	var generation: int = 1
	func current_uid() -> String: return uid
	func session_generation() -> int: return generation
	func switch(next: String) -> void:
		uid = next; generation += 1; session_changed.emit(uid, generation)

var _fixture: RemoveAdsFixture
var _account: Account
var _coordinator: RemoveAdsCoordinator


func before_each() -> void:
	if FileAccess.file_exists(Fixture.PATH): DirAccess.remove_absolute(Fixture.PATH)
	_fixture = Fixture.new()
	_account = Account.new(); add_child_autofree(_account)
	_coordinator = RemoveAdsCoordinator.new()
	_coordinator.configure(_account, _fixture.server, _fixture.owned, _fixture.cache())
	add_child_autofree(_coordinator)


func after_all() -> void:
	if FileAccess.file_exists(Fixture.PATH): DirAccess.remove_absolute(Fixture.PATH)


func test_offline_cache_survives_new_cache_instance_for_same_owner() -> void:
	await _coordinator.reconcile()
	assert_true(_coordinator.suppresses_forced_ads())
	var cache: RemoveAdsCache = _fixture.cache()
	assert_eq((await cache.load_owner("ads-a")).status, "active")
	assert_true((await cache.load_owner("ads-b")).is_empty())
	_fixture.failure = true
	await _coordinator.reconcile()
	assert_true(_coordinator.suppresses_forced_ads())
	assert_eq(_coordinator.status, &"retry")


func test_revocation_dominates_stale_projection_even_if_disk_write_fails() -> void:
	await _coordinator.reconcile()
	_fixture.projection = {"uid": "ads-a", "status": "revoked", "version": 2}
	_fixture.write_failure = true
	await _coordinator.reconcile()
	assert_false(_coordinator.suppresses_forced_ads())
	await _coordinator.load_offline()
	assert_false(_coordinator.suppresses_forced_ads())


func test_stale_server_version_and_wrong_owner_never_replace_current_projection() -> void:
	await _coordinator.reconcile()
	_fixture.projection = {"uid": "ads-a", "status": "revoked", "version": 2}
	await _coordinator.reconcile()
	_fixture.projection = {"uid": "ads-a", "status": "active", "version": 1}
	await _coordinator.reconcile()
	assert_false(_coordinator.suppresses_forced_ads())
	_fixture.projection = {"uid": "ads-b", "status": "active", "version": 3}
	await _coordinator.reconcile()
	assert_false(_coordinator.suppresses_forced_ads())


func test_revoked_v2_after_active_v3_changes_neither_projection_nor_cache() -> void:
	_fixture.projection.version = 3
	await _coordinator.reconcile()
	var accepted: Dictionary = _fixture.projection.duplicate(true)
	_fixture.projection = {"uid": "ads-a", "status": "revoked", "version": 2}
	await _coordinator.reconcile()
	assert_true(_coordinator.suppresses_forced_ads())
	assert_eq(_coordinator.status, &"retry")
	assert_eq(_coordinator.get("_projection"), accepted)
	assert_eq(_fixture.records["ads-a"], accepted)
	assert_eq(_fixture.write_calls, 1)
	await _coordinator.load_offline()
	assert_eq(_coordinator.get("_projection"), accepted)
	assert_true(_coordinator.suppresses_forced_ads())


func test_conflicting_equal_versions_never_mutate_or_write() -> void:
	_fixture.projection.version = 3
	await _coordinator.reconcile()
	var accepted: Dictionary = _fixture.projection.duplicate(true)
	for conflicting_status: String in ["revoked", "unknown"]:
		_fixture.projection = {"uid": "ads-a", "status": conflicting_status, "version": 3}
		await _coordinator.reconcile()
		assert_eq(_coordinator.status, &"retry")
		assert_true(_coordinator.suppresses_forced_ads())
		assert_eq(_coordinator.get("_projection"), accepted)
		assert_eq(_fixture.records["ads-a"], accepted)
	assert_eq(_fixture.write_calls, 1)


func test_equal_version_matching_status_is_idempotently_accepted() -> void:
	_fixture.projection.version = 3
	await _coordinator.reconcile()
	await _coordinator.restore()
	assert_eq(_coordinator.status, &"active")
	assert_eq(_coordinator.get("_projection"), _fixture.projection)
	assert_true(_coordinator.suppresses_forced_ads())


func test_stale_restore_candidate_preserves_newer_entitlement_and_stops_snapshot() -> void:
	_fixture.projection.version = 3
	await _coordinator.reconcile()
	var accepted: Dictionary = _fixture.projection.duplicate(true)
	_fixture.tokens = ["synthetic-stale-restore"]
	_fixture.projection = {"uid": "ads-a", "status": "revoked", "version": 2}
	await _coordinator.restore()
	assert_eq(_coordinator.status, &"retry")
	assert_true(_coordinator.suppresses_forced_ads())
	assert_eq(_coordinator.get("_projection"), accepted)
	assert_eq(_fixture.records["ads-a"], accepted)
	assert_eq(_fixture.write_calls, 1)
	assert_eq(_fixture.server_calls, [&"snapshot", &"restore"])


func test_new_revocation_write_failure_fences_disk_and_all_older_or_conflicting_replies() -> void:
	_fixture.projection.version = 3
	await _coordinator.reconcile()
	_fixture.projection = {"uid": "ads-a", "status": "revoked", "version": 4}
	_fixture.write_failure = true
	await _coordinator.reconcile()
	assert_eq(_coordinator.status, &"retry")
	assert_false(_coordinator.suppresses_forced_ads())
	var revoked: Dictionary = _fixture.projection.duplicate(true)
	assert_eq(_fixture.records["ads-a"].version, 3)
	await _coordinator.load_offline()
	assert_eq(_coordinator.get("_projection"), revoked)
	for version: int in [3, 4]:
		_fixture.projection = {"uid": "ads-a", "status": "active", "version": version}
		await _coordinator.reconcile()
		assert_eq(_coordinator.get("_projection"), revoked)
		assert_false(_coordinator.suppresses_forced_ads())
	assert_eq(_fixture.write_calls, 2)
	_fixture.write_failure = false
	_fixture.projection = {"uid": "ads-a", "status": "active", "version": 5}
	await _coordinator.restore()
	assert_true(_coordinator.suppresses_forced_ads())
	assert_eq(_coordinator.status, &"active")
	assert_eq(_fixture.records["ads-a"], _fixture.projection)


func test_wrong_owner_revocation_cannot_mutate_current_owner() -> void:
	_fixture.projection.version = 3
	await _coordinator.reconcile()
	var accepted: Dictionary = _fixture.projection.duplicate(true)
	_fixture.projection = {"uid": "ads-b", "status": "revoked", "version": 99}
	await _coordinator.reconcile()
	assert_eq(_coordinator.status, &"review_required")
	assert_eq(_coordinator.get("_projection"), accepted)
	assert_true(_coordinator.suppresses_forced_ads())
	assert_eq(_fixture.records, {"ads-a": accepted})
	assert_eq(_fixture.write_calls, 1)


func test_revision_fence_survives_session_switch_without_cross_owner_ordering() -> void:
	_fixture.projection.version = 3
	await _coordinator.reconcile()
	var owner_a: Dictionary = _fixture.projection.duplicate(true)
	_account.switch("ads-b")
	assert_false(_coordinator.suppresses_forced_ads())
	_fixture.projection = {"uid": "ads-b", "status": "active", "version": 1}
	await _coordinator.reconcile()
	assert_true(_coordinator.suppresses_forced_ads())
	_account.switch("ads-a")
	_fixture.projection = {"uid": "ads-a", "status": "revoked", "version": 2}
	await _coordinator.reconcile()
	assert_eq(_coordinator.status, &"retry")
	assert_true(_coordinator.get("_projection").is_empty())
	assert_eq(_fixture.write_calls, 2)
	await _coordinator.load_offline()
	assert_eq(_coordinator.get("_projection"), owner_a)
	assert_true(_coordinator.suppresses_forced_ads())


func test_cache_eligibility_is_pure_and_rejects_every_equal_status_conflict() -> void:
	var cache: RemoveAdsCache = _fixture.cache()
	var version: int = 3
	for accepted_status: String in ["active", "revoked", "unknown"]:
		var accepted: Dictionary = {"uid": "ads-a", "status": accepted_status, "version": version}
		assert_true(await cache.apply_server("ads-a", accepted))
		var writes: int = _fixture.write_calls
		for next_status: String in ["active", "revoked", "unknown"]:
			var candidate: Dictionary = accepted.duplicate(true)
			candidate.status = next_status
			assert_eq(cache.can_apply("ads-a", candidate), next_status == accepted_status)
			if next_status != accepted_status:
				assert_false(await cache.apply_server("ads-a", candidate))
			assert_eq(cache.get("_records"), {"ads-a": accepted})
			assert_eq(_fixture.write_calls, writes)
		var newer_projection: Dictionary = accepted.duplicate(true)
		newer_projection.version += 1
		assert_false(cache.can_apply("ads-a", accepted, newer_projection))
		assert_eq(cache.get("_records"), {"ads-a": accepted})
		assert_eq(_fixture.write_calls, writes)
		version += 1


func test_account_switch_during_response_discards_old_owner_result() -> void:
	_fixture.before_server = func() -> void: _account.switch("ads-b")
	await _coordinator.reconcile()
	assert_false(_coordinator.suppresses_forced_ads())
	assert_eq(_coordinator.status, &"unavailable")


func test_restore_verifies_candidates_then_reads_current_projection() -> void:
	_fixture.tokens = ["synthetic-owned-token"]
	await _coordinator.restore()
	assert_eq(_fixture.server_calls, [&"restore", &"snapshot"])
	assert_eq(_coordinator.status, &"active")
	assert_true(_coordinator.suppresses_forced_ads())


func test_empty_owned_query_does_not_revoke_prior_server_entitlement() -> void:
	await _coordinator.reconcile()
	_fixture.tokens = []
	await _coordinator.restore()
	assert_eq(_coordinator.status, &"active")
	assert_true(_coordinator.suppresses_forced_ads())


func test_pending_restore_never_grants_or_emits_owned() -> void:
	_fixture.tokens = ["synthetic-pending-token"]
	_fixture.projection = {"status": "pending"}
	await _coordinator.restore()
	assert_eq(_coordinator.status, &"pending")
	assert_false(_coordinator.suppresses_forced_ads())


func test_sales_and_legacy_delivery_are_blocked_even_with_injected_product() -> void:
	var service: Service = Service.new()
	var backend: Fake = Fake.new()
	var deliveries: Array = []
	service.configure_backend(backend)
	service.configure_delivery_handler(func(_id: String, _sku: StringName, _kind: int) -> Dictionary:
		deliveries.append(true); return {"durable": true})
	add_child_autofree(service)
	backend.complete_initialization(backend.initialization_tokens.back())
	var request: int = service.query_products()
	backend.complete_query(request, [PurchaseProduct.new(&"remove_ads", PurchaseProduct.Kind.NON_CONSUMABLE)])
	assert_eq(service.purchase(&"remove_ads"), 0)
	var restore: int = service.restore_purchases()
	watch_signals(service)
	service._on_transaction(restore, &"remove_ads", "synthetic-legacy")
	service._on_verification_required(restore, &"remove_ads", "synthetic-candidate")
	service._on_verification_required(restore, &"remove_ads", "synthetic-candidate")
	assert_signal_emit_count(service, "remove_ads_verification_required", 1)
	assert_true(deliveries.is_empty())
	assert_false(RemoveAdsDefinition.SALES_ENABLED)
	assert_false(Service.REAL_PURCHASES_ENABLED)
	assert_eq(BackendApiClient.TRUSTED_ORIGIN, "")


func test_native_owned_candidate_never_enters_client_acknowledge() -> void:
	var bridge: RefCounted = BridgeFixture.MockBridge.new()
	var backend: Native = Native.new(bridge, [PurchaseProduct.new(&"remove_ads", PurchaseProduct.Kind.NON_CONSUMABLE)])
	watch_signals(backend)
	backend._emit_transaction(9, &"remove_ads", {"purchase_token": "synthetic-native"})
	backend.delivery_confirmed(9, &"remove_ads", "synthetic-native")
	assert_signal_emitted(backend, "verification_required")
	assert_signal_not_emitted(backend, "transaction_received")
	assert_true(bridge.acknowledgements.is_empty())
	backend.shutdown()


func test_panel_remains_disabled_and_handles_three_portrait_sizes() -> void:
	TranslationServer.set_locale("tr")
	for size: Vector2 in [Vector2(720, 1280), Vector2(720, 1440), Vector2(1080, 1920)]:
		var panel: RemoveAdsPanel = PANEL.instantiate()
		panel.coordinator = _coordinator
		panel.size.x = size.x - 64
		add_child_autofree(panel)
		await get_tree().process_frame
		assert_true(panel.get_node("Actions/Purchase").disabled)
		assert_gte(panel.get_node("Actions/Restore").size.y, 108.0)
		assert_lte(panel.get_combined_minimum_size().x, size.x - 64)
		assert_eq(panel.get_node("Title").text, "Reklamları Kaldır")
	TranslationServer.set_locale("en")
