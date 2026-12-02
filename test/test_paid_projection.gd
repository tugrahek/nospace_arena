extends GutTest
const PaidView = preload("res://scripts/monetization/paid_projection.gd")
const Service = preload("res://scripts/autoload/AccountService.gd")
const F = preload("res://test/helpers/paid_api_fixture.gd")
class Auth extends "res://scripts/monetization/account_backend.gd":
	var owner: String = "owner-a"
	func initialize(r: int, g: int) -> void: account_event.emit(r, g, &"initialized", "", "")
	func sign_in(r: int, g: int) -> void: account_event.emit(r, g, &"signed_in", owner, "")
	func sign_out(r: int, g: int) -> void: account_event.emit(r, g, &"logged_out", "", "")
var _p: PaidView
var _a: Service
var _auth: Auth
var _sequence: int = 0
var _economy: Dictionary

func before_each() -> void:
	_economy = Economy.get("_data").to_dict().duplicate(true)
	_auth = Auth.new(); _a = Service.new(); _a.configure_backend(_auth); add_child_autofree(_a); _a.sign_in()
	_p = PaidView.new(); _p.configure(_a); add_child_autofree(_p)
	assert_true(_p.set_connected())
	_sequence = 0

func after_each() -> void:
	assert_eq(Economy.get("_data").to_dict(), _economy)
	assert_false(PurchaseService.REAL_PURCHASES_ENABLED)

func _full(data: Dictionary = F.full()) -> bool:
	return _p.accept(_dispatch(&"paid_entitlements"), data)

func _partial(data: Dictionary = F.result()) -> bool:
	return _p.accept(_dispatch(&"paid_receipt", {"requestId": F.ID}), data)

func _dispatch(operation: StringName, fields: Dictionary = {}) -> RefCounted:
	_sequence += 1
	return _p.begin_dispatch(_sequence, 1, _a.current_uid(), _a.session_generation(), operation, fields)

func _catalog(data: Dictionary) -> bool:
	return _p.accept(_dispatch(&"paid_catalog"), data)

func test_full_online_snapshot_and_offline_authority() -> void:
	assert_false(_p.usable("drag")); assert_true(_full()); assert_true(_p.usable("drag"))
	_p.set_offline(); assert_false(_p.usable("drag"))
	assert_true(_p.set_connected()); assert_false(_p.usable("drag"))
	assert_true(_catalog(F.catalog()))
	assert_false(_p.usable("drag"), "catalog response cannot restore paid authority")
	assert_true(_full()); assert_true(_p.usable("drag"))

func test_independent_catalog_wallet_and_entitlement_versions() -> void:
	assert_true(_full())
	var catalog: Dictionary = F.catalog(); catalog.catalogVersion = 10
	assert_true(_catalog(catalog))
	var next: Dictionary = F.full(); next.currentWallet.version = 3; next.currentWallet.paidBalance = -5
	assert_true(_full(next)); assert_eq(_p.snapshot().entitlementVersion, 1)
	assert_eq(_p.snapshot().catalog.catalogVersion, 10); assert_eq(_p.snapshot().wallet.paidBalance, -5)
	assert_false(_full(), "older wallet response cannot regress state")
	assert_eq(_p.snapshot().wallet.version, 3)
	assert_false(_catalog(F.catalog()))

func test_equal_wallet_version_conflict_fails_closed() -> void:
	assert_true(_full()); var bad: Dictionary = F.full(); bad.currentWallet.paidBalance = 201
	assert_false(_full(bad)); assert_false(_p.usable("drag")); assert_true(_p.snapshot().reviewRequired)
	assert_false(_full(), "conflict requires a new explicit session, not silent overwrite")

func test_equal_entitlement_version_status_conflict_fails_closed() -> void:
	assert_true(_full()); var bad: Dictionary = F.full(); bad.items[0].status = "revoked"; bad.items[0].usable = false
	assert_false(_full(bad)); assert_false(_p.usable("drag"))

