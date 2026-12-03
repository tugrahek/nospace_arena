class_name StorePaidPresenter
extends RefCounted

## Detached presentation values never grant spending or ownership authority.
static func wallet_key(model: Dictionary) -> String:
	if String(model.get("uid", "")).is_empty(): return "STORE_ACCOUNT_OUT"
	if model.get("connectivity") == &"offline": return "STORE_OFFLINE"
	return {&"loading": "STORE_SYNCING", &"active": "STORE_WALLET_ACTIVE",
		&"review": "STORE_REVIEW", &"closed": "STORE_CLOSED",
		&"unavailable": "STORE_UNAVAILABLE"}.get(model.get("wallet_state"), "STORE_UNKNOWN")


## Observations describe progress, never a local credit or definitive transport failure.
static func recovery_key(model: Dictionary) -> String:
	var phases: Array[String] = []
	for record: Dictionary in model.get("spending", []): phases.append(record.get("phase", ""))
	for record: Dictionary in model.get("billing", {}).values(): phases.append(record.get("phase", ""))
	if "REVIEW" in phases: return "STORE_REVIEW"
	if "PAUSED" in phases: return "STORE_RECOVERY_REQUIRED"
	if "AMBIGUOUS" in phases: return "STORE_AMBIGUOUS"
	for phase: String in phases:
		if phase not in ["RESOLVED", "CREDIT_OBSERVED", "CONSUMED_OBSERVED"]: return "STORE_PENDING"
	if model.get("preparation") == &"preparing": return "STORE_PENDING"
	if model.get("preparation") == &"unavailable": return "STORE_RECOVERY_REQUIRED"
	if model.get("purchase_state") in [&"pending", &"purchasing", &"restoring"]: return "STORE_PENDING"
	if not model.get("journal_available", false) or not model.get("billing_available", false): return "STORE_RECOVERY_UNKNOWN"
	return "STORE_RECOVERY_IDLE"


## Stale catalogs cannot supply a display price or a new checkout.
static func paid_price(model: Dictionary, kind: String, id: StringName) -> Variant:
	if model.get("wallet_state") != &"active" or model.get("connectivity") != &"connected": return null
	for entry: Dictionary in model.get("catalog", {}).get("entries", []):
		if entry.get("itemKind") == kind and entry.get("itemId") == String(id) and entry.get("enabled") == true:
			var price: Variant = entry.get("paidCoins")
			return int(price) if BackendApiContracts.integer(price) and price > 0 else null
	return null


## The production model keeps this closed, including forged disabled-button signals.
static func spending_enabled(model: Dictionary, price: Variant) -> bool:
	return model.get("real_purchases_enabled", false) and price is int and price > 0 and model.get("wallet_state") == &"active" and model.get("connectivity") == &"connected" and model.get("journal_available", false) and not model.get("spend_pending", true) and BackendApiContracts.integer(model.get("paid_balance")) and model.paid_balance >= price
