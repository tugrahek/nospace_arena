class_name StorePaymentDialog
extends Control

## An opaque session ticket, never a local financial decision or durable request identity.
const Presenter = preload("res://scripts/ui/store_paid_presenter.gd")
const TARGET = preload("res://scripts/ui/touch_target_sizing.gd")
const SIDE_PADDING: int = 48
const MAX_DIALOG_SIZE: Vector2 = Vector2(620, 720)
signal submitted(accepted: bool)
var _session: PaidStoreSession
var _purchases: Node
var _ticket: RefCounted
var _kind: String = ""
var _item: StringName
var _sku: StringName
var _source: StringName
var _fingerprint: Dictionary = {}
var _revision: int = 0
var _safe: SafeAreaMargin
var _body: VBoxContainer
var _scroll: ScrollContainer
var _title: Label
var _summary: Label
var _notice: Label
var _sources: HBoxContainer
var _confirm: Button
var _cancel: Button


func _ready() -> void:
	set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	mouse_filter = Control.MOUSE_FILTER_STOP; hide()
	var shade := ColorRect.new(); shade.color = Color(0, 0, 0, 0.85)
	shade.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT); add_child(shade)
	_safe = SafeAreaMargin.new(); _safe.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	_safe.content_padding = Vector4i.ONE * SIDE_PADDING; add_child(_safe)
	_safe.minimum_size_changed.connect(_layout)
	var center := CenterContainer.new(); _safe.add_child(center)
	_scroll = ScrollContainer.new(); _scroll.horizontal_scroll_mode = ScrollContainer.SCROLL_MODE_DISABLED
	center.add_child(_scroll)
	_body = VBoxContainer.new(); _body.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_body.add_theme_constant_override("separation", 16); _scroll.add_child(_body)
	_title = _label(); _summary = _label()
	_sources = HBoxContainer.new(); _sources.add_theme_constant_override("separation", 12); _body.add_child(_sources)
	_notice = _label()
	_confirm = _button(_body, "STORE_CONFIRM", _submit.bind(-1)); _cancel = _button(_body, "STORE_CANCEL", _cancel_revision.bind(-1))
	resized.connect(_layout); _layout()


## Configure once with the existing owner; dialogs cannot replace or instantiate it.
func configure(session: PaidStoreSession, purchases: Node) -> void:
	_session = session; _purchases = purchases; _session.changed.connect(validate_context)


func _exit_tree() -> void:
	cancel()
	if is_instance_valid(_session) and _session.changed.is_connected(validate_context):
		_session.changed.disconnect(validate_context)


## Source remains unselected until an explicit action creates a confirmation.
func open_item(kind: String, id: StringName) -> void:
	cancel()
	if ContentAccess.definition(kind, id) == null or ContentAccess.independent(Economy, kind, id): return
	_kind = kind; _item = id; _sku = &""
	_fingerprint = _context(); show(); _render()


## The production gate is checked by handlers as well as disabled buttons.
func open_pack(sku: StringName) -> void:
	cancel()
	if not _session.model().real_purchases_enabled or CoinPackDefinition.expected_coins(sku) == 0: return
	_sku = sku; _source = &"billing"; _ticket = _session.prepare_coin_pack(sku)
	if _ticket == null: return
	_fingerprint = _context(); show(); _render()


## Retire the ticket before any later signal can reuse it.
func cancel() -> void:
	_revision += 1
	if _ticket != null and is_instance_valid(_session): _session.cancel_confirmation(_ticket)
	_ticket = null; _source = &""; _fingerprint = {}; hide()


## No silent reprice, source substitution or rebind on context changes.
func validate_context() -> void:
	if not visible: return
	if _fingerprint != _context() or (_ticket != null and _session.confirmation_preview(_ticket).is_empty()): cancel()


func _context() -> Dictionary:
	var model: Dictionary = _session.model()
	var entry: Resource = ContentAccess.definition(_kind, _item)
	return {"stamp": _session.access_stamp(), "catalog": model.catalog,
		"wallet": model.wallet_state, "balance": model.paid_balance, "earned": model.earned_balance,
		"cost": entry.unlock_cost if entry != null else null,
		"usable": _session.usable(String(_item)), "products": _product_prices(),
		"pending": model.spend_pending, "enabled": model.real_purchases_enabled,
		"independent": ContentAccess.independent(Economy, _kind, _item), "purchase_state": model.purchase_state}


func _product_prices() -> Array:
	var result: Array = []
	for product: PurchaseProduct in _purchases.products():
		result.append([product.id, product.price_label, product.currency_code, product.price_amount_micros])
	return result


