extends RefCounted

## Test-only legacy delivery boundary; production coordination is tested separately.
class MockBridge:
	extends "res://test/test_google_play_purchase_backend.gd".MockBridge
	var consumptions: Array[String] = []
	var observer: Callable
	func set_coin_observer(callback: Callable) -> void: observer = callback
	func shutdown() -> void:
		observer = Callable(); super.shutdown()
	func purchase_attributed(id: StringName, offer: Dictionary, context: Dictionary, completed: Callable) -> Dictionary:
		var wrapped: Callable = func(response: Dictionary) -> void:
			if response.get("response_code", -1) != 0: completed.call(response)
			else:
				var entries: Variant = response.get("purchases", [])
				if not entries is Array: completed.call(response); return
				for entry: Variant in entries:
					if entry is Dictionary: observer.call(entry, context)
		return purchase(id, offer, wrapped)
	func consume(identity: String, _completed: Callable) -> void:
		consumptions.append(identity)

## Legacy delivery-boundary harness only; real coordinator durability/attribution have separate tests.
class LegacyCoinHarness extends Node:
	var backend: RefCounted
	var service: Node
	var pending: String = ""
	func is_available() -> bool: return true
	func idle() -> void: pass
	func flow_finished(_token: int, _cancelled: bool) -> void: pass
	func begin(token: int, sku: StringName) -> bool:
		pending = ""
		var offer: Dictionary = backend.checkout_offer(sku)
		if offer.is_empty(): service.coordinated_purchase(token, &"blocked"); return true
		backend.purchase_attributed(token, sku, {"option": offer.purchase_option_id, "offer": "", "handle": "synthetic",
			"binding": "b".repeat(64), "profile": "a".repeat(64), "flow": token})
		return true
	func _ready() -> void: backend.coin_observed.connect(_entry)
	func _entry(entry: Dictionary, context: Dictionary) -> void:
		if not context.is_empty() and context.get("flow") != backend.get("_token"): return
		var ids: Variant = entry.get("product_ids", [])
		if not ids is Array and not ids is PackedStringArray: return
		if ids.size() != 1: return
		var sku: StringName = StringName(ids[0])
		if not backend._valid_purchase(entry, sku): return
		var state: int = entry.get("purchase_state", 0)
		var token: int = backend.get("_token")
		if context.is_empty() and state != 1: return
		if state == 2:
			pending = entry.purchase_token; backend.purchase_pending.emit(token)
		elif state == 1 and (pending.is_empty() or pending == entry.purchase_token):
			backend.verification_required.emit(token, sku, entry.purchase_token)
			if not context.is_empty(): backend.finish_coin_flow(token)
