extends RefCounted

const ID: String = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const DATE: String = "2026-11-28T10:00:00.000Z"

static func request() -> Dictionary:
	return {"requestId": ID, "itemKind": "character", "itemId": "drag", "catalogVersion": 1}

static func wallet() -> Dictionary:
	return {"paidBalance": 200, "version": 2, "status": "active", "updatedAt": DATE}

static func right() -> Dictionary:
	return {"itemKind": "character", "itemId": "drag", "status": "active", "version": 1, "updatedAt": DATE, "usable": true}

static func result() -> Dictionary:
	return {"historicalOutcome": {"spendId": "b".repeat(64), "request": request(), "outcome": "purchased", "debit": 300,
		"price": 300, "evaluatedCatalogVersion": 1, "balanceAfter": 200, "walletVersion": 2, "entitlementVersion": 1, "createdAt": DATE},
		"currentWallet": wallet(), "currentEntitlement": right(), "currentEntitlementVersion": 1}

static func full() -> Dictionary:
	return {"currentWallet": wallet(), "currentEntitlementVersion": 1, "items": [right()]}

static func catalog() -> Dictionary:
	return {"catalogVersion": 1, "entries": [{"itemKind": "character", "itemId": "drag", "paidCoins": 300, "enabled": true}]}
