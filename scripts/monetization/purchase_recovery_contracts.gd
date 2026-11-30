class_name PurchaseRecoveryContracts
extends RefCounted

## Native/engine DTO validation; none of these observations grant currency or ownership.
const Api = preload("res://scripts/monetization/backend_api_contracts.gd")
const PHASES: Array[String] = ["UNKNOWN", "RESERVED", "LAUNCH_UNKNOWN", "PENDING", "PURCHASED", "SUBMITTING", "AMBIGUOUS", "PAUSED", "REVIEW", "CREDIT_OBSERVED", "CONSUMED_OBSERVED", "USER_CANCELLED"]
const REASONS: Array[String] = ["", "legacy", "transport", "budget", "cancelled", "missing_attribution", "attribution_conflict", "missing_context", "invalid_purchase", "expired", "server_review", "storage"]
const RECORD_KEYS: Array = ["id", "revision", "phase", "reason", "verifyCount", "statusCount", "intentId", "sku", "binding", "profile", "option", "offer", "expiresAt"]


static func record(value: Variant, claim: bool = false) -> bool:
	var keys: Array = RECORD_KEYS.duplicate()
	if claim: keys.append("token")
	if not Api.exact(value, keys): return false
	if not value.id is String or not _hex(value.id, 32): return false
	for field: String in ["phase", "reason", "intentId", "sku", "binding", "profile", "option", "offer", "expiresAt"]:
		if not value[field] is String: return false
	if value.phase not in PHASES or value.reason not in REASONS: return false
	if not Api.integer(value.revision) or value.revision < 1: return false
	if not Api.integer(value.verifyCount) or value.verifyCount < 0 or value.verifyCount > 5: return false
	if not Api.integer(value.statusCount) or value.statusCount < 0 or value.statusCount > 10: return false
	if not Api.opaque(value.intentId) or value.profile != value.intentId or not Api.opaque(value.binding): return false
	if not Api.COINS.has(value.sku) or value.option.is_empty() or value.option.length() > 256 or value.offer.length() > 256: return false
	if not Api.timestamp(value.expiresAt): return false
	return not claim or value.token is String and (value.token.is_empty() or Api.purchase_token(value.token))


static func native_result(operation: String, data: Variant) -> bool:
	if operation == "list":
		if not Api.exact(data, ["records"]) or not data.records is Array or data.records.size() > 128: return false
		var seen: Dictionary = {}
		for entry: Variant in data.records:
			if not record(entry) or seen.has(entry.id): return false
			seen[entry.id] = true
		return true
	if operation == "reserve":
		return Api.exact(data, ["record", "handle"]) and record(data.record) and data.record.phase == "RESERVED" and \
			data.handle is String and data.handle.length() == 36
	if operation in ["late", "quarantine"]: return Api.exact(data, [])
	return record(data, operation == "claim")


## Only non-coerced one-SKU/quantity-one candidates are accepted; attribution is still unverified.
static func candidate(entry: Variant) -> Dictionary:
	if not entry is Dictionary or not entry.get("purchase_token") is String or not Api.purchase_token(entry.purchase_token): return {}
	var ids: Variant = entry.get("product_ids")
	if not ids is Array and not ids is PackedStringArray: return {}
	if ids.size() != 1 or not ids[0] is String or not Api.COINS.has(ids[0]): return {}
	var quantity: Variant = entry.get("quantity")
	var state: Variant = entry.get("purchase_state")
	if not quantity is int and not quantity is float: return {}
	if not state is int and not state is float: return {}
	if quantity != 1 or state not in [1, 2] or entry.get("is_suspended", false) != false: return {}
	var original: Variant = entry.get("original_json")
	var binding: String = ""
	var profile: String = ""
	if original is String and original.to_utf8_buffer().size() <= 65536:
		var parser: PurchaseJson = PurchaseJson.new(original)
		if parser.valid() and parser.parsed is Dictionary:
			var a: Variant = parser.parsed.get("obfuscatedAccountId", "")
			var p: Variant = parser.parsed.get("obfuscatedProfileId", "")
			if a is String and Api.opaque(a): binding = a
			if p is String and Api.opaque(p): profile = p
	return {"token": entry.purchase_token, "sku": ids[0], "binding": binding, "profile": profile,
		"state": "PURCHASED" if state == 1 else "PENDING"}


## Play JSON can include arrays; preserve the API scanner's duplicate-key/string/number checks.
class PurchaseJson extends Api.StrictJson:
	func _value(depth: int) -> bool:
		_space()
		if position >= text.length() or text[position] != "[": return super._value(depth)
		if depth >= MAX_DEPTH: return false
		position += 1; _space()
		var values: Array = []
		if _take("]"): parsed = values; return true
		while values.size() < 128:
			if not _value(depth + 1): return false
			values.append(parsed); _space()
			if _take("]"): parsed = values; return true
			if not _take(","): return false
		return false


static func _hex(value: String, length: int) -> bool:
	if value.length() != length: return false
	for c: String in value:
		if c not in "0123456789abcdef": return false
	return true


## Shared unchanged single-offer constraints for launch preparation and native adapter validation.
static func valid_coin_offer(offer: Dictionary) -> bool:
	var price: Variant = offer.get("formatted_price")
	var currency: Variant = offer.get("price_currency_code")
	var micros: Variant = offer.get("price_amount_micros")
	var option: Variant = offer.get("purchase_option_id")
	var offer_id: Variant = offer.get("offer_id")
	if not price is String or price.strip_edges().is_empty() or not currency is String or currency.length() != 3: return false
	for c: String in currency:
		if c < "A" or c > "Z": return false
	return (micros is int or micros is float) and is_finite(float(micros)) and micros > 0 and micros == int(micros) and \
		option is String and not option.strip_edges().is_empty() and (offer_id == null or offer_id is String)
