extends GutTest

const H = preload("res://test/helpers/paid_store_session_fixture.gd")
const F = preload("res://test/helpers/purchase_coordinator_fixture.gd")
const S = preload("res://test/helpers/paid_spend_fixture.gd")
const P = preload("res://test/helpers/paid_api_fixture.gd")
const Service = preload("res://scripts/monetization/purchase_service.gd")
var _account: F.Account
var _economy: H.EconomyPort
var _purchases: H.Purchases
var _billing: H.Billing
var _store: S.NativeStore
var _session: PaidStoreSession
var _sent: Array[Dictionary]
var _wires: Array


func before_each() -> void:
	_account = F.Account.new(); _economy = H.EconomyPort.new(); _purchases = H.Purchases.new(); _billing = H.Billing.new()
	for node: Node in [_account, _economy, _purchases, _billing]: add_child_autofree(node)
	_store = S.NativeStore.new(); _store.account = _account; _store.wait_ms = 1800000; add_child_autofree(_store)
	_sent = []; _wires = []
	_session = PaidStoreSession.new(); assert_true(_session.configure(_account, _economy, _purchases, _billing, _factory, _store))
	add_child_autofree(_session)


func _factory() -> Node:
	var wire: H.Wire = H.Wire.new(); wire.sent = _sent; wire.all_wires = _wires; return wire


func _frames() -> void:
	for _i: int in 5: await get_tree().process_frame


func _reply(data: Dictionary, index: int = -1, status: int = 200) -> void:
	_wires[index].request_completed.emit(0, status, ["Content-Type: application/json", "Cache-Control: no-store"], JSON.stringify(data).to_utf8_buffer())


func _online(owned: bool = false, status: String = "active", balance: int = 200) -> void:
	assert_true(_session.forward_connectivity(&"connected", true)); await _frames()
	_reply(P.catalog()); await _frames(); _reply(H.full(owned, status, balance)); await _frames()


func test_unknown_connection_and_mock_events_cannot_grant_production_authority() -> void:
	assert_eq(_session.model().wallet_state, &"unknown"); assert_null(_session.model().paid_balance)
	assert_false(_session.usable("drag")); assert_null(_session.prepare_confirmation(&"paid", "character", &"drag"))
	var production: PaidStoreSession = PurchaseService.paid_session()
	assert_false(production.forward_connectivity(&"connected", true)); assert_false(production.usable("drag"))
	assert_false(Service.REAL_PURCHASES_ENABLED); assert_eq(BackendApiClient.TRUSTED_ORIGIN, "")
	assert_true(_sent.is_empty()); assert_true(_store.records.is_empty())


func test_one_persistent_owner_and_two_api_lanes_survive_store_recreation() -> void:
	await _online()
	var spend: Node = _session.get("_spending"); var projection: Node = _session.get("_projection")
	assert_ne(_session.get("_read_api"), _session.get("_spend_api"))
	var ticket: RefCounted = _session.prepare_confirmation(&"paid", "character", &"drag")
	assert_true(_session.confirm(ticket)); await _frames()
	for _i: int in 2:
		var view: Node = preload("res://scenes/ui/Store.tscn").instantiate()
		add_child(view); view.queue_free(); await _frames()
	assert_same(_session.get("_spending"), spend); assert_same(_session.get("_projection"), projection)
	assert_eq(_store.records.size(), 1); assert_eq(_sent.size(), 3)
	assert_eq(_store.records.values()[0].meta.postCount, 1)


func test_purchase_service_owns_exactly_one_paid_session() -> void:
	var service: Service = Service.new(); add_child_autofree(service)
	var owner: PaidStoreSession = service.paid_session()
	assert_not_null(owner); assert_same(owner.get_parent(), service)
	var counts: Dictionary = {"projection": 0, "spending": 0}
	for child: Node in owner.get_children():
		if child is PaidProjection: counts.projection += 1
		if child is PaidSpendCoordinator: counts.spending += 1
	assert_eq(counts, {"projection": 1, "spending": 1})
	var replacement: PaidStoreSession = PaidStoreSession.new()
	assert_false(service.configure_paid_session(replacement)); replacement.free()


func test_full_required_loading_signed_debt_review_and_closed_are_distinct() -> void:
	assert_true(_session.forward_connectivity(&"connected", true))
	assert_eq(_session.model().wallet_state, &"loading"); assert_null(_session.model().paid_balance)
	await _frames(); _reply(P.catalog()); await _frames()
	assert_false(_session.usable("drag")); assert_eq(_session.model().wallet_state, &"loading")
	_reply(H.full(true, "active", -91)); await _frames()
	assert_eq(_session.model().wallet_state, &"active"); assert_eq(_session.model().paid_balance, -91)
	assert_true(_session.usable("drag")); assert_eq(_economy.balance(), 0)
	for status: String in ["review_required", "closed"]:
		_session.forward_connectivity(&"offline"); _account.switch("owner-a")
		await _online(true, status)
		assert_eq(_session.model().wallet_state, &"review" if status == "review_required" else &"closed")
		assert_false(_session.usable("drag"))


