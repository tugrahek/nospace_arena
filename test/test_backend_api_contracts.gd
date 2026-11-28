extends GutTest

const Contracts = preload("res://scripts/monetization/backend_api_contracts.gd")
const ID: String = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const BINDING: String = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
const DATE: String = "2026-11-28T10:00:00.000Z"


func _wallet() -> Dictionary:
	return {"paidBalance": 0, "version": 0, "status": "active", "updatedAt": null}


func _credit() -> Dictionary:
	return {"purchaseId": BINDING, "coins": 500, "balanceAfter": 500, "walletVersion": 1}


func _status() -> Dictionary:
	return {"intentId": ID, "intentStatus": "open", "expiresAt": DATE, "wallet": _wallet(),
		"historicalCredit": null, "purchaseStatus": null, "consumptionStatus": null}


func test_exact_five_request_contracts() -> void:
	var fixtures: Array = [
		[&"binding", {}, HTTPClient.METHOD_POST, "/v1/account-binding"],
		[&"intent", {"sku": "coins_500"}, HTTPClient.METHOD_POST, "/v1/checkout-intents"],
		[&"verify", {"intentId": ID, "sku": "coins_500", "purchaseToken": "synthetic-token"}, HTTPClient.METHOD_POST, "/v1/purchases/verify"],
		[&"wallet", {}, HTTPClient.METHOD_GET, "/v1/paid-wallet"],
		[&"status", {"intentId": ID}, HTTPClient.METHOD_GET, "/v1/checkout-intents/" + ID + "/status"],
	]
	for fixture: Array in fixtures:
		var request: Dictionary = Contracts.request(fixture[0], fixture[1])
		assert_eq(request.method, fixture[2])
		assert_eq(request.path, fixture[3])
		if fixture[2] == HTTPClient.METHOD_GET: assert_eq(request.body.size(), 0)
		else: assert_eq(Contracts.decode(request.body), fixture[1])


func test_request_rejects_authority_fields_wrong_types_and_identifier_injection() -> void:
	for field: String in ["uid", "amount", "package", "environment", "unknown"]:
		assert_true(Contracts.request(&"binding", {field: "forged"}).is_empty())
	for value: Variant in [500, true, null, &"coins_500", "COINS_500", "coins_999"]:
		assert_true(Contracts.request(&"intent", {"sku": value}).is_empty())
	for value: Variant in [ID + "/../wallet", ID + "?uid=other", ID + "\n", ID.to_upper(), "https://evil.invalid", 123, null]:
		assert_true(Contracts.request(&"status", {"intentId": value}).is_empty())
	assert_true(Contracts.request(&"unknown", {}).is_empty())
	assert_true(Contracts.request(&"wallet", []).is_empty())


func test_token_character_and_utf8_body_limits() -> void:
	var fields: Dictionary = {"intentId": ID, "sku": "coins_500", "purchaseToken": "a".repeat(16384)}
	assert_false(Contracts.request(&"verify", fields).is_empty())
	fields.purchaseToken += "a"
	assert_true(Contracts.request(&"verify", fields).is_empty())
	fields.purchaseToken = "界".repeat(12000)
	assert_true(Contracts.request(&"verify", fields).is_empty(), "UTF-8 bytes exceed limit below character cap")
	fields.purchaseToken = "😀".repeat(8193)
	assert_false(Contracts.purchase_token(fields.purchaseToken), "server UTF-16 character semantics")
	for token: Variant in ["", " space", "space ", "line\nbreak", "x" + String.chr(127), false, 123]:
		fields.purchaseToken = token
		assert_true(Contracts.request(&"verify", fields).is_empty())
	# Exact byte boundary: choose a Unicode/ASCII mix with a stable JSON envelope.
	fields.purchaseToken = "x"
	var overhead: int = Contracts.request(&"verify", fields).body.size() - 1
	var remaining: int = Contracts.MAX_REQUEST_BYTES - overhead
	fields.purchaseToken = "界".repeat(floori(float(remaining) / 3.0)) + "a".repeat(remaining % 3)
	assert_eq(Contracts.request(&"verify", fields).body.size(), 32768)
	fields.purchaseToken += "a"
	assert_true(Contracts.request(&"verify", fields).is_empty())


func test_response_byte_boundary_and_invalid_utf8() -> void:
	var json: String = '{"accountBinding":"' + BINDING + '"}'
	var exact: PackedByteArray = (json + " ".repeat(65536 - json.to_utf8_buffer().size())).to_utf8_buffer()
	assert_eq(Contracts.decode(exact), {"accountBinding": BINDING})
	exact.append(32)
	assert_true(Contracts.decode(exact).is_empty())
	for bytes: PackedByteArray in [PackedByteArray([0xC0, 0xAF]), PackedByteArray([0xED, 0xA0, 0x80]), PackedByteArray([0xF4, 0x90, 0x80, 0x80]), PackedByteArray([0xE2, 0x82])]:
		assert_true(Contracts.decode(bytes).is_empty())


