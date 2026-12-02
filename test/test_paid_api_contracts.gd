extends GutTest

const Paid = preload("res://scripts/monetization/paid_api_contracts.gd")
const Common = preload("res://scripts/monetization/backend_api_contracts.gd")
const F = preload("res://test/helpers/paid_api_fixture.gd")

func test_four_contracts_and_identity_binding() -> void:
	for pair: Array in [[&"paid_catalog", {}, F.catalog()], [&"paid_entitlements", {}, F.full()],
		[&"paid_unlock", F.request(), F.result()], [&"paid_receipt", {"requestId": F.ID}, F.result()]]:
		assert_false(Paid.request(pair[0], pair[1]).is_empty())
		assert_true(Paid.success(pair[0], pair[2], pair[1]))
	var changed: Dictionary = F.request(); changed.itemId = "halt"
	assert_false(Paid.success(&"paid_unlock", F.result(), changed))
	assert_false(Paid.success(&"paid_receipt", F.result(), {"requestId": "c".repeat(64)}))
	for key: String in ["uid", "price", "balance", "ownership", "environment"]:
		var forged: Dictionary = F.request(); forged[key] = "forged"
		assert_true(Paid.request(&"paid_unlock", forged).is_empty())
	assert_true(Paid.request(&"paid_receipt", {"requestId": F.ID + "/../x"}).is_empty())

func test_strict_schema_relationships_and_safe_integer_boundaries() -> void:
	for value: Variant in [true, null, "1", -1, 0.5, 9007199254740992]:
		var request: Dictionary = F.request(); request.catalogVersion = value
		assert_false(Paid.unlock_request(request))
		var r: Dictionary = F.result(); r.currentEntitlementVersion = value
		assert_false(Paid.result(r))
	for path: String in ["enum", "timestamp", "debit", "balance", "walletVersion", "entitlementVersion", "usable", "extra"]:
		var r: Dictionary = F.result()
		match path:
			"enum": r.currentEntitlement.status = "owned"
			"timestamp": r.historicalOutcome.createdAt = "2026-02-30T00:00:00.000Z"
			"debit": r.historicalOutcome.debit = 0
			"balance": r.currentWallet.paidBalance = 201
			"walletVersion": r.currentWallet.version = 1
			"entitlementVersion": r.currentEntitlementVersion = 0
			"usable": r.currentEntitlement.usable = false
			"extra": r.uid = "forged"
		assert_false(Paid.result(r), path)
	var debt: Dictionary = F.result(); debt.currentWallet.paidBalance = -10; debt.currentWallet.version = 3
	assert_true(Paid.result(debt), "signed debt does not invent new server ownership policy")

func test_bounded_arrays_duplicate_items_and_complete_versions() -> void:
	assert_true(Paid.entitlements({"currentWallet": {"paidBalance": 0, "version": 0, "status": "active", "updatedAt": null}, "currentEntitlementVersion": 0, "items": []}))
	var catalog: Dictionary = F.catalog(); catalog.entries.append(catalog.entries[0].duplicate())
	assert_false(Paid.catalog(catalog))
	var full: Dictionary = F.full(); full.items.append(F.right()); full.currentEntitlementVersion = 2
	assert_false(Paid.entitlements(full))
	full = F.full(); full.items[0].version = 2
	assert_false(Paid.entitlements(full))
	assert_true(Common.decode('{"a":[1,2,3,4]}'.to_utf8_buffer()).has("a"))
	for text: String in ['{"a":[1,2,3,4,5]}', '{"a":[1,]}', '{"a":[{"x":1,"x":2}]}', '{"a":[9007199254740992]}']:
		assert_true(Common.decode(text.to_utf8_buffer()).is_empty())

func test_genuine_multibyte_utf8_and_parser_security() -> void:
	var unicode: String = String.chr(0x011f) + String.chr(0x754c) + String.chr(0x1f680)
	var bytes: PackedByteArray = JSON.stringify({"a": [unicode]}).to_utf8_buffer()
	assert_gt(bytes.size(), bytes.get_string_from_utf8().length())
	assert_eq(Common.decode(bytes).a[0], unicode)
	assert_true(Common.decode(PackedByteArray([123,34,97,34,58,34,195,40,34,125])).is_empty())
	assert_true(Common.decode('{"a":[{"x":1,"\u0078":2}]}'.to_utf8_buffer()).is_empty())
	assert_true(Common.decode(("{\"a\":" + "[".repeat(12) + "0" + "]".repeat(12) + "}").to_utf8_buffer()).is_empty())
	assert_true(Common.decode(" ".repeat(65537).to_utf8_buffer()).is_empty())

func test_all_business_outcomes_and_revocation() -> void:
	for outcome: String in ["already-owned", "insufficient-balance", "catalog-changed"]:
		var r: Dictionary = F.result(); r.historicalOutcome.outcome = outcome; r.historicalOutcome.debit = 0
		if outcome == "insufficient-balance": r.historicalOutcome.price = 300
		if outcome == "catalog-changed": r.historicalOutcome.price = null
		assert_true(Paid.result(r), outcome)
	for status: String in ["revoked", "review_required"]:
		var r: Dictionary = F.result(); r.currentEntitlement.status = status; r.currentEntitlement.usable = false
		assert_true(Paid.result(r))
		r.currentEntitlement.usable = true
		assert_false(Paid.result(r))
