extends GutTest

const Contracts = preload("res://scripts/monetization/financial_lifecycle_contracts.gd")
const Paid = preload("res://scripts/monetization/paid_api_contracts.gd")


func _projection() -> Dictionary:
	return {"format": Contracts.FORMAT, "currentWallet": {"paidBalance": 500, "version": 4, "status": "active", "updatedAt": "2026-12-14T00:00:00.000Z"},
		"currentEntitlementVersion": 3, "currentEligibilityVersion": 5, "items": [{"itemKind": "character", "itemId": "drag", "status": "active", "version": 3,
		"updatedAt": "2026-12-14T00:00:00.000Z", "usable": true}]}


func test_reacquisition_sequence_does_not_redefine_the_version_one_item_count() -> void:
	var value: Dictionary = _projection()
	assert_true(Contracts.projection(value))
	value.erase("format")
	value.erase("currentEligibilityVersion")
	assert_false(Paid.entitlements(value))


func test_revoked_and_review_rights_cannot_claim_usable() -> void:
	for status: String in ["revoked", "review_required"]:
		var value: Dictionary = _projection()
		value.items[0].status = status
		assert_false(Contracts.projection(value))
		value.items[0].usable = false
		assert_true(Contracts.projection(value))


func test_signed_debt_and_event_versions_preserve_strict_types_and_identity() -> void:
	var value: Dictionary = _projection()
	value.currentWallet.paidBalance = -500
	assert_true(Contracts.projection(value))
	value.currentEntitlementVersion = "3"
	assert_false(Contracts.projection(value))
	value = _projection()
	value.items.append(value.items[0].duplicate(true))
	assert_false(Contracts.projection(value))
	value = _projection()
	value.items[0].version = 4
	assert_false(Contracts.projection(value))
	value = _projection()
	value.token = "forbidden"
	assert_false(Contracts.projection(value))
	value = _projection()
	value.items = []
	assert_false(Contracts.projection(value))
