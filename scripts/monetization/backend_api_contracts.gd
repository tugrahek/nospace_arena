class_name BackendApiContracts
extends RefCounted

## Exact DTOs only. Validating a response never grants currency or authority.
const MAX_REQUEST_BYTES: int = 32768
const MAX_RESPONSE_BYTES: int = 65536
const MAX_TOKEN_CHARACTERS: int = 16384
const MAX_SAFE_INTEGER: int = 9007199254740991
const COINS: Dictionary = {"coins_500": 500, "coins_1500": 1500, "coins_4000": 4000}
const ERROR_CODES: Dictionary = {
	400: ["invalid-request"], 401: ["unauthenticated"], 404: ["not-found"],
	405: ["method-not-allowed"], 413: ["request-too-large"], 415: ["unsupported-media-type"],
	409: ["request-conflict", "spending-review-required", "audit-limit-exceeded", "allocation-limit-exceeded"],
	429: ["rate-limited"], 503: ["authentication-unavailable", "temporarily-unavailable", "service-not-configured", "catalog-unavailable", "spending-unavailable"],
}


## Constructs only fixed routes, with no client authority fields or query strings.
static func request(operation: StringName, fields: Variant) -> Dictionary:
	var keys: Array = []
	var path: String = ""
	var method: int = HTTPClient.METHOD_POST
	match operation:
		&"binding": path = "/v1/account-binding"
		&"intent":
			path = "/v1/checkout-intents"
			keys = ["sku"]
		&"verify":
			path = "/v1/purchases/verify"
			keys = ["intentId", "sku", "purchaseToken"]
		&"wallet":
			path = "/v1/paid-wallet"
			method = HTTPClient.METHOD_GET
		&"status":
			keys = ["intentId"]
			method = HTTPClient.METHOD_GET
		_: return {}
	if not exact(fields, keys): return {}
	if keys.has("sku") and (not fields.sku is String or not COINS.has(fields.sku)): return {}
	if keys.has("intentId") and not opaque(fields.intentId): return {}
	if operation == &"verify" and not purchase_token(fields.purchaseToken): return {}
	if operation == &"status": path = "/v1/checkout-intents/%s/status" % fields.intentId
	var body: PackedByteArray = JSON.stringify(fields).to_utf8_buffer() if method == HTTPClient.METHOD_POST else PackedByteArray()
	if body.size() > MAX_REQUEST_BYTES: return {}
	return {"method": method, "path": path, "body": body, "fields": fields.duplicate(true)}


## Rejects permissive JSON syntax, duplicate keys, invalid UTF-8 and unsafe numeric lexemes.
static func decode(bytes: PackedByteArray) -> Dictionary:
	if bytes.size() > MAX_RESPONSE_BYTES or not _utf8(bytes): return {}
	var text: String = bytes.get_string_from_utf8()
	var scanner: StrictJson = StrictJson.new(text)
	if not scanner.valid() or not scanner.parsed is Dictionary: return {}
	return scanner.parsed


## Success validators never collapse original credit into the current wallet.
static func success(operation: StringName, data: Variant, fields: Dictionary) -> bool:
	match operation:
		&"binding": return exact(data, ["accountBinding"]) and opaque(data.accountBinding)
		&"intent":
			return exact(data, ["intentId", "sku", "obfuscatedAccountId", "obfuscatedProfileId", "expiresAt"]) and \
				opaque(data.intentId) and data.sku is String and data.sku == fields.sku and \
				opaque(data.obfuscatedAccountId) and data.obfuscatedProfileId is String and \
				data.obfuscatedProfileId == data.intentId and timestamp(data.expiresAt)
		&"verify":
			if not data is Dictionary or not data.get("outcome") is String: return false
			if data.outcome in ["pending", "cancelled", "review"]: return exact(data, ["outcome"])
			return data.outcome in ["credited", "already_credited"] and exact(data, ["outcome", "credit"]) and \
				credit(data.credit) and data.credit.coins == COINS[fields.sku]
		&"wallet": return wallet(data)
		&"status": return _status(data, fields.intentId)
	return false


## Only fixed backend error schemas/status pairs can trigger authentication recovery.
static func error(status: int, data: Variant) -> String:
	if exact(data, ["error"]) and data.error is String and ERROR_CODES.has(status) and data.error in ERROR_CODES[status]:
		return data.error
	return ""