func test_offline_and_account_switch_clear_equipment_and_ignore_old_full_callback() -> void:
	await _online(true); assert_true(_session.select_content("character", &"drag"))
	assert_true(_session.synchronize()); await _frames()
	_reply(P.catalog()); await _frames(); var wire: Node = _wires.back()
	_session.forward_connectivity(&"offline")
	wire.request_completed.emit(0, 200, ["Content-Type: application/json", "Cache-Control: no-store"], JSON.stringify(H.full(true)).to_utf8_buffer())
	assert_false(_session.usable("drag")); assert_eq(_session.loadout().character, &"pulse")
	assert_null(_session.model().paid_balance)
	_account.switch("owner-b"); assert_eq(_session.model().uid, "owner-b")
	await _online(true); assert_true(_session.usable("drag"))
	assert_eq(_session.loadout().character, &"pulse"); assert_eq(_economy.selections, 0)


func test_reconnect_needs_new_full_and_read_only_model_does_not_grant_access() -> void:
	await _online(true); var original: Dictionary = _economy.data.to_dict()
	var model: Dictionary = _session.model(); assert_true(model.is_read_only())
	model.catalog.entries.clear(); assert_false(_session.model().catalog.entries.is_empty())
	_session.forward_connectivity(&"offline"); assert_false(_session.usable("drag"))
	assert_true(_session.forward_connectivity(&"connected", true)); await _frames()
	_reply(P.catalog()); await _frames(); assert_false(_session.usable("drag"))
	_reply(H.full(true)); await _frames(); assert_true(_session.usable("drag"))
	assert_eq(_economy.data.to_dict(), original)


func test_confirmations_are_one_use_source_bound_and_never_fallback_to_earned() -> void:
	await _online(); _economy.data.currency = 999
	var original: Dictionary = _economy.data.to_dict()
	assert_null(_session.prepare_confirmation(&"mixed", "character", &"drag"))
	var ticket: RefCounted = _session.prepare_confirmation(&"paid", "character", &"drag")
	assert_not_null(ticket); assert_eq(_session.confirmation_preview(ticket).source, &"paid")
	assert_true(_session.confirm(ticket)); assert_false(_session.confirm(ticket)); await _frames()
	assert_null(_session.prepare_confirmation(&"paid", "character", &"halt"))
	assert_eq(_store.records.size(), 1); assert_eq(_sent.size(), 3)
	assert_eq(_economy.data.to_dict(), original); assert_eq(_economy.purchases, 0)
	assert_eq(BackendApiContracts.decode(_sent.back().body), S.Contracts.request(_store.records.values()[0].meta))


func test_switch_logout_same_uid_and_epoch_change_reject_stale_confirmation_before_native_io() -> void:
	for change: String in ["switch", "logout", "reauth", "offline"]:
		await _online(); var ticket: RefCounted = _session.prepare_confirmation(&"paid", "character", &"drag")
		if change == "switch": _account.switch("owner-b")
		elif change == "logout": _account.switch()
		elif change == "reauth": _account.switch(); _account.switch("owner-a")
		else: _session.forward_connectivity(&"offline")
		assert_false(_session.confirm(ticket)); await _frames()
		assert_false(_store.trace.has("prepare")); assert_false(_store.trace.has("permit"))
		if _account.current_uid().is_empty(): _account.switch("owner-a")
		_session.forward_connectivity(&"offline")


func test_changed_catalog_or_forged_confirmation_cannot_create_intent() -> void:
	await _online(); var ticket: RefCounted = _session.prepare_confirmation(&"paid", "character", &"drag")
	var projection: PaidProjection = _session.get("_projection")
	var data: Dictionary = P.catalog(); data.catalogVersion = 2; data.entries[0].paidCoins = 301
	var stamp: RefCounted = projection.begin_dispatch(99, 1, _account.uid, _account.generation, &"paid_catalog")
	assert_true(projection.accept(stamp, data)); assert_false(_session.confirm(ticket))
	assert_false(_session.confirm(RefCounted.new())); assert_true(_store.records.is_empty())
	assert_false(_store.trace.has("permit"))


func test_paid_equipment_is_session_only_independent_earned_selection_still_persists() -> void:
	await _online(true); var original: Dictionary = _economy.data.to_dict()
	assert_true(_session.select_content("character", &"drag")); assert_eq(_session.loadout().character, &"drag")
	assert_eq(_economy.data.to_dict(), original); assert_eq(_economy.selections, 0)
	_economy.data.unlock("character", &"drag")
	assert_true(_session.select_content("character", &"drag")); assert_eq(_economy.selections, 1)
	_account.switch(); assert_eq(_session.loadout().character, &"drag")
	assert_true(_economy.is_unlocked("character", &"drag"))