func test_wallet_changes_recompute_usable_without_item_conflict() -> void:
	assert_true(_full())
	var r: Dictionary = F.result(); r.currentWallet.version = 3; r.currentWallet.status = "review_required"; r.currentEntitlement.usable = false
	assert_true(_partial(r)); assert_false(_p.usable("drag")); assert_false(_p.snapshot().reviewRequired)
	r.currentWallet.version = 4; r.currentWallet.status = "active"; r.currentEntitlement.usable = true
	assert_true(_partial(r)); assert_true(_p.usable("drag"))

func test_partial_historical_purchase_cannot_establish_complete_ownership() -> void:
	assert_true(_partial()); assert_false(_p.snapshot().complete); assert_false(_p.usable("drag"))
	assert_true(_full()); assert_true(_p.usable("drag"))
	var next: Dictionary = F.result(); next.currentWallet.version = 3; next.currentWallet.paidBalance = 100; next.currentEntitlementVersion = 2
	assert_true(_partial(next)); assert_false(_p.snapshot().complete); assert_false(_p.usable("drag"))
	var full: Dictionary = F.full(); full.currentWallet = next.currentWallet; full.currentEntitlementVersion = 2
	var halt: Dictionary = F.right(); halt.itemId = "halt"; halt.version = 2; full.items.append(halt)
	assert_true(_full(full)); assert_true(_p.usable("halt")); assert_true(_p.usable("drag"))

func test_partial_absence_contradiction_and_reversed_order_fail_closed() -> void:
	assert_true(_full()); var r: Dictionary = F.result(); r.historicalOutcome.outcome = "insufficient-balance"
	r.historicalOutcome.debit = 0; r.currentEntitlement = null
	assert_false(_partial(r)); assert_false(_p.usable("drag"))

func test_revoked_and_review_are_never_usable() -> void:
	for status: String in ["revoked", "review_required"]:
		_a.sign_out(); _a.sign_in(); _p.set_connected(); var full: Dictionary = F.full(); full.items[0].status = status; full.items[0].usable = false
		assert_true(_full(full)); assert_false(_p.usable("drag"))

func test_logout_switch_and_same_owner_generation_reject_stale_snapshots() -> void:
	assert_true(_full()); _a.sign_out(); assert_true(_p.snapshot().is_empty()); assert_false(_p.usable("drag"))
	_auth.owner = "owner-b"; _a.sign_in()
	assert_false(_p.accept(_p.begin_dispatch(99, 1, "owner-a", 1, &"paid_entitlements"), F.full()))
	assert_true(_p.snapshot().wallet.is_empty()); assert_true(_p.set_connected()); assert_true(_full())
	_a.sign_out(); _a.sign_in()
	assert_false(_p.accept(_p.begin_dispatch(99, 1, "owner-b", 2, &"paid_entitlements"), F.full()))
	assert_false(_p.usable("drag"))

func test_catalog_same_version_conflict_and_copy_isolation() -> void:
	assert_true(_catalog(F.catalog())); assert_true(_full())
	var copy: Dictionary = _p.snapshot(); copy.wallet.paidBalance = 999; copy.items.drag.status = "revoked"
	assert_eq(_p.snapshot().wallet.paidBalance, 200); assert_true(_p.usable("drag"))
	var bad: Dictionary = F.catalog(); bad.entries[0].paidCoins = 301
	assert_false(_catalog(bad)); assert_false(_p.usable("drag"))

func test_complete_absence_cannot_be_filled_by_same_version_partial() -> void:
	assert_true(_full()); var r: Dictionary = F.result()
	r.historicalOutcome.request.itemId = "halt"; r.currentEntitlement.itemId = "halt"
	assert_false(_partial(r)); assert_false(_p.usable("halt")); assert_false(_p.usable("drag"))

