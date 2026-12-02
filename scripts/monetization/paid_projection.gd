class_name PaidProjection
extends Node

## Session-local paid projection only. Never writes SaveData, Economy or earned ownership.
const Paid = preload("res://scripts/monetization/paid_api_contracts.gd")
const Common = preload("res://scripts/monetization/backend_api_contracts.gd")
var _account: Node
var _uid: String = ""
var _generation: int = 0
var _wallet: Dictionary = {}
var _catalog: Dictionary = {}
var _items: Dictionary = {}
var _absent: Dictionary = {}
var _version: int = -1
var _complete: bool = false
var _online: bool = false
var _blocked: bool = false
var _connected: bool = false
var _requires_full: bool = true
var _epoch: int = 0
var _tickets: Dictionary = {}
const MAX_PENDING: int = 64

class DispatchTicket extends RefCounted:
	pass


## Injection is pre-tree; existing AccountService is the sole session metadata source.
func configure(account: Node) -> bool:
	if is_inside_tree() or _account != null or account == null: return false
	_account = account
	return true


func _ready() -> void:
	if _account == null: _account = AccountService
	_account.session_changed.connect(_session_changed)
	_session_changed(_account.current_uid(), _account.session_generation())


func _exit_tree() -> void:
	if is_instance_valid(_account): _account.session_changed.disconnect(_session_changed)
	clear()


## Invalidates every outstanding dispatch, preserving session version high-water marks.
func set_offline() -> void:
	_connected = false
	_online = false
	_requires_full = true
	_advance_epoch()


## Connectivity alone is not ownership. Only a new full reconciliation may restore authority.
func set_connected() -> bool:
	if _blocked or not _current(_uid, _generation): return false
	if _connected: return true
	if not _advance_epoch(): return false
	_connected = true
	return true


## Dispatch fencing only; this does not establish paid ownership.
func dispatch_epoch() -> int:
	return _epoch if _connected and not _blocked and _current(_uid, _generation) else 0


## Explicit invalidation cannot reset same-session version or integrity evidence.
func clear() -> void:
	set_offline()


func _advance_epoch() -> bool:
	_tickets.clear()
	if _epoch >= Common.MAX_SAFE_INTEGER:
		_blocked = true
		return false
	_epoch += 1
	return true


func _session_changed(uid: String, generation: int) -> void:
	_wallet = {}; _catalog = {}; _items = {}; _absent = {}; _version = -1
	_complete = false; _blocked = false
	_uid = uid
	_generation = generation
	set_offline()


func _current(uid: String, generation: int) -> bool:
	return is_instance_valid(_account) and _account.is_available() and not uid.is_empty() and \
		uid == _uid and generation == _generation and uid == _account.current_uid() and generation == _account.session_generation()


## Issued at actual HTTP dispatch, never reconstructed from response metadata.
func begin_dispatch(request: int, attempt: int, uid: String, generation: int, operation: StringName, fields: Dictionary = {}) -> RefCounted:
	if _blocked or not _connected or not _current(uid, generation) or _tickets.size() >= MAX_PENDING: return null
	if not Paid.natural(request) or request < 1 or not Paid.natural(attempt) or attempt < 1: return null
	if Paid.request(operation, fields).is_empty(): return null
	var ticket: RefCounted = DispatchTicket.new()
	_tickets[ticket] = {"epoch": _epoch, "uid": uid, "generation": generation, "operation": operation, "fields": fields.duplicate(true)}
	return ticket


## Cancellation and failed HTTP/auth attempts cannot leave reusable delivery authority.
func discard(ticket: RefCounted) -> void:
	_tickets.erase(ticket)


## Consume exactly one native-object identity; caller metadata cannot forge an old dispatch.
func accept(ticket: RefCounted, data: Dictionary) -> bool:
	if not _tickets.has(ticket): return false
	var context: Dictionary = _tickets[ticket]
	_tickets.erase(ticket)
	if _blocked or not _connected or context.epoch != _epoch or not _current(context.uid, context.generation): return false
	if not Paid.success(context.operation, data, context.fields): return false
	if context.operation == &"paid_catalog": return _accept_catalog(data)
	return _accept_rights(data, context.operation == &"paid_entitlements")


func _accept_catalog(data: Dictionary) -> bool:
	if not _catalog.is_empty():
		if data.catalogVersion < _catalog.catalogVersion: return false
		if data.catalogVersion == _catalog.catalogVersion and _catalog_map(data) != _catalog_map(_catalog): return _conflict()
	_catalog = data.duplicate(true)
	return true


func _catalog_map(value: Dictionary) -> Dictionary:
	var result: Dictionary = {}
	for e: Dictionary in value.entries: result[e.itemId] = e
	return result


func _conflict() -> bool:
	_blocked = true
	_online = false
	return false


## Validate the entire candidate before atomically replacing any active snapshot.
func _accept_rights(data: Dictionary, full: bool) -> bool:
	var w: Dictionary = data.currentWallet
	var version: int = int(data.currentEntitlementVersion)
	if not _wallet.is_empty():
		if w.version < _wallet.version: return false
		if w.version == _wallet.version and w != _wallet: return _conflict()
	if version < _version: return false
	var incoming: Dictionary = {}
	if full:
		for e: Dictionary in data.items: incoming[e.itemId] = _intrinsic(e)
	elif data.currentEntitlement != null:
		incoming[data.currentEntitlement.itemId] = _intrinsic(data.currentEntitlement)
	var next: Dictionary = _items.duplicate(true) if version == _version else {}
	var absent: Dictionary = _absent.duplicate(true) if version == _version else {}
	if version == _version:
		for id: String in incoming:
			if _absent.has(id) or (_items.has(id) and _items[id] != incoming[id]): return _conflict()
		if full:
			for id: String in _items:
				if not incoming.has(id): return _conflict()
		elif data.currentEntitlement == null and _items.has(data.historicalOutcome.request.itemId): return _conflict()
	for id: String in incoming: next[id] = incoming[id]
	if full:
		next = incoming
		for id: String in Paid.ITEMS:
			if not incoming.has(id): absent[id] = true
	elif data.currentEntitlement == null:
		absent[data.historicalOutcome.request.itemId] = true
	var complete: bool = full or (_complete and version == _version)
	_wallet = w.duplicate(true); _items = next; _absent = absent; _version = version
	_complete = complete
	if full: _requires_full = false
	_online = not _requires_full
	return true


## usable is derived from current wallet and intrinsic right status, never cached per item.
func _intrinsic(value: Dictionary) -> Dictionary:
	var result: Dictionary = value.duplicate(true)
	result.erase("usable")
	return result


## Partial replies cannot establish a complete ownership view. Refresh the full snapshot first.
func usable(item_id: String) -> bool:
	return not _blocked and _connected and not _requires_full and _online and _complete and _current(_uid, _generation) and \
		not _wallet.is_empty() and _wallet.status == "active" and _items.has(item_id) and _items[item_id].status == "active"


## Defensive display copy; authority is available only through usable() in a current online session.
func snapshot() -> Dictionary:
	if not _current(_uid, _generation): return {}
	return {"wallet": _wallet.duplicate(true), "catalog": _catalog.duplicate(true), "entitlementVersion": _version,
		"items": _items.duplicate(true), "complete": _complete, "online": _online and not _blocked, "reviewRequired": _blocked}
