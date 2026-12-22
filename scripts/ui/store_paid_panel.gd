class_name StorePaidPanel
extends VBoxContainer

## Compact view of the existing owner; expanded details scroll independently.
const Presenter = preload("res://scripts/ui/store_paid_presenter.gd")
const PALETTE: PaletteData = preload("res://config/palette.tres")
const TARGET = preload("res://scripts/ui/touch_target_sizing.gd")
@export var expanded_height: float = 300.0
signal pack_requested(sku: StringName)
signal context_changed
var _session: PaidStoreSession
var _account: Node
var _purchases: Node
var _account_operation: StringName = &""
var _expanded: bool = false
var _packs_expanded: bool = false
var _details: ScrollContainer
var _body: VBoxContainer
var _toggle: Button
var _paid: Label
var _earned: Label
var _status: Label
var _recovery: Label
var _sign: Button
var _sync: Button
var _packs_toggle: Button
var _packs: VBoxContainer
var _notice: Label


func _ready() -> void:
	add_theme_constant_override("separation", 4)
	var wallets := HBoxContainer.new(); wallets.name = "Wallets"; add_child(wallets)
	_earned = _wallet(wallets, "Earned"); _paid = _wallet(wallets, "Paid")
	_toggle = _button(self, "Account", _toggle_details)
	_details = ScrollContainer.new(); _details.name = "Details"
	_details.horizontal_scroll_mode = ScrollContainer.SCROLL_MODE_DISABLED
	_details.visible = false; add_child(_details)
	_body = VBoxContainer.new(); _body.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_body.add_theme_constant_override("separation", 8); _details.add_child(_body)
	_status = _label(_body, "Status"); _recovery = _label(_body, "Recovery")
	var actions := HBoxContainer.new(); _body.add_child(actions)
	_sign = _button(actions, "Sign", _account_action); _sync = _button(actions, "Sync", _synchronize)
	_packs_toggle = _button(_body, "PacksToggle", _toggle_packs)
	_notice = _label(_body, "PurchaseNotice")
	_packs = VBoxContainer.new(); _packs.name = "Packs"; _body.add_child(_packs)
	for sku: StringName in [&"coins_500", &"coins_1500", &"coins_4000"]:
		_button(_packs, String(sku), _request_pack.bind(sku))


## Bind only existing owners; no transport, projection or coordinator is created here.
func configure(session: PaidStoreSession, account: Node, purchases: Node) -> void:
	_session = session; _account = account; _purchases = purchases
	_account.operation_completed.connect(_account_completed)
	refresh()


func _exit_tree() -> void:
	if is_instance_valid(_account) and _account.operation_completed.is_connected(_account_completed):
		_account.operation_completed.disconnect(_account_completed)


## Rendering never issues IO or starts an operation.
func refresh() -> void:
	if _session == null: return
	var model: Dictionary = _session.model()
	_earned.text = tr("STORE_EARNED_VALUE") % model.earned_balance
	_paid.text = tr("STORE_PAID_VALUE") % (tr("STORE_UNKNOWN_VALUE") if model.paid_balance == null else str(model.paid_balance))
	var recovery: String = Presenter.recovery_key(model)
	var summary: String = recovery if recovery in ["STORE_PENDING", "STORE_AMBIGUOUS", "STORE_RECOVERY_REQUIRED", "STORE_REVIEW"] else Presenter.wallet_key(model)
	_toggle.text = tr("STORE_ACCOUNT_SUMMARY") % tr(summary)
	_status.text = tr("STORE_SYNCING") if not _account_operation.is_empty() else tr(Presenter.wallet_key(model))
	_recovery.text = tr(Presenter.recovery_key(model))
	_sign.text = tr("STORE_SIGN_IN" if String(model.uid).is_empty() else "STORE_SIGN_OUT")
	# Production identity is managed in Settings; keep the legacy test/account view isolated.
	_sign.visible = _account != AccountService
	_sign.disabled = not _account.is_available() or not _account_operation.is_empty()
	_sync.text = tr("STORE_SYNC"); _sync.disabled = model.connectivity != &"connected" or model.wallet_state == &"loading"
	_notice.text = tr("STORE_PURCHASE_DISABLED"); _notice.visible = _packs_expanded and not model.real_purchases_enabled
	_packs_toggle.text = tr("STORE_COIN_PACKS"); _packs.visible = _packs_expanded
	for button: Button in _packs.get_children():
		var sku: StringName = StringName(button.name)
		button.text = tr("STORE_PACK_VALUE") % [CoinPackDefinition.expected_coins(sku), _pack_price(sku)]
		button.disabled = not _pack_enabled(model, sku); button.tooltip_text = tr("STORE_PURCHASE_DISABLED")
	_details.custom_minimum_size.y = expanded_height if _expanded else 0.0


