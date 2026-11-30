extends RefCounted

const F = preload("res://test/helpers/purchase_coordinator_fixture.gd")

class Inbox extends RefCounted:
	signal available
	var items: Array = []
	func push(value: Variant) -> void: items.append(value); _notify.call_deferred()
	func _notify() -> void: available.emit()
	func take() -> Variant:
		if items.is_empty(): await available
		return items.pop_front()

class Wire extends F.Transport:
	var inbox: Inbox
	func request_raw(url: String, headers: PackedStringArray, method: int, body: PackedByteArray) -> int:
		var code: int = super.request_raw(url, headers, method, body)
		inbox.push(self)
		return code

class Billing extends F.Billing:
	var launched: Inbox = Inbox.new()
	func initialize(token: int) -> void: initialized.emit(token, true)
	func query_products(token: int) -> void:
		products_received.emit(token, [PurchaseProduct.new(&"coins_500", PurchaseProduct.Kind.CONSUMABLE)])
	func restore_purchases(token: int) -> void: restore_completed.emit(token)
	func purchase_attributed(token: int, sku: StringName, context: Dictionary) -> void:
		super.purchase_attributed(token, sku, context); launched.push(context)

class NativeStore extends F.NativeStore:
	signal released
	var entered: Inbox = Inbox.new()
	var target: String = ""
	var after_commit: bool = false
	var lose_ack: bool = false
	func hold(operation: String, committed: bool = false) -> void:
		target = operation; after_commit = committed
	func execute(op: String, id: String = "", revision: int = 0, fields: PackedStringArray = []) -> Dictionary:
		var owner: String = account.current_uid()
		var gen: int = account.session_generation()
		var held: bool = op == target
		if held: target = ""
		if held and not after_commit:
			entered.push.call_deferred(op); await released
			if op not in ["late", "quarantine"] and (owner != account.current_uid() or gen != account.session_generation()): return _error()
		var result: Dictionary = await super.execute(op, id, revision, fields)
		if held and after_commit:
			entered.push.call_deferred(op); await released
			if owner != account.current_uid() or gen != account.session_generation(): return _error()
		if lose_ack and op == "late": return _error()
		return result
