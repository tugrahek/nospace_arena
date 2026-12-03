extends RefCounted

const H = preload("res://test/helpers/paid_store_session_fixture.gd")
const F = preload("res://test/helpers/purchase_coordinator_fixture.gd")


class Account extends F.Account:
	signal availability_changed(available: bool)
	var available: bool = true
	var signs: int = 0
	func is_available() -> bool: return available
	func sign_in() -> int: signs += 1; return signs
	func sign_out() -> int: signs += 1; switch(""); return signs


class Purchases extends H.Purchases:
	signal initialization_completed(available: bool)
	signal products_queried(token: int)
	signal purchase_pending(token: int, id: StringName)
	signal purchase_cancelled(token: int, id: StringName)
	signal purchase_failed(token: int, id: StringName, reason: StringName)
	signal request_failed(token: int, op: StringName, reason: StringName)
	signal restore_completed(token: int)
	func query_products() -> int: products_queried.emit(1); return 1


class Store extends "res://scripts/ui/store.gd":
	var fixture_session: PaidStoreSession
	var fixture_purchases: Node
	var fixture_account: Node
	func _session_owner() -> PaidStoreSession: return fixture_session
	func _purchase_owner() -> Node: return fixture_purchases
	func _account_owner() -> Node: return fixture_account


## Test-only model gate; the production owner/constant remain disabled and unchanged.
class Session extends PaidStoreSession:
	var mock_controls: bool = false
	func model() -> Dictionary:
		var result: Dictionary = super.model().duplicate(true)
		result.real_purchases_enabled = mock_controls
		return result