## A missing wallet is only the server's exact read-only zero projection.
static func wallet(data: Variant) -> bool:
	if not exact(data, ["paidBalance", "version", "status", "updatedAt"]): return false
	if not integer(data.paidBalance) or not integer(data.version) or data.version < 0: return false
	if not data.status is String or data.status not in ["active", "review_required", "closed"]: return false
	if data.updatedAt == null:
		return data.paidBalance == 0 and data.version == 0 and data.status == "active"
	return timestamp(data.updatedAt)


## Original balances can be negative (debt); the server remains the financial authority.
static func credit(data: Variant) -> bool:
	return exact(data, ["purchaseId", "coins", "balanceAfter", "walletVersion"]) and opaque(data.purchaseId) and \
		integer(data.coins) and data.coins in COINS.values() and integer(data.balanceAfter) and \
		integer(data.walletVersion) and data.walletVersion >= 1


static func _status(data: Variant, intent_id: String) -> bool:
	if not exact(data, ["intentId", "intentStatus", "expiresAt", "wallet", "historicalCredit", "purchaseStatus", "consumptionStatus"]): return false
	if data.intentId != intent_id or not data.intentId is String or not timestamp(data.expiresAt): return false
	if not data.intentStatus is String or data.intentStatus not in ["open", "claimed", "cancelled"] or not wallet(data.wallet): return false
	if data.historicalCredit == null:
		return data.purchaseStatus == null and data.consumptionStatus == null
	if data.intentStatus != "claimed" or not credit(data.historicalCredit): return false
	if not data.purchaseStatus is String or data.purchaseStatus not in ["credited", "refunded", "review_required"]: return false
	if not data.consumptionStatus is String or data.consumptionStatus not in ["pending", "consumed", "review_required"]: return false
	var original: Dictionary = data.historicalCredit
	return data.wallet.version >= original.walletVersion and \
		(data.wallet.version != original.walletVersion or data.wallet.paidBalance == original.balanceAfter)


## No bool/string/enum coercion; JSON numbers must be integral and JavaScript-safe.
static func integer(value: Variant) -> bool:
	return (value is int or value is float) and is_finite(float(value)) and value >= -MAX_SAFE_INTEGER and value <= MAX_SAFE_INTEGER and value == int(value)


## Requires all and only the named fields; arrays and coerced map keys are unsupported.
static func exact(value: Variant, keys: Array) -> bool:
	if not value is Dictionary or value.size() != keys.size(): return false
	for key: String in keys:
		if not value.has(key): return false
	return true


## Server IDs are exactly 64 lowercase hexadecimal characters, without trailing controls.
static func opaque(value: Variant) -> bool:
	return value is String and value.length() == 64 and _matches("^[a-f0-9]{64}$", value)


## Mirrors server UTF-16 length and control/whitespace restrictions without logging a token.
static func purchase_token(value: Variant) -> bool:
	if not value is String or value.is_empty() or value.strip_edges() != value: return false
	if value.to_utf16_buffer().size() > MAX_TOKEN_CHARACTERS * 2: return false
	for index: int in value.length():
		if value.unicode_at(index) < 32 or value.unicode_at(index) == 127: return false
	return true