func test_partial_absence_cannot_be_reversed_by_same_version_complete() -> void:
	var r: Dictionary = F.result(); r.historicalOutcome.outcome = "insufficient-balance"; r.historicalOutcome.debit = 0; r.currentEntitlement = null
	assert_true(_partial(r)); assert_false(_p.usable("drag"))
	assert_false(_full()); assert_false(_p.usable("drag"))

func test_r1_late_pre_offline_response_cannot_restore_authority() -> void:
	assert_true(_full())
	var ticket: RefCounted = _dispatch(&"paid_entitlements")
	var late_response: Callable = func() -> bool: return _p.accept(ticket, F.full())
	_p.set_offline()
	assert_false(late_response.call(), "R1: previously dispatched response must be fenced")
	assert_false(_p.usable("drag"), "R1: offline paid authority cannot be resurrected")

func test_offline_reconnect_late_response_and_fresh_full_restoration() -> void:
	assert_true(_full()); var old: RefCounted = _dispatch(&"paid_entitlements")
	_p.set_offline(); assert_true(_p.set_connected()); assert_false(_p.usable("drag"))
	assert_false(_p.accept(old, F.full())); assert_false(_p.usable("drag"))
	assert_true(_full()); assert_true(_p.usable("drag"))

func test_fresh_partial_and_catalog_never_restore_invalidated_rights() -> void:
	assert_true(_full()); _p.set_offline(); _p.set_connected()
	assert_true(_partial()); assert_false(_p.usable("drag"))
	assert_true(_catalog(F.catalog())); assert_false(_p.usable("drag"))
	assert_true(_full()); assert_true(_p.usable("drag"))

func test_repeated_transitions_and_single_use_ticket_identity() -> void:
	assert_true(_full())
	for cycle: int in 3:
		var ticket: RefCounted = _dispatch(&"paid_entitlements")
		_p.set_offline(); _p.set_offline()
		assert_null(_dispatch(&"paid_entitlements"))
		_p.set_connected(); assert_false(_p.accept(ticket, F.full()))
		assert_false(_p.usable("drag"))
		var fresh: RefCounted = _dispatch(&"paid_entitlements")
		assert_true(_p.accept(fresh, F.full())); assert_false(_p.accept(fresh, F.full()))
		assert_true(_p.usable("drag"))
	assert_false(_p.accept(RefCounted.new(), F.full()), "forged token has no delivery authority")

func test_logout_during_reconciliation_invalidates_original_ticket() -> void:
	var ticket: RefCounted = _dispatch(&"paid_entitlements")
	_a.sign_out(); _auth.owner = "owner-b"; _a.sign_in(); _p.set_connected()
	assert_false(_p.accept(ticket, F.full())); assert_false(_p.usable("drag"))
	assert_true(_full()); assert_true(_p.usable("drag"))

func test_offline_preserves_high_water_and_rejects_stale_or_contradictory_full() -> void:
	var current: Dictionary = F.full(); current.currentWallet.version = 3
	assert_true(_full(current)); _p.set_offline(); _p.set_connected()
	assert_false(_full()); assert_eq(_p.snapshot().wallet.version, 3); assert_false(_p.usable("drag"))
	var bad: Dictionary = current.duplicate(true); bad.currentWallet.paidBalance = 201
	assert_false(_full(bad)); assert_true(_p.snapshot().reviewRequired); assert_false(_p.usable("drag"))
	_p.clear(); _p.set_connected()
	assert_false(_full(current), "manual invalidation cannot clear integrity evidence or version marks")

func test_payload_bound_at_dispatch_not_delivery_and_cancelled_ticket_rejected() -> void:
	var fields: Dictionary = {"requestId": F.ID}
	var ticket: RefCounted = _dispatch(&"paid_receipt", fields); fields.requestId = "c".repeat(64)
	assert_true(_p.accept(ticket, F.result())); assert_false(_p.usable("drag"))
	var cancelled: RefCounted = _dispatch(&"paid_entitlements"); _p.discard(cancelled)
	assert_false(_p.accept(cancelled, F.full()))
