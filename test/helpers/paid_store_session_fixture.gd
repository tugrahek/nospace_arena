extends RefCounted

const F = preload("res://test/helpers/purchase_coordinator_fixture.gd")
const P = preload("res://test/helpers/paid_api_fixture.gd")

class EconomyPort extends Node:
	signal unlocks_changed
	signal currency_changed(balance: int)
	var data: SaveData = SaveData.new_default()
	var selections: int = 0
	var purchases: int = 0
	func balance() -> int: return data.currency
	func is_unlocked(kind: String, id: StringName) -> bool: return data.is_unlocked(kind, id)
	func selected_character() -> StringName: return StringName(data.selected_character_id)
	func selected_arena() -> StringName: return StringName(data.selected_arena_id)
	func set_selected_character(id: StringName) -> void: data.selected_character_id = String(id); selections += 1
	func set_selected_arena(id: StringName) -> void: data.selected_arena_id = String(id); selections += 1
	func purchase(kind: String, id: StringName, cost: int) -> bool:
		if data.is_unlocked(kind, id) or not data.spend(cost): return false
		purchases += 1; data.unlock(kind, id); unlocks_changed.emit(); currency_changed.emit(balance()); return true

class Billing extends Node:
	signal recovery_changed(id: String, phase: StringName)
	var observations: Array[Dictionary] = []
	func current_observations() -> Dictionary: return {"ok": true, "records": observations.duplicate(true)}
	func idle() -> void: pass
	func is_available() -> bool: return false

class Purchases extends Node:
	var calls: Array[StringName] = []
	var price: String = "synthetic price"
	var state: int = 2
	func is_available() -> bool: return true
	func products() -> Array[PurchaseProduct]: return [PurchaseProduct.new(&"coins_500", PurchaseProduct.Kind.CONSUMABLE, price)]
	func purchase(sku: StringName) -> int: calls.append(sku); state = 4; return calls.size()

class Wire extends F.Transport:
	var all_wires: Array
	func request_raw(url: String, headers: PackedStringArray, method: int, body: PackedByteArray) -> int:
		all_wires.append(self)
		return super.request_raw(url, headers, method, body)

class SessionPort extends Node:
	signal changed
	var economy: Node
	var equipment: Dictionary = {"character": &"drag", "arena": &"void"}
	var valid: bool = true
	var stamp: Dictionary = {"uid": "owner-a", "generation": 1, "epoch": 1}
	var during_loadout: Callable
	func access_stamp() -> Dictionary: return stamp.duplicate()
	func usable(id: String) -> bool: return valid and id in ["drag", "ember"]
	func loadout() -> Dictionary:
		var result: Dictionary = equipment.duplicate()
		if during_loadout.is_valid(): during_loadout.call()
		return result
	func invalidate() -> void: valid = false; stamp.epoch += 1; changed.emit()

static func full(owned: bool = false, status: String = "active", balance: int = 200) -> Dictionary:
	var result: Dictionary = P.full()
	result.currentWallet.status = status; result.currentWallet.paidBalance = balance
	if not owned: result.items = []; result.currentEntitlementVersion = 0
	else: result.items[0].usable = status == "active"
	return result
