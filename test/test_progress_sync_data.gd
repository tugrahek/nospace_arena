extends GutTest


func test_merge_laws_and_zero_canonicalization() -> void:
	var samples: Array[Dictionary] = [{}, {"c01": 1}, {"c01": 3, "c02": 1}, {"c03": 2}, {"c01": 0}]
	for a: Dictionary in samples:
		assert_eq(ProgressSyncData.merge(a, a), ProgressSyncData.merge({}, a))
		for b: Dictionary in samples:
			assert_eq(ProgressSyncData.merge(a, b), ProgressSyncData.merge(b, a))
			for c: Dictionary in samples:
				assert_eq(ProgressSyncData.merge(ProgressSyncData.merge(a, b), c),
					ProgressSyncData.merge(a, ProgressSyncData.merge(b, c)))


func test_catalog_invalid_values_and_financial_fields_reject() -> void:
	assert_eq(ContentCatalog.LEVELS.size(), 12)
	for invalid: Variant in [[], null, {"c99": 1}, {"c01": -1}, {"c01": 4}, {"c01": 1.5}, {"c01": true}]:
		assert_false(ProgressSyncData.stars_valid(invalid))
	for key: String in ["currency", "unlocked", "iap_entitlements", "iap_transactions", "boost_charges",
		"supply_boxes", "supply_acquisition_days", "last_claim_epoch_day", "rewarded_mission_bonus_epoch_day", "mission_progress"]:
		assert_false(ProgressSyncData.stars_valid({key: 1}))
	var value: Dictionary = {"schema": 1, "catalog": 1, "uid": "sync-a", "revision": 1, "stars": {"c01": 1}}
	value.currency = 10
	assert_false(ProgressSyncData.projection_valid(value, "sync-a"))
	assert_eq(ProgressSyncData.request({"c01": 3}), {"schema": 1, "catalog": 1, "stars": {"c01": 3}})


func test_response_revision_status_and_owner_guard_is_pure() -> void:
	var old: Dictionary = {"schema": 1, "catalog": 1, "uid": "sync-a", "revision": 3, "stars": {"c01": 3}}
	var before: Dictionary = old.duplicate(true)
	assert_true(ProgressSyncData.follows(old, "sync-a", old))
	for revision: int in [2, 3, 4]:
		var lower: Dictionary = old.duplicate(true)
		lower.revision = revision; lower.stars.c01 = 2
		assert_false(ProgressSyncData.follows(lower, "sync-a", old))
	assert_false(ProgressSyncData.follows(old, "sync-b", {}))
	assert_eq(old, before)
	var higher: Dictionary = old.duplicate(true)
	higher.revision = 4; higher.stars["c02"] = 2
	assert_true(ProgressSyncData.follows(higher, "sync-a", old))


func test_capsule_cannot_contain_purchase_or_unbound_pending() -> void:
	var capsule: Dictionary = ProgressSyncData.empty_capsule()
	assert_true(ProgressSyncData.capsule_valid(capsule))
	capsule.pending = {"c01": 1}
	assert_false(ProgressSyncData.capsule_valid(capsule))
	capsule.owner = "sync-a"
	assert_true(ProgressSyncData.capsule_valid(capsule))
	capsule.iap_entitlements = []
	assert_false(ProgressSyncData.capsule_valid(capsule))
