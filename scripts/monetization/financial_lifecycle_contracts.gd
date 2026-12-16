class_name FinancialLifecycleContracts
extends RefCounted
## Pure version-two validation only. This module does not enable a route or paid access.

const Common = preload("res://scripts/monetization/backend_api_contracts.gd")
const Paid = preload("res://scripts/monetization/paid_api_contracts.gd")
const FORMAT: String = "nospace:paid-projection:v2"


## Version-one result validation remains exact; only the explicit version-two envelope is removed.
static func result(value: Variant) -> bool:
	if not Common.exact(value, ["format", "historicalOutcome", "currentWallet", "currentEntitlement", "currentEntitlementVersion", "currentEligibilityVersion"]): return false
	if value.format != FORMAT: return false
	if not Paid.natural(value.currentEligibilityVersion): return false
	var legacy: Dictionary = value.duplicate(true)
	legacy.erase("format")
	legacy.erase("currentEligibilityVersion")
	return Paid.result(legacy)


## The account version is an event sequence. It can exceed the number of current items.
static func projection(value: Variant) -> bool:
	if not Common.exact(value, ["format", "currentWallet", "currentEntitlementVersion", "currentEligibilityVersion", "items"]): return false
	if value.format != FORMAT or not Common.wallet(value.currentWallet): return false
	if not Paid.natural(value.currentEligibilityVersion): return false
	if not Paid.natural(value.currentEntitlementVersion) or not value.items is Array or value.items.size() > 4: return false
	if (value.currentEntitlementVersion == 0) != value.items.is_empty(): return false
	var identities: Dictionary = {}
	var versions: Dictionary = {}
	for entry: Variant in value.items:
		if not Paid.entitlement(entry, value.currentWallet, int(value.currentEntitlementVersion)): return false
		if identities.has(entry.itemId) or versions.has(entry.version): return false
		identities[entry.itemId] = true
		versions[entry.version] = true
	return true
