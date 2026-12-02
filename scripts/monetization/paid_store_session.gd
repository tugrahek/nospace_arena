class_name PaidStoreSession
extends Node

## Persistent disabled integration owner. Only explicit injected mock transport can be connected.
const Access = preload("res://scripts/meta/content_access.gd")
const Intents = preload("res://scripts/monetization/paid_store_intents.gd")
const Api = preload("res://scripts/monetization/backend_api_client.gd")
const PURCHASE_STATES: Array[StringName] = [&"unavailable", &"initializing", &"idle", &"querying", &"purchasing", &"pending", &"restoring"]
signal changed
var _account: Node
var _economy: Node
var _purchases: Node
var _billing: Node
var _factory: Callable
var _store: Node
var _projection: PaidProjection
var _spending: PaidSpendCoordinator
var _read_api: Api
var _spend_api: Api
var _connectivity: StringName = &"unknown"
var _epoch: int = 0
var _read_request: int = 0
var _fresh: bool = false
var _loading: bool = false
var _unavailable: bool = false
var _equipment: Dictionary = {}
var _intents: Intents = Intents.new()
var _journal_ready: bool = false
var _locked: bool = true
var _records: Array[Dictionary] = []
var _preparation: StringName = &""
var _billing_states: Dictionary = {}
var _journal_round: int = 0
var _billing_ready: bool = false


## Dependencies are locked before entry; mocks never select a production transport/provider.
func configure(account: Node, economy: Node, purchases: Node, billing: Node,
		factory: Callable = Callable(), store: Node = null) -> bool:
	if is_inside_tree() or _account != null or account == null or economy == null: return false
	_account = account; _economy = economy; _purchases = purchases; _billing = billing
	_factory = factory; _store = store
	return true


func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	_projection = PaidProjection.new(); _projection.configure(_account)
	_read_api = Api.new(); _spend_api = Api.new()
	var origin: String = Api.MOCK_ORIGIN if _factory.is_valid() else Api.TRUSTED_ORIGIN
	_read_api.configure(_account, _factory, origin); _read_api.configure_projection(_projection)
	_spend_api.configure(_account, _factory, origin)
	if _store == null:
		_store = SecurePaidSpendStore.new(); _store.configure(_account)
	_spending = PaidSpendCoordinator.new(); _spending.configure(_account, _spend_api, _store, _projection)
	add_child(_projection); add_child(_read_api); add_child(_spend_api)
	if _store.get_parent() == null: add_child(_store)
	add_child(_spending)
	_read_api.request_completed.connect(_read_completed)
	_spend_api.request_completed.connect(_spend_completed)
	_spending.preparation_completed.connect(_prepared)
	_spending.spending_changed.connect(_spending_changed)
	_account.session_changed.connect(_session_changed)
	if _account.has_signal("availability_changed"): _account.availability_changed.connect(_availability_changed)
	_economy.unlocks_changed.connect(_publish); _economy.currency_changed.connect(_currency_changed)
	if is_instance_valid(_billing) and _billing.has_signal("recovery_changed"):
		_billing.recovery_changed.connect(_billing_changed)


func _exit_tree() -> void:
	if is_instance_valid(_account): _account.session_changed.disconnect(_session_changed)
	if is_instance_valid(_account) and _account.has_signal("availability_changed"): _account.availability_changed.disconnect(_availability_changed)
	if is_instance_valid(_economy):
		_economy.unlocks_changed.disconnect(_publish); _economy.currency_changed.disconnect(_currency_changed)
	if is_instance_valid(_billing) and _billing.has_signal("recovery_changed"):
		_billing.recovery_changed.disconnect(_billing_changed)
	_intents.clear()


## Unknown/offline is authoritative invalidation. No mock event can connect a production instance.
func forward_connectivity(state: StringName, mock: bool = false) -> bool:
	if state not in [&"unknown", &"offline", &"connected"]: return false
	if state == &"connected" and not (_factory.is_valid() and mock):
		_invalidate(&"unknown"); return false
	if state == _connectivity: return state == &"connected"
	_invalidate(state)
	if state != &"connected": return false
	if not _spending.set_connected(): return false
	synchronize()
	_refresh_billing(_epoch)
	return true


func _invalidate(state: StringName) -> void:
	_epoch += 1; _connectivity = state; _fresh = false; _loading = false
	_journal_ready = false; _locked = true; _equipment.clear(); _intents.clear(); _read_request = 0
	_read_api.cancel(); _spending.set_offline()
	_publish()


## Account events cannot inherit connectivity or authority from the preceding owner/generation.
func _session_changed(_uid: String, _generation: int) -> void:
	_records.clear(); _billing_states.clear(); _billing_ready = false; _preparation = &""; _unavailable = false
	_invalidate(&"unknown")


## Application suspension always invalidates paid access, including before a late HTTP callback.
func _notification(what: int) -> void:
	if is_node_ready() and what in [NOTIFICATION_APPLICATION_PAUSED, NOTIFICATION_WM_WINDOW_FOCUS_OUT]:
		_invalidate(&"unknown")