## Accepts only real calendar dates in the backend's canonical UTC millisecond format.
static func timestamp(value: Variant) -> bool:
	if not value is String or not _matches("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$", value): return false
	var year: int = value.substr(0, 4).to_int()
	var month: int = value.substr(5, 2).to_int()
	var day: int = value.substr(8, 2).to_int()
	if year < 1 or month < 1 or month > 12: return false
	var days: Array[int] = [31, 29 if year % 4 == 0 and (year % 100 != 0 or year % 400 == 0) else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
	return day >= 1 and day <= days[month - 1] and value.substr(11, 2).to_int() < 24 and \
		value.substr(14, 2).to_int() < 60 and value.substr(17, 2).to_int() < 60


static func _matches(pattern: String, value: String) -> bool:
	var regex: RegEx = RegEx.new()
	if regex.compile(pattern) != OK: return false
	var found: RegExMatch = regex.search(value)
	return found != null and found.get_string() == value


static func _utf8(bytes: PackedByteArray) -> bool:
	var index: int = 0
	while index < bytes.size():
		var lead: int = bytes[index]
		if lead < 128:
			index += 1
			continue
		var count: int = 2 if lead >= 0xC2 and lead <= 0xDF else (3 if lead >= 0xE0 and lead <= 0xEF else (4 if lead >= 0xF0 and lead <= 0xF4 else 0))
		if count == 0 or index + count > bytes.size(): return false
		for offset: int in range(1, count):
			if bytes[index + offset] < 0x80 or bytes[index + offset] > 0xBF: return false
		var second: int = bytes[index + 1]
		if (lead == 0xE0 and second < 0xA0) or (lead == 0xED and second > 0x9F) or \
			(lead == 0xF0 and second < 0x90) or (lead == 0xF4 and second > 0x8F): return false
		index += count
	return true


## Bounded JSON objects/arrays; noncanonical numbers and duplicate keys are rejected.
class StrictJson extends RefCounted:
	const MAX_DEPTH: int = 8
	const MAX_ARRAY_ITEMS: int = 4
	const MAX_NODES: int = 1024
	var nodes: int = 0
	var array_limit: int = MAX_ARRAY_ITEMS
	var node_limit: int = MAX_NODES
	var text: String
	var position: int = 0
	var parsed: Variant
	func _init(value: String, max_array_items: int = MAX_ARRAY_ITEMS, max_nodes: int = MAX_NODES) -> void:
		text = value
		array_limit = max_array_items; node_limit = max_nodes
	func valid() -> bool:
		if not _value(0): return false
		_space()
		return position == text.length()
	func _space() -> void:
		while position < text.length() and text[position] in [" ", "\t", "\r", "\n"]: position += 1
	func _value(depth: int) -> bool:
		_space()
		nodes += 1
		if position >= text.length() or depth > MAX_DEPTH or nodes > node_limit: return false
		if text[position] == "{": return _object(depth + 1)
		if text[position] == "[": return _array(depth + 1)
		if text[position] == '"':
			var start: int = position
			if not _string(): return false
			parsed = JSON.parse_string(text.substr(start, position - start))
			return true
		for literal: String in ["true", "false", "null"]:
			if text.substr(position, literal.length()) == literal:
				position += literal.length()
				parsed = true if literal == "true" else (false if literal == "false" else null)
				return true
		var start: int = position
		if text[position] == "-": position += 1
		var digits: int = position
		while position < text.length() and text[position] >= "0" and text[position] <= "9": position += 1
		if position == digits or position - digits > 16: return false
		if position - digits > 1 and text[digits] == "0": return false
		parsed = text.substr(start, position - start).to_int()
		return abs(parsed) <= MAX_SAFE_INTEGER
	func _object(depth: int) -> bool:
		position += 1
		_space()
		var seen: Dictionary = {}
		if _take("}"):
			parsed = seen
			return true
		while position < text.length():
			_space()
			var start: int = position
			if not _string(): return false
			var key: String = JSON.parse_string(text.substr(start, position - start))
			if seen.has(key): return false
			_space()
			if not _take(":") or not _value(depth): return false
			seen[key] = parsed
			_space()
			if _take("}"):
				parsed = seen
				return true
			if not _take(","): return false
		return false
	func _array(depth: int) -> bool:
		position += 1
		_space()
		var values: Array = []
		if _take("]"):
			parsed = values
			return true
		while position < text.length():
			if values.size() >= array_limit or not _value(depth): return false
			values.append(parsed)
			_space()
			if _take("]"):
				parsed = values
				return true
			if not _take(","): return false
		return false
	func _string() -> bool:
		if not _take('"'): return false
		while position < text.length():
			var point: int = text.unicode_at(position)
			position += 1
			if point == 34: return true
			if point < 32: return false
			if point != 92: continue
			if position >= text.length(): return false
			var escape: String = text[position]
			position += 1
			if escape in ['"', "\\", "/", "b", "f", "n", "r", "t"]: continue
			if escape != "u": return false
			var code: int = _hex()
			if code < 0 or (code >= 0xDC00 and code <= 0xDFFF): return false
			if code >= 0xD800 and code <= 0xDBFF:
				if not _take("\\") or not _take("u"): return false
				var low: int = _hex()
				if low < 0xDC00 or low > 0xDFFF: return false
		return false
	func _hex() -> int:
		if position + 4 > text.length(): return -1
		var value: String = text.substr(position, 4)
		position += 4
		for character: String in value:
			if not character in "0123456789abcdefABCDEF": return -1
		return value.hex_to_int()
	func _take(character: String) -> bool:
		if position >= text.length() or text[position] != character: return false
		position += 1
		return true