func test_earned_confirmation_remains_explicit_and_does_not_touch_paid_journal() -> void:
	_economy.data.currency = 400
	var ticket: RefCounted = _session.prepare_confirmation(&"earned", "character", &"drag")
	assert_not_null(ticket); assert_true(_session.confirm(ticket)); assert_false(_session.confirm(ticket))
	assert_eq(_economy.balance(), 100); assert_true(_economy.is_unlocked("character", &"drag"))
	assert_true(_store.trace.is_empty()); assert_true(_sent.is_empty())


func test_pack_confirmation_uses_existing_purchase_lane_once_with_no_local_credit() -> void:
	await _online(); var original: Dictionary = _economy.data.to_dict()
	var ticket: RefCounted = _session.prepare_coin_pack(&"coins_500")
	assert_not_null(ticket); assert_eq(_session.confirm_coin_pack(ticket), 1)
	assert_eq(_session.model().purchase_state, &"purchasing")
	assert_eq(_session.confirm_coin_pack(ticket), 0); assert_eq(_purchases.calls, [&"coins_500"])
	assert_null(_session.prepare_coin_pack(&"coins_999"))
	ticket = _session.prepare_coin_pack(&"coins_500"); _purchases.price = "new synthetic price"
	assert_eq(_session.confirm_coin_pack(ticket), 0)
	ticket = _session.prepare_coin_pack(&"coins_500"); assert_false(_session.confirm(ticket))
	assert_eq(_session.confirm_coin_pack(ticket), 0)
	assert_eq(_economy.data.to_dict(), original)
	_purchases.state = 5; assert_eq(_session.model().purchase_state, &"pending")
	_purchases.state = 99; assert_eq(_session.model().purchase_state, &"unavailable")


func test_billing_presentation_uses_current_observations_not_unattributed_signal_fields() -> void:
	await _online(); _billing.observations = [{"id": "current", "phase": "PAUSED", "reason": "storage"}]
	_billing.recovery_changed.emit("foreign-id", &"CREDIT_OBSERVED"); await _frames()
	assert_false(_session.model().billing.has("foreign-id"))
	assert_eq(_session.model().billing.current.phase, "PAUSED")
	_account.switch("owner-b"); assert_true(_session.model().billing.is_empty())


func test_unknown_prepare_ack_preserves_identity_and_blocks_new_logical_spending() -> void:
	await _online(); _store.simulate_lost_prepare = true
	assert_true(_session.confirm(_session.prepare_confirmation(&"paid", "character", &"drag")))
	await _frames(); assert_eq(_store.records.size(), 1)
	assert_null(_session.prepare_confirmation(&"paid", "character", &"drag"))
	assert_eq(_sent.size(), 2); assert_eq(_store.records.values()[0].meta.postCount, 0)


func test_application_suspension_invalidates_paid_access_without_erasing_earned_ownership() -> void:
	await _online(true)
	_economy.data.unlock("arena", &"frost")
	assert_true(_session.select_content("character", &"drag"))
	_session.notification(Node.NOTIFICATION_APPLICATION_PAUSED)
	assert_false(_session.usable("drag")); assert_eq(_session.loadout().character, &"pulse")
	assert_true(ContentAccess.selectable(_economy, _session, "arena", &"frost"))
	assert_null(_session.model().paid_balance)


func test_stale_list_ack_cannot_unlock_a_newly_preparing_spend() -> void:
	await _online()
	_store.pause = "list"; _session.call("_refresh_records", _session.access_stamp().epoch)
	_store.pause = "prepare"
	assert_true(_session.confirm(_session.prepare_confirmation(&"paid", "character", &"drag")))
	_store.released.emit(); await _frames()
	assert_true(_session.model().spend_pending)
	assert_null(_session.prepare_confirmation(&"paid", "character", &"drag"))


func test_dialog_cancel_retires_queued_confirmation_without_canceling_newer_user_choice() -> void:
	await _online()
	var ticket: RefCounted = _session.prepare_confirmation(&"paid", "character", &"drag")
	_session.cancel_confirmation(ticket); assert_false(_session.confirm(ticket))
	assert_true(_store.records.is_empty()); assert_false(_store.trace.has("prepare"))
	var old: RefCounted = _session.prepare_confirmation(&"paid", "character", &"drag")
	var current: RefCounted = _session.prepare_confirmation(&"paid", "character", &"drag")
	_session.cancel_confirmation(old)
	assert_true(_session.confirm(current)); await _frames()
	assert_eq(_store.records.size(), 1); assert_eq(_store.records.values()[0].meta.postCount, 1)