## Explicit refresh uses a separate lane and dispatch tickets; never synthesizes a full snapshot.
func synchronize() -> bool:
	if not _connected() or _read_request != 0: return false
	_loading = true; _unavailable = false
	_read_request = _read_api.paid_catalog()
	if _read_request == 0: _loading = false; _unavailable = true
	_publish()
	return _read_request != 0


func _read_completed(request: int, uid: String, generation: int, op: StringName, code: StringName, data: Dictionary) -> void:
	if request != _read_request or uid != _account.current_uid() or generation != _account.session_generation(): return
	_read_request = 0
	var view: Dictionary = _projection.snapshot()
	if code != &"ok" or view.is_empty() or view.reviewRequired:
		_unavailable = true; _invalidate(&"offline"); return
	if op == &"paid_catalog":
		if view.catalog != data: _unavailable = true; _invalidate(&"offline"); return
		_read_request = _read_api.paid_entitlements()
		if _read_request == 0: _unavailable = true; _invalidate(&"offline")
		return
	if op != &"paid_entitlements" or not view.complete or not view.online or view.wallet != data.currentWallet or view.entitlementVersion != data.currentEntitlementVersion:
		_unavailable = true; _invalidate(&"offline"); return
	_fresh = true; _loading = false
	_publish(); _refresh_records(_epoch)


func _connected() -> bool:
	return is_inside_tree() and _connectivity == &"connected" and _factory.is_valid() and \
		_account.is_available() and not _account.current_uid().is_empty() and _projection.dispatch_epoch() > 0


## Only live projection authority is usable; historical success and numeric balance grant nothing.
func usable(id: String) -> bool:
	return _fresh and _connected() and _projection.usable(id)


## Captured by confirmations and paid-dependent runs; changes cannot silently transfer authority.
func access_stamp() -> Dictionary:
	return {"uid": _account.current_uid(), "generation": _account.session_generation(), "epoch": _epoch}


## Independent choices persist normally; paid-only equipment remains in this owner's RAM session.
func select_content(kind: String, id: StringName) -> bool:
	if not Access.selectable(_economy, self, kind, id): return false
	if Access.independent(_economy, kind, id):
		_equipment.erase(kind)
		if kind == "character": _economy.set_selected_character(id)
		else: _economy.set_selected_arena(id)
	else: _equipment[kind] = id
	_publish()
	return true


## No saved paid-only selection is ever adopted as session equipment.
func loadout() -> Dictionary:
	return Access.resolve(_economy, self, _equipment)


## Explicit source and later explicit confirmation are separate. No journal IO happens here.
func prepare_confirmation(source: StringName, kind: String, id: StringName) -> RefCounted:
	var entry: Resource = Access.definition(kind, id)
	if entry == null or Access.independent(_economy, kind, id): return null
	var context: Dictionary = access_stamp()
	context.merge({"source": source, "kind": kind, "item": id})
	if source == &"earned": context["price"] = entry.unlock_cost
	elif source == &"paid":
		if not _can_spend() or usable(String(id)): return null
		var offer: Dictionary = _offer(kind, id)
		if offer.is_empty(): return null
		context.merge(offer)
	else: return null
	return _intents.issue(context)


## Display copy cannot forge/reprice the confirmation or expose a native preparation capability.
func confirmation_preview(ticket: RefCounted) -> Dictionary:
	return _intents.preview(ticket)


## Dialog cancellation/navigation must revoke queued confirmation without creating an intent.
func cancel_confirmation(ticket: RefCounted) -> void:
	_intents.cancel(ticket)


## Consumed before any reentrant Economy/native callback. No mixed balance or fallback path.
func confirm(ticket: RefCounted) -> bool:
	var c: Dictionary = _intents.take(ticket)
	if c.is_empty() or c.source not in [&"earned", &"paid"] or not _same_stamp(c) or Access.independent(_economy, c.kind, c.item): return false
	if c.source == &"earned":
		var entry: Resource = Access.definition(c.kind, c.item)
		return entry != null and entry.unlock_cost == c.price and _economy.purchase(c.kind, c.item, c.price)
	if not _can_spend() or usable(String(c.item)) or _offer(c.kind, c.item) != {"price": c.price, "catalogVersion": c.catalogVersion}: return false
	_locked = true; _journal_round += 1; _preparation = &"preparing"
	var accepted: bool = _spending.begin(c.kind, String(c.item), c.catalogVersion)
	if not accepted: _preparation = &"unavailable"
	_publish()
	return accepted


func _same_stamp(context: Dictionary) -> bool:
	var stamp: Dictionary = access_stamp()
	return context.uid == stamp.uid and context.generation == stamp.generation and context.epoch == stamp.epoch


func _can_spend() -> bool:
	var state: Dictionary = model()
	var view: Dictionary = _projection.snapshot()
	return _connected() and _fresh and not _loading and view.complete and view.online and _journal_ready and not _locked and state.wallet_state == &"active"


func _offer(kind: String, id: StringName) -> Dictionary:
	var view: Dictionary = _projection.snapshot()
	if view.is_empty() or view.catalog.is_empty(): return {}
	for entry: Dictionary in view.catalog.entries:
		if entry.itemKind == kind and entry.itemId == String(id) and entry.enabled:
			return {"price": entry.paidCoins, "catalogVersion": view.catalog.catalogVersion}
	return {}