func _notification(what: int) -> void:
	if what == NOTIFICATION_TRANSLATION_CHANGED and is_node_ready(): refresh()


func _wallet(parent: HBoxContainer, id: String) -> Label:
	var column := VBoxContainer.new(); column.name = id
	column.size_flags_horizontal = Control.SIZE_EXPAND_FILL; parent.add_child(column)
	return _label(column, "Balance")


func _label(parent: Node, id: String) -> Label:
	var label := Label.new(); label.name = id
	label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	label.add_theme_font_size_override("font_size", 22)
	label.add_theme_color_override("font_color", PALETTE.text_secondary)
	parent.add_child(label); return label


func _button(parent: Node, id: String, callback: Callable) -> Button:
	var button := Button.new(); button.name = id
	button.custom_minimum_size = Vector2(0, 108); button.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	button.add_theme_font_size_override("font_size", 22); button.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	button.pressed.connect(callback); parent.add_child(button); TARGET.attach(button)
	return button


func _toggle_details() -> void:
	_expanded = not _expanded; _details.visible = _expanded
	context_changed.emit(); refresh()


func _toggle_packs() -> void:
	_packs_expanded = not _packs_expanded
	context_changed.emit(); refresh()


func _account_action() -> void:
	if _account == AccountService: return
	if _account == null or not _account.is_available() or not _account_operation.is_empty(): return
	context_changed.emit()
	_account_operation = &"sign_in" if _account.current_uid().is_empty() else &"sign_out"
	var request: int = _account.sign_in() if _account_operation == &"sign_in" else _account.sign_out()
	if request == 0: _account_operation = &""
	refresh()


func _account_completed(_request: int, operation: StringName, _result: StringName) -> void:
	if operation != _account_operation: return
	_account_operation = &""; refresh()


func _synchronize() -> void:
	if _sync.disabled: return
	context_changed.emit(); _session.synchronize()
	if _purchases.is_available() and _session.model().purchase_state == &"idle": _purchases.query_products()
	refresh()


func _pack_price(sku: StringName) -> String:
	if not _purchases.is_available() or _session.model().connectivity != &"connected": return tr("STORE_PRICE_UNAVAILABLE")
	for product: PurchaseProduct in _purchases.products():
		if product.id == sku and product.kind == PurchaseProduct.Kind.CONSUMABLE and not product.price_label.is_empty(): return product.price_label
	return tr("STORE_PRICE_UNAVAILABLE")


func _pack_enabled(model: Dictionary, sku: StringName) -> bool:
	if not model.real_purchases_enabled or model.connectivity != &"connected" or model.wallet_state != &"active": return false
	if model.purchase_state != &"idle" or model.spend_pending or not _purchases.is_available(): return false
	for product: PurchaseProduct in _purchases.products():
		if product.id == sku and product.kind == PurchaseProduct.Kind.CONSUMABLE and not product.price_label.is_empty(): return true
	return false


func _request_pack(sku: StringName) -> void:
	if not _pack_enabled(_session.model(), sku): return
	pack_requested.emit(sku)
