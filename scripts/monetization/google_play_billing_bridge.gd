class_name GooglePlayBillingBridge
extends RefCounted

## Owns the vendor client and freezes each request's callback at dispatch time.
const Client = preload("res://addons/GodotGooglePlayBilling/BillingClient.gd")
const SESSION_NONCE_BYTES: int = 16
var _client: Node
var _links: Dictionary = {}
var _session: String = Crypto.new().generate_random_bytes(SESSION_NONCE_BYTES).hex_encode()
var _purchase_sequence: int = 0
var _coin_observer: Callable
var _coin_contexts: Dictionary = {}


## Installed once by the consumable coordinator path; unmatched purchases remain recovery candidates.
func set_coin_observer(observer: Callable) -> void:
	_coin_observer = observer
	if _client != null and observer.is_valid() and not _links.has(&"on_purchase_updated"):
		_link(&"on_purchase_updated", _route_coin.bind(Callable()))


func purchase_attributed(id: StringName, offer: Dictionary, context: Dictionary, completed: Callable) -> Dictionary:
	if not BackendApiContracts.opaque(context.get("binding")) or not BackendApiContracts.opaque(context.get("profile")):
		return {"response_code": -1}
	if _coin_contexts.size() >= 128 or _coin_contexts.has(context.profile): return {"response_code": -1}
	_coin_contexts[context.profile] = context.duplicate(true)
	_link(&"on_purchase_updated", _route_coin.bind(completed))
	_client.set_obfuscated_account_id(context.binding)
	_client.set_obfuscated_profile_id(context.profile)
	return _client.purchase(String(id), offer.purchase_option_id, offer.get("offer_id", "") if offer.get("offer_id") != null else "")


## Desktop execution never constructs the vendor JNI client.
func is_native_available() -> bool:
	return OS.get_name() == "Android" and Engine.has_singleton("GodotGooglePlayBilling")


## Installs connection listeners before starting the native connection.
func initialize(connected: Callable, failed: Callable, disconnected: Callable) -> void:
	if not is_native_available():
		failed.call(-1, "native_unavailable")
		return
	if _client == null:
		_client = Client.new()
	if _coin_observer.is_valid(): _link(&"on_purchase_updated", _route_coin.bind(Callable()))
	_link(&"connected", connected)
	_link(&"connect_error", failed)
	_link(&"disconnected", disconnected)
	_client.start_connection()


## Requests only INAPP metadata; the backend supplies configured identifiers.
func query_products(ids: PackedStringArray, completed: Callable) -> void:
	_link(&"query_product_details_response", completed, CONNECT_ONE_SHOT)
	_client.query_product_details(ids, Client.ProductType.INAPP)


## Launches the exact queried one-time offer and keeps its listener through pending.
func purchase(id: StringName, offer: Dictionary, completed: Callable) -> Dictionary:
	_purchase_sequence += 1
	var marker: String = (_session + ":" + str(_purchase_sequence)).sha256_text()
	_link(&"on_purchase_updated", _route_purchase.bind(completed, marker))
	# The vendor exposes no request token. An opaque account-attribution marker correlates
	# this flow; it is not account authentication. Billing 9.1.0 exposes it in original_json.
	_client.set_obfuscated_account_id(marker)
	var option_id: Variant = offer.get("purchase_option_id")
	var offer_id: Variant = offer.get("offer_id")
	return _client.purchase(String(id), str(option_id) if option_id != null else "",
		str(offer_id) if offer_id != null else "")


## Retires the purchase listener before the service can begin another request.
func finish_purchase() -> void:
	_unlink(&"on_purchase_updated")
	if _client != null:
		_client.set_obfuscated_account_id("")
		_client.set_obfuscated_profile_id("")
		if _coin_observer.is_valid(): _link(&"on_purchase_updated", _route_coin.bind(Callable()))


## Owned queries provide untrusted recovery candidates, never proof of delivery.
func query_owned(completed: Callable) -> void:
	_link(&"query_purchases_response", completed, CONNECT_ONE_SHOT)
	_client.query_purchases(Client.ProductType.INAPP)


## Acknowledgement responses contain the Google purchase token, not a request token.
func acknowledge(transaction_id: String, completed: Callable) -> void:
	_link(&"acknowledge_purchase_response", completed)
	_client.acknowledge_purchase(transaction_id)


## Disconnects every owned listener and frees the otherwise unparented vendor Node.
func shutdown() -> void:
	_coin_observer = Callable()
	if _client == null:
		return
	for signal_name: StringName in _links.keys():
		_unlink(signal_name)
	_client.set_obfuscated_account_id("")
	_client.set_obfuscated_profile_id("")
	_coin_contexts.clear()
	_client.end_connection()
	_client.free()
	_client = null


func _link(signal_name: StringName, callback: Callable, flags: int = 0) -> void:
	_unlink(signal_name)
	_links[signal_name] = callback
	_client.connect(signal_name, callback, flags)


func _unlink(signal_name: StringName) -> void:
	if _links.has(signal_name) and _client.is_connected(signal_name, _links[signal_name]):
		_client.disconnect(signal_name, _links[signal_name])
	_links.erase(signal_name)


func _route_purchase(response: Dictionary, completed: Callable, marker: String) -> void:
	_route_coin(response, Callable())
	if response.get("response_code", -1) != Client.BillingResponseCode.OK:
		completed.call(response)
		return
	var matching: Array = []
	var purchases: Variant = response.get("purchases", [])
	if not purchases is Array:
		return
	for purchase_data: Variant in purchases:
		if not purchase_data is Dictionary:
			continue
		var parser: JSON = JSON.new()
		if parser.parse(str(purchase_data.get("original_json", ""))) != OK:
			continue  # Invalid input is ignored without logging sensitive purchase data.
		var original: Variant = parser.data
		if original is Dictionary and original.get("obfuscatedAccountId", "") == marker:
			matching.append(purchase_data)
	if not matching.is_empty():
		var correlated: Dictionary = response.duplicate(true)
		correlated["purchases"] = matching
		completed.call(correlated)


func _route_coin(response: Dictionary, completed: Callable) -> void:
	if response.get("response_code", -1) != Client.BillingResponseCode.OK:
		if completed.is_valid(): completed.call(response)
		return
	var entries: Variant = response.get("purchases", [])
	if not entries is Array or not _coin_observer.is_valid(): return
	for entry: Variant in entries:
		if not entry is Dictionary: continue
		var ids: Variant = entry.get("product_ids", [])
		if not ids is Array and not ids is PackedStringArray: continue
		var coin: bool = false
		for id: Variant in ids:
			if id is String and BackendApiContracts.COINS.has(id): coin = true
		if not coin: continue
		var candidate: Dictionary = PurchaseRecoveryContracts.candidate(entry)
		var context: Dictionary = _coin_contexts.get(candidate.get("profile", ""), {})
		_coin_observer.call(entry.duplicate(true), context.duplicate(true))
