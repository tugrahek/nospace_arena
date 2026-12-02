class_name PaidApiContracts
extends RefCounted

## Closed wire contracts only; validation confers no local financial authority.
const Common = preload("res://scripts/monetization/backend_api_contracts.gd")
const ITEMS: Dictionary = {"drag": "character", "halt": "character", "ember": "arena", "frost": "arena"}


static func operation(value: StringName) -> bool:
	return value in [&"paid_catalog", &"paid_unlock", &"paid_receipt", &"paid_entitlements"]


## Only internal paths; immutable spend payload has no owner or price.
static func request(op: StringName, fields: Variant) -> Dictionary:
	var path: String = ""
	var method: int = HTTPClient.METHOD_GET
	match op:
		&"paid_catalog":
			if not Common.exact(fields, []): return {}
			path = "/v1/paid-catalog"
		&"paid_entitlements":
			if not Common.exact(fields, []): return {}
			path = "/v1/paid-entitlements"
		&"paid_receipt":
			if not Common.exact(fields, ["requestId"]) or not Common.opaque(fields.requestId): return {}
			path = "/v1/paid-unlocks/" + fields.requestId
		&"paid_unlock":
			if not unlock_request(fields): return {}
			path = "/v1/paid-unlocks"
			method = HTTPClient.METHOD_POST
		_: return {}
	var body: PackedByteArray = JSON.stringify(fields).to_utf8_buffer() if method == HTTPClient.METHOD_POST else PackedByteArray()
	if body.size() > Common.MAX_REQUEST_BYTES: return {}
	return {"path": path, "method": method, "body": body, "fields": fields.duplicate(true)}


static func natural(value: Variant) -> bool:
	return Common.integer(value) and value >= 0


static func item(value: Variant) -> bool:
	return value is Dictionary and value.get("itemId") is String and ITEMS.has(value.itemId) and \
		value.get("itemKind") is String and ITEMS[value.itemId] == value.itemKind


static func unlock_request(value: Variant) -> bool:
	return Common.exact(value, ["requestId", "itemKind", "itemId", "catalogVersion"]) and \
		Common.opaque(value.requestId) and item(value) and natural(value.catalogVersion) and value.catalogVersion > 0


static func catalog(value: Variant) -> bool:
	if not Common.exact(value, ["catalogVersion", "entries"]) or not natural(value.catalogVersion) or value.catalogVersion < 1: return false
	if not value.entries is Array or value.entries.is_empty() or value.entries.size() > 4: return false
	var seen: Dictionary = {}
	for e: Variant in value.entries:
		if not Common.exact(e, ["itemKind", "itemId", "paidCoins", "enabled"]) or not item(e): return false
		if not natural(e.paidCoins) or e.paidCoins < 1 or not e.enabled is bool or seen.has(e.itemId): return false
		seen[e.itemId] = true
	return true


static func entitlement(e: Variant, wallet: Dictionary, version: int) -> bool:
	return Common.exact(e, ["itemKind", "itemId", "status", "version", "updatedAt", "usable"]) and item(e) and \
		e.status is String and e.status in ["active", "revoked", "review_required"] and natural(e.version) and \
		e.version > 0 and e.version <= version and Common.timestamp(e.updatedAt) and e.usable is bool and \
		e.usable == (wallet.status == "active" and e.status == "active")


static func history(h: Variant) -> bool:
	if not Common.exact(h, ["spendId", "request", "outcome", "debit", "price", "evaluatedCatalogVersion", "balanceAfter", "walletVersion", "entitlementVersion", "createdAt"]): return false
	if not unlock_request(h.request) or not Common.opaque(h.spendId) or not Common.timestamp(h.createdAt): return false
	if not h.outcome is String or h.outcome not in ["purchased", "already-owned", "insufficient-balance", "catalog-changed"]: return false
	for n: Variant in [h.debit, h.balanceAfter, h.walletVersion, h.entitlementVersion]:
		if not natural(n): return false
	if not natural(h.evaluatedCatalogVersion) or h.evaluatedCatalogVersion < 1: return false
	if h.outcome == "catalog-changed":
		if h.price != null: return false
	elif not natural(h.price) or h.price < 1 or h.evaluatedCatalogVersion != h.request.catalogVersion: return false
	if h.outcome == "purchased":
		if h.debit != h.price or h.debit < 1 or h.walletVersion < 1 or h.entitlementVersion < 1: return false
	elif h.debit != 0: return false
	if h.outcome == "insufficient-balance" and h.balanceAfter >= h.price: return false
	return h.outcome != "already-owned" or h.entitlementVersion > 0


static func result(value: Variant) -> bool:
	if not Common.exact(value, ["historicalOutcome", "currentWallet", "currentEntitlement", "currentEntitlementVersion"]): return false
	if not history(value.historicalOutcome) or not Common.wallet(value.currentWallet) or not natural(value.currentEntitlementVersion): return false
	var h: Dictionary = value.historicalOutcome
	var w: Dictionary = value.currentWallet
	if value.currentEntitlementVersion < h.entitlementVersion or w.version < h.walletVersion: return false
	if w.version == h.walletVersion and w.paidBalance != h.balanceAfter: return false
	var e: Variant = value.currentEntitlement
	if e != null:
		if not entitlement(e, w, int(value.currentEntitlementVersion)): return false
		if e.itemId != h.request.itemId or e.itemKind != h.request.itemKind: return false
	return h.outcome not in ["purchased", "already-owned"] or e != null


static func entitlements(value: Variant) -> bool:
	if not Common.exact(value, ["currentWallet", "currentEntitlementVersion", "items"]) or not Common.wallet(value.currentWallet): return false
	if not natural(value.currentEntitlementVersion) or not value.items is Array or value.items.size() > 4: return false
	if value.currentEntitlementVersion != value.items.size(): return false
	var ids: Dictionary = {}
	var versions: Dictionary = {}
	for e: Variant in value.items:
		if not entitlement(e, value.currentWallet, int(value.currentEntitlementVersion)): return false
		if ids.has(e.itemId) or versions.has(e.version): return false
		ids[e.itemId] = true
		versions[e.version] = true
	for n: int in range(1, int(value.currentEntitlementVersion) + 1):
		if not versions.has(n): return false
	return true


## Lookup checks request identity; POST additionally checks every immutable payload field.
static func success(op: StringName, value: Variant, fields: Dictionary) -> bool:
	if request(op, fields).is_empty(): return false
	match op:
		&"paid_catalog": return catalog(value)
		&"paid_entitlements": return entitlements(value)
		&"paid_unlock", &"paid_receipt":
			if not result(value) or value.historicalOutcome.request.requestId != fields.requestId: return false
			return op == &"paid_receipt" or value.historicalOutcome.request == fields
	return false