## Pack price comes from the existing validated Billing catalog, never an authored money price.
func prepare_coin_pack(sku: StringName) -> RefCounted:
	if not _connected() or not _fresh or _loading or not is_instance_valid(_purchases) or not _purchases.is_available(): return null
	var offer: Dictionary = _pack_offer(sku)
	if offer.is_empty(): return null
	var context: Dictionary = access_stamp()
	context.merge({"source": &"billing", "sku": sku, "offer": offer})
	return _intents.issue(context)


## Injection-only path to the ONE existing Billing coordinator. Production cannot connect.
func confirm_coin_pack(ticket: RefCounted) -> int:
	var c: Dictionary = _intents.take(ticket)
	if c.is_empty() or c.source != &"billing" or not _same_stamp(c) or not _connected() or not _fresh or _loading: return 0
	if _pack_offer(c.sku) != c.offer or not _purchases.is_available(): return 0
	var token: int = _purchases.purchase(c.sku)
	_publish()
	return token


func _pack_offer(sku: StringName) -> Dictionary:
	if CoinPackDefinition.expected_coins(sku) == 0: return {}
	for product: PurchaseProduct in _purchases.products():
		if product.id == sku and product.kind == PurchaseProduct.Kind.CONSUMABLE and not product.price_label.is_empty():
			return {"price": product.price_label, "currency": product.currency_code, "micros": product.price_amount_micros}
	return {}


func _prepared(_request: String, code: StringName) -> void:
	_preparation = code
	_refresh_records(_epoch)


func _spending_changed(_request: String, phase: StringName) -> void:
	_refresh_records(_epoch)
	if phase == &"RESOLVED": synchronize()


func _refresh_records(epoch: int) -> void:
	if not _connected(): return
	_journal_round += 1
	var round_id: int = _journal_round
	var result: Dictionary = await _store.execute("list")
	if epoch != _epoch or not _connected() or round_id != _journal_round: return
	_journal_ready = result.ok; _locked = not result.ok; _records.clear()
	if result.ok:
		for record: Dictionary in result.data.records:
			_records.append(record.duplicate(true))
			if record.phase != "RESOLVED": _locked = true
	_publish()


func _spend_completed(_request: int, uid: String, generation: int, _op: StringName, code: StringName, _data: Dictionary) -> void:
	if uid != _account.current_uid() or generation != _account.session_generation(): return
	if code in [&"transport_unknown", &"authentication_unavailable", &"projection_unavailable"]: _unavailable = true; _invalidate(&"offline")
	else: _publish()


func _billing_changed(_id: String, _phase: StringName) -> void:
	_refresh_billing(_epoch)


func _refresh_billing(epoch: int) -> void:
	if not _connected() or not is_instance_valid(_billing) or not _billing.has_method("current_observations"): return
	var observed: Dictionary = await _billing.current_observations()
	if epoch != _epoch or not _connected(): return
	_billing_ready = observed.ok
	if not observed.ok: _publish(); return
	_billing_states.clear()
	for record: Dictionary in observed.records:
		_billing_states[record.id] = record.duplicate(true)
		if record.phase in ["CREDIT_OBSERVED", "CONSUMED_OBSERVED"]: synchronize()
	_publish()


func _availability_changed(available: bool) -> void:
	if not available: _invalidate(&"unknown")


func _currency_changed(_balance: int) -> void:
	_publish()


func _publish() -> void:
	changed.emit()


func _purchase_state() -> StringName:
	if not is_instance_valid(_purchases): return &"unavailable"
	var value: Variant = _purchases.get("state")
	return PURCHASE_STATES[value] if value is int and value >= 0 and value < PURCHASE_STATES.size() else &"unavailable"


## Detached read-only state. Unknown/stale balances stay null, signed confirmed debt stays signed.
func model() -> Dictionary:
	var view: Dictionary = _projection.snapshot()
	var state: StringName = &"unknown"
	if not view.is_empty() and view.reviewRequired: state = &"review"
	elif _unavailable or not _read_api.is_available(): state = &"unavailable"
	elif _loading: state = &"loading"
	elif _fresh and _connected() and not view.wallet.is_empty():
		state = {"active": &"active", "review_required": &"review", "closed": &"closed"}[view.wallet.status]
	var result: Dictionary = {"wallet_state": state, "paid_balance": view.wallet.paidBalance if _fresh and _connected() and state in [&"active", &"review", &"closed"] and not view.wallet.is_empty() else null,
		"earned_balance": _economy.balance(), "connectivity": _connectivity, "uid": _account.current_uid(),
		"spending": _records.duplicate(true), "preparation": _preparation, "billing": _billing_states.duplicate(true), "purchase_state": _purchase_state(),
		"catalog": view.get("catalog", {}).duplicate(true), "journal_available": _journal_ready, "billing_available": _billing_ready, "spend_pending": _locked, "real_purchases_enabled": false}
	result.make_read_only()
	return result