func _choose(source: StringName, revision: int) -> void:
	if revision != _revision or not visible: return
	validate_context()
	if not visible: return
	var entry: Resource = ContentAccess.definition(_kind, _item)
	if entry == null: return
	if source == &"paid" and not Presenter.spending_enabled(_session.model(), Presenter.paid_price(_session.model(), _kind, _item)): return
	if source == &"earned" and not Economy.can_afford(entry.unlock_cost): return
	if _ticket != null: _session.cancel_confirmation(_ticket)
	_ticket = _session.prepare_confirmation(source, _kind, _item)
	_source = source if _ticket != null else &""
	_fingerprint = _context(); _render()


func _submit(revision: int) -> void:
	if revision != _revision: return
	validate_context()
	if not visible or _ticket == null: return
	if _source in [&"paid", &"billing"] and not _session.model().real_purchases_enabled: cancel(); return
	var ticket: RefCounted = _ticket
	var billing: bool = _source == &"billing"
	_ticket = null; cancel()
	var accepted: bool = _session.confirm_coin_pack(ticket) != 0 if billing else _session.confirm(ticket)
	submitted.emit(accepted)


func _render() -> void:
	_revision += 1
	for child: Node in _sources.get_children():
		_sources.remove_child(child); child.queue_free()
	_replace_actions()
	_notice.text = tr("STORE_PURCHASE_DISABLED"); _notice.visible = not _session.model().real_purchases_enabled
	_sources.visible = _sku == &""
	_confirm.text = tr("STORE_CONFIRM"); _cancel.text = tr("STORE_CANCEL"); _confirm.disabled = _ticket == null
	if _sku != &"":
		var pack: Dictionary = _session.confirmation_preview(_ticket)
		_title.text = tr("STORE_COIN_PACKS")
		_summary.text = tr("STORE_PACK_VALUE") % [CoinPackDefinition.expected_coins(_sku), pack.get("offer", {}).get("price", tr("STORE_PRICE_UNAVAILABLE"))]
		return
	var entry: Resource = ContentAccess.definition(_kind, _item)
	_title.text = tr(entry.display_name_key)
	_summary.text = _item_summary(entry)
	var earned: Button = _button(_sources, "STORE_SOURCE_EARNED", _choose.bind(&"earned", _revision))
	earned.text = tr("STORE_EARNED_VALUE") % entry.unlock_cost; earned.disabled = not Economy.can_afford(entry.unlock_cost)
	var price: Variant = Presenter.paid_price(_session.model(), _kind, _item)
	var paid: Button = _button(_sources, "STORE_SOURCE_PAID", _choose.bind(&"paid", _revision))
	paid.text = tr("STORE_PAID_VALUE") % (str(price) if price != null else tr("STORE_PRICE_UNAVAILABLE"))
	paid.disabled = not Presenter.spending_enabled(_session.model(), price); paid.tooltip_text = tr("STORE_PURCHASE_DISABLED")


func _label() -> Label:
	var label := Label.new(); label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	label.add_theme_font_size_override("font_size", 26); label.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
	_body.add_child(label); return label


func _button(parent: Node, key: String, callback: Callable) -> Button:
	var button := Button.new(); button.text = tr(key)
	button.custom_minimum_size = Vector2(0, 108); button.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	button.add_theme_font_size_override("font_size", 24); button.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	button.pressed.connect(callback); parent.add_child(button); TARGET.attach(button); return button


func _layout() -> void:
	if _scroll == null: return
	var margins: Vector4i = _safe.safe_insets() + _safe.content_padding
	var available: Vector2 = size - Vector2(margins.x + margins.z, margins.y + margins.w)
	_scroll.custom_minimum_size = available.max(Vector2.ZERO).min(MAX_DIALOG_SIZE)


func _notification(what: int) -> void:
	if what in [NOTIFICATION_APPLICATION_PAUSED, NOTIFICATION_WM_WINDOW_FOCUS_OUT] and is_node_ready(): cancel()
	if what == NOTIFICATION_TRANSLATION_CHANGED and is_node_ready() and visible:
		validate_context()
		if visible: _render()


func _unhandled_key_input(event: InputEvent) -> void:
	if visible and event.is_action_pressed("ui_cancel"):
		cancel(); get_viewport().set_input_as_handled()


func _cancel_revision(revision: int) -> void:
	if revision == _revision: cancel()


func _replace_actions() -> void:
	for button: Button in [_confirm, _cancel]:
		_body.remove_child(button); button.queue_free()
	_confirm = _button(_body, "STORE_CONFIRM", _submit.bind(_revision))
	_cancel = _button(_body, "STORE_CANCEL", _cancel_revision.bind(_revision))
	_cancel.grab_focus()


func _item_summary(entry: Resource) -> String:
	if _ticket == null: return tr("STORE_CHOOSE_SOURCE")
	var preview: Dictionary = _session.confirmation_preview(_ticket)
	if not preview.has("price"):
		cancel(); return tr("STORE_PRICE_UNAVAILABLE")
	return tr("STORE_CONFIRM_VALUE") % [tr(entry.display_name_key),
		tr("STORE_SOURCE_EARNED" if _source == &"earned" else "STORE_SOURCE_PAID"), preview.price]