func test_strict_json_rejects_duplicate_keys_and_permissive_syntax_without_logging() -> void:
	for json: String in ['{"error":"one","error":"two"}', '{"error":"one","\\u0065rror":"two"}',
		'{"a":1,}', '{"a":01}', '{"a":1.0}', '{"a":1e0}', '{"a":9007199254740991.1}',
		'{"a":9007199254740992}', '{"a":-9007199254740992}', '{"a":true}extra',
		'{"a":"bad\nnewline"}', '{"a":"\\uD800"}', '{"a":"\\uDC00"}', '{"a":"\\z"}',
		'{"a":[]}', '<html>synthetic-secret</html>', '{"a":']:
		assert_true(Contracts.decode(json.to_utf8_buffer()).is_empty())
	assert_eq(Contracts.decode('{"a":"\\uD83D\\uDE00"}'.to_utf8_buffer()), {"a": "😀"})
	assert_eq(Contracts.decode('{"n":9007199254740991}'.to_utf8_buffer()).n, Contracts.MAX_SAFE_INTEGER)


func test_success_binding_intent_and_verify_exact_envelopes() -> void:
	assert_true(Contracts.success(&"binding", {"accountBinding": BINDING}, {}))
	var intent: Dictionary = {"intentId": ID, "sku": "coins_500", "obfuscatedAccountId": BINDING,
		"obfuscatedProfileId": ID, "expiresAt": DATE}
	assert_true(Contracts.success(&"intent", intent, {"sku": "coins_500"}))
	intent.obfuscatedProfileId = BINDING
	assert_false(Contracts.success(&"intent", intent, {"sku": "coins_500"}))
	intent.obfuscatedProfileId = ID
	assert_false(Contracts.success(&"intent", intent, {"sku": "coins_1500"}))
	for outcome: String in ["pending", "cancelled", "review"]:
		assert_true(Contracts.success(&"verify", {"outcome": outcome}, {"sku": "coins_500"}))
		assert_false(Contracts.success(&"verify", {"outcome": outcome, "credit": _credit()}, {"sku": "coins_500"}))
	for outcome: String in ["credited", "already_credited"]:
		assert_true(Contracts.success(&"verify", {"outcome": outcome, "credit": _credit()}, {"sku": "coins_500"}))
		assert_false(Contracts.success(&"verify", {"outcome": outcome, "credit": _credit()}, {"sku": "coins_1500"}))
	assert_false(Contracts.success(&"verify", {"outcome": "success"}, {"sku": "coins_500"}))


func test_wallet_negative_debt_and_exact_missing_projection() -> void:
	assert_true(Contracts.wallet(_wallet()))
	assert_true(Contracts.wallet({"paidBalance": -500, "version": 2, "status": "review_required", "updatedAt": DATE}))
	for field: String in ["paidBalance", "version", "status", "updatedAt"]:
		var data: Dictionary = _wallet()
		data.erase(field)
		assert_false(Contracts.wallet(data))
	for value: Variant in ["0", true, null, 0.5, INF, NAN, 9007199254740992, -9223372036854775807 - 1]:
		var data: Dictionary = _wallet()
		data.paidBalance = value
		assert_false(Contracts.wallet(data))
	var data: Dictionary = _wallet()
	data.version = -1
	assert_false(Contracts.wallet(data))
	data = _wallet(); data.paidBalance = 1
	assert_false(Contracts.wallet(data), "null timestamp cannot disguise malformed balance")
	data = _wallet(); data.status = "unknown"
	assert_false(Contracts.wallet(data))


func test_status_keeps_historical_credit_current_wallet_and_consumption_distinct() -> void:
	var data: Dictionary = _status()
	assert_true(Contracts.success(&"status", data, {"intentId": ID}))
	data.intentStatus = "claimed"
	assert_true(Contracts.success(&"status", data, {"intentId": ID}), "claim-before-credit crash stays unknown")
	data.historicalCredit = _credit(); data.purchaseStatus = "credited"; data.consumptionStatus = "pending"
	assert_false(Contracts.success(&"status", data, {"intentId": ID}), "wallet cannot predate credit")
	data.wallet = {"paidBalance": 500, "version": 1, "status": "active", "updatedAt": DATE}
	assert_true(Contracts.success(&"status", data, {"intentId": ID}))
	data.wallet.paidBalance = 499
	assert_false(Contracts.success(&"status", data, {"intentId": ID}))
	data.wallet.version = 2; data.wallet.paidBalance = -200; data.purchaseStatus = "refunded"
	data.consumptionStatus = "review_required"
	assert_true(Contracts.success(&"status", data, {"intentId": ID}), "historical credit is not current entitlement")
	data.consumptionStatus = "acknowledged"
	assert_false(Contracts.success(&"status", data, {"intentId": ID}))
	data = _status(); data.purchaseStatus = "credited"
	assert_false(Contracts.success(&"status", data, {"intentId": ID}))
	data = _status(); data.intentId = BINDING
	assert_false(Contracts.success(&"status", data, {"intentId": ID}))


func test_error_schema_status_pairs_and_calendar_validation() -> void:
	for status: int in Contracts.ERROR_CODES:
		for code: String in Contracts.ERROR_CODES[status]:
			assert_eq(Contracts.error(status, {"error": code}), code)
	assert_eq(Contracts.error(403, {"error": "unauthenticated"}), "")
	assert_eq(Contracts.error(401, {"error": "unauthenticated", "raw": "synthetic-secret"}), "")
	assert_eq(Contracts.error(401, {"error": true}), "")
	for value: Variant in [DATE + "\n", "2026-02-30T10:00:00.000Z", "2026-11-28T24:00:00.000Z", "2026-11-28T10:00:60.000Z", "2026-11-28", 123, null]:
		assert_false(Contracts.timestamp(value))
	assert_true(Contracts.timestamp("2028-02-29T23:59:59.999Z"))
