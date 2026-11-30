extends GutTest

const F = preload("res://test/helpers/purchase_coordinator_fixture.gd")
const Contracts = preload("res://scripts/monetization/purchase_recovery_contracts.gd")
const Policy = preload("res://scripts/monetization/purchase_retry_policy.gd")
const Store = preload("res://scripts/monetization/secure_purchase_store.gd")
const ID: String = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

class Plugin extends RefCounted:
	signal recovery_event(request: int, generation: int, kind: String, payload: String)
	var calls: Array[Dictionary] = []
	func recovery(request: int, generation: int, op: String, id: String, revision: int, fields: PackedStringArray) -> void:
		calls.append({"request": request, "generation": generation, "op": op, "id": id, "revision": revision, "fields": fields})


func test_strict_purchase_attribution_rejects_duplicate_keys_coercion_and_arrays_of_products() -> void:
	var entry: Dictionary = F.purchase(ID)
	assert_eq(Contracts.candidate(entry).profile, ID)
	entry.original_json = '{"obfuscatedProfileId":"' + ID + '","obfuscatedProfileId":"' + ID + '","obfuscatedAccountId":"' + "b".repeat(64) + '"}'
	assert_eq(Contracts.candidate(entry).profile, "", "duplicate attribution must never be selected")
	entry = F.purchase(ID); entry.quantity = "1"; assert_true(Contracts.candidate(entry).is_empty())
	entry = F.purchase(ID); entry.purchase_state = true; assert_true(Contracts.candidate(entry).is_empty())
	entry = F.purchase(ID); entry.product_ids.append("coins_1500"); assert_true(Contracts.candidate(entry).is_empty())
	entry = F.purchase(ID)
	entry.original_json = JSON.stringify({"obfuscatedAccountId": "b".repeat(64), "obfuscatedProfileId": ID, "productIds": ["coins_500"]})
	assert_eq(Contracts.candidate(entry).profile, ID)


func test_backoff_uses_monotonic_deadlines_and_reapplies_full_interval_after_restart() -> void:
	var p: Policy = Policy.new()
	for count: int in 5:
		var number: int = count + 1
		var minimum: int = Policy.DELAYS[mini(count, 3)]
		p.clear()
		var remaining: float = p.remaining(ID, number, 1000)
		assert_between(remaining, float(minimum), float(minimum + 5))
		assert_eq(p.remaining(ID, number, 1000 + int(remaining * 1000)), 0.0)
		var restart: Policy = Policy.new()
		assert_eq(restart.remaining(ID, number, 9000000), remaining)
	assert_eq(p.remaining("new", 0, 0), 0.0)


func test_native_bridge_fences_uid_generation_request_and_redacts_unknown_errors() -> void:
	var account: F.Account = F.Account.new(); add_child_autofree(account)
	var plugin: Plugin = Plugin.new()
	var store: Store = Store.new(); store.configure(account, plugin); add_child_autofree(store)
	var results: Array[Dictionary] = []
	_capture(store, results)
	assert_eq(plugin.calls.size(), 1)
	assert_eq(plugin.calls[0].fields, PackedStringArray(), "no caller UID is sent")
	plugin.recovery_event.emit(999, 1, "ok", '{"records":[]}')
	assert_true(results.is_empty())
	account.switch("owner-b")
	assert_eq(results[0].code, "stale_session")
	plugin.recovery_event.emit(1, 1, "ok", '{"records":[]}')
	assert_eq(results.size(), 1)
	_capture(store, results)
	plugin.recovery_event.emit(2, 2, "synthetic-sensitive-error", "synthetic-sensitive-body")
	assert_eq(results.back(), {"ok": false, "code": "storage_unavailable", "data": {}})


func _capture(store: Store, results: Array[Dictionary]) -> void:
	results.append(await store.execute("list"))


func test_desktop_store_is_unavailable_and_never_creates_files_or_sessions() -> void:
	var account: F.Account = F.Account.new(); add_child_autofree(account)
	var store: Store = Store.new(); store.configure(account); add_child_autofree(store)
	assert_false(store.is_available())
	assert_false((await store.execute("list")).ok)
	assert_eq(account.forced.size(), 0)
