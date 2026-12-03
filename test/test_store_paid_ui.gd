extends GutTest

const U = preload("res://test/helpers/store_paid_ui_fixture.gd")
const H = preload("res://test/helpers/paid_store_session_fixture.gd")
const S = preload("res://test/helpers/paid_spend_fixture.gd")
const F = preload("res://test/helpers/purchase_coordinator_fixture.gd")
const P = preload("res://test/helpers/paid_api_fixture.gd")
const SCENE: PackedScene = preload("res://scenes/ui/Store.tscn")
var _account: U.Account
var _purchases: U.Purchases
var _billing: H.Billing
var _journal: S.NativeStore
var _session: PaidStoreSession
var _view: U.Store
var _wires: Array = []
var _sent: Array[Dictionary] = []
var _original: SaveData
var _original_path: String


func before_each() -> void:
	_original = Economy._data; _original_path = Economy._save_path
	Economy._data = SaveData.new_default(); Economy._data.currency = 2000
	Economy._save_path = "user://step34e3b-ui-test.json"
	_account = U.Account.new(); _purchases = U.Purchases.new(); _billing = H.Billing.new()
	for node: Node in [_account, _purchases, _billing]: add_child_autofree(node)
	_journal = S.NativeStore.new(); _journal.account = _account; _journal.wait_ms = 1800000
	add_child_autofree(_journal)
	_sent = []; _wires = []
	_session = U.Session.new()
	_session.configure(_account, Economy, _purchases, _billing, _factory, _journal)
	add_child_autofree(_session); _mount()


func after_each() -> void:
	Economy._data = _original; Economy._save_path = _original_path
	TranslationServer.set_locale("en")
	await wait_process_frames(2)


func _factory() -> Node:
	var wire: H.Wire = H.Wire.new(); wire.sent = _sent; wire.all_wires = _wires; return wire


func _mount() -> void:
	var instance: Control = SCENE.instantiate(); instance.set_script(U.Store)
	_view = instance as U.Store
	_view.fixture_session = _session; _view.fixture_purchases = _purchases; _view.fixture_account = _account
	add_child_autofree(_view)


func _frames() -> void:
	await wait_process_frames(6)


func _reply(data: Dictionary) -> void:
	_wires[-1].request_completed.emit(0, 200, ["Content-Type: application/json", "Cache-Control: no-store"], JSON.stringify(data).to_utf8_buffer())


func _online(owned: bool = false, status: String = "active", balance: int = 200) -> void:
	_session.forward_connectivity(&"connected", true); await _frames()
	_reply(P.catalog()); await _frames(); _reply(H.full(owned, status, balance)); await _frames()


func _open() -> StorePaymentDialog:
	_view._on_buy("character", &"drag", 300)
	return _view._dialog


func test_unknown_and_signed_out_wallets_do_not_show_zero_or_block_earned_choice() -> void:
	var panel: StorePaidPanel = _view._paid_panel
	assert_eq(panel._paid.text, tr("STORE_PAID_VALUE") % tr("STORE_UNKNOWN_VALUE"))
	assert_string_contains(panel._earned.text, "2000")
	_account.switch(""); await _frames()
	assert_string_contains(panel._toggle.text, tr("STORE_ACCOUNT_OUT"))
	var dialog: StorePaymentDialog = _open()
	assert_true(dialog.visible); assert_null(dialog._ticket)
	dialog._choose(&"earned", dialog._revision)
	assert_not_null(dialog._ticket); assert_false(dialog._confirm.disabled)
	assert_true(_sent.is_empty()); assert_true(_journal.trace.is_empty())


func test_negative_review_and_closed_wallet_presentation() -> void:
	await _online(false, "active", -20)
	assert_string_contains(_view._paid_panel._paid.text, "-20")
	assert_string_contains(_view._paid_panel._toggle.text, tr("STORE_WALLET_ACTIVE"))
	for state: String in ["review_required", "closed"]:
		_session.synchronize(); await _frames(); _reply(P.catalog()); await _frames()
		var full: Dictionary = H.full(false, state, -20)
		full.currentWallet.version += 1 if state == "review_required" else 2
		_reply(full); await _frames()
		assert_false(_session.usable("drag"))
		assert_true(_view._paid_panel._toggle.text.contains(tr("STORE_REVIEW")) or _view._paid_panel._toggle.text.contains(tr("STORE_CLOSED")))


func test_earned_confirmation_spends_once_offline_without_paid_io() -> void:
	var dialog: StorePaymentDialog = _open()
	dialog._choose(&"earned", dialog._revision)
	assert_string_contains(dialog._summary.text, tr("CHAR_DRAG"))
	assert_string_contains(dialog._summary.text, "300")
	var revision: int = dialog._revision
	dialog._submit(revision); dialog._submit(revision)
	assert_eq(Economy.balance(), 1700); assert_true(Economy.is_unlocked("character", &"drag"))
	assert_false(dialog.visible); assert_true(_sent.is_empty()); assert_true(_journal.trace.is_empty())


func test_cancel_and_old_deferred_source_or_submit_cannot_adopt_new_dialog() -> void:
	var dialog: StorePaymentDialog = _open()
	dialog._choose(&"earned", dialog._revision)
	var old_revision: int = dialog._revision
	var old_ticket: RefCounted = dialog._ticket
	dialog.cancel(); _view._on_buy("arena", &"ember", 500)
	dialog._choose(&"earned", dialog._revision)
	dialog.call_deferred("_choose", &"earned", old_revision)
	dialog.call_deferred("_submit", old_revision); await _frames()
	assert_false(_session.confirm(old_ticket)); assert_eq(Economy.balance(), 2000)
	assert_true(dialog.visible); assert_not_null(dialog._ticket); assert_true(_sent.is_empty())


func test_category_focus_and_suspension_cancel_existing_confirmation() -> void:
	for change: int in 3:
		var dialog: StorePaymentDialog = _open()
		dialog._choose(&"earned", dialog._revision); var ticket: RefCounted = dialog._ticket
		if change == 0: _view.set_category(1)
		elif change == 1: _view._on_focus_requested(1)
		else: dialog.notification(Node.NOTIFICATION_APPLICATION_PAUSED)
		assert_false(dialog.visible); assert_false(_session.confirm(ticket))
	assert_eq(Economy.balance(), 2000); assert_true(_sent.is_empty())


func test_logout_same_uid_generation_and_connectivity_cancel_confirmation() -> void:
	for change: int in 3:
		var dialog: StorePaymentDialog = _open()
		dialog._choose(&"earned", dialog._revision); var ticket: RefCounted = dialog._ticket
		if change == 0: _account.switch("")
		elif change == 1: _account.switch(_account.current_uid())
		else: _session.forward_connectivity(&"offline")
		assert_false(dialog.visible); assert_false(_session.confirm(ticket))
	assert_eq(Economy.balance(), 2000); assert_true(_sent.is_empty())


func test_changed_price_or_catalog_invalidates_without_silent_reprice() -> void:
	var dialog: StorePaymentDialog = _open(); dialog._choose(&"earned", dialog._revision)
	var entry: Resource = ContentAccess.definition("character", &"drag")
	var old_price: int = entry.unlock_cost; entry.unlock_cost += 1
	dialog._submit(dialog._revision); entry.unlock_cost = old_price
	assert_false(dialog.visible); assert_eq(Economy.balance(), 2000)
	dialog = _open(); dialog._choose(&"earned", dialog._revision)
	_purchases.price = "changed synthetic metadata"; dialog.validate_context()
	assert_false(dialog.visible); assert_true(_sent.is_empty())


func test_disabled_paid_handlers_cannot_dispatch_even_with_valid_mock_wallet() -> void:
	await _online(); var before: int = _sent.size()
	var dialog: StorePaymentDialog = _open()
	dialog._choose(&"paid", dialog._revision); assert_null(dialog._ticket)
	dialog._submit(dialog._revision); _view._paid_panel._request_pack(&"coins_500")
	dialog.open_pack(&"coins_500"); assert_false(dialog.visible)
	assert_eq(_sent.size(), before); assert_true(_journal.records.is_empty())
	assert_true(_purchases.calls.is_empty()); assert_eq(Economy.balance(), 2000)


func test_free_earned_and_session_paid_selection_reflect_effective_access() -> void:
	await _online(true)
	_view._on_select("character", &"drag"); await _frames()
	assert_eq(_session.loadout().character, &"drag"); assert_eq(Economy.selected_character(), &"pulse")
	_view._on_focus_requested(1); await _frames()
	var showcase: StoreShowcase = _view._list.get_node("Showcase")
	assert_eq(showcase.state_label(), tr("STORE_SELECTED"))
	assert_eq(showcase.access_note(), tr("STORE_ACCESS_PAID"))
	Economy._data.unlock("arena", &"frost")
	_session.forward_connectivity(&"offline"); await _frames()
	assert_eq(_session.loadout().character, &"pulse")
	assert_true(ContentAccess.selectable(Economy, _session, "arena", &"frost"))
	assert_true(ContentAccess.selectable(Economy, _session, "character", &"pulse"))


func test_unresolved_identity_and_ambiguous_status_survive_store_recreation() -> void:
	await _online()
	var owner: Node = _session.get("_spending")
	assert_true(_session.confirm(_session.prepare_confirmation(&"paid", "character", &"drag")))
	await _frames(); var records: Dictionary = _journal.records.duplicate(true)
	_view.free(); _mount(); await _frames()
	assert_same(owner, _session.get("_spending")); assert_eq(_journal.records, records)
	assert_true(_session.model().spend_pending); assert_null(_session.prepare_confirmation(&"paid", "character", &"drag"))
	assert_eq(_journal.records.size(), 1)


func test_live_locale_switch_updates_wallet_panel_dialog_and_showcase_in_all_18_locales() -> void:
	var dialog: StorePaymentDialog = _open()
	for locale: String in LocaleUtil.SUPPORTED:
		TranslationServer.set_locale(locale); await _frames()
		assert_eq(_view._title.text, tr("MENU_STORE"))
		assert_eq(_view._paid_panel._earned.text, tr("STORE_EARNED_VALUE") % 2000)
		assert_eq(dialog._confirm.text, tr("STORE_CONFIRM"))
		assert_eq(dialog._title.text, tr("CHAR_DRAG"))
		assert_eq(dialog.is_layout_rtl(), locale == "ar")
		assert_eq(_view._paid_panel.is_layout_rtl(), locale == "ar")


func test_account_operation_is_single_tap_and_sync_is_not_connectivity_authority() -> void:
	_account.switch(""); await _frames()
	_view._paid_panel._account_action(); _view._paid_panel._account_action()
	assert_eq(_account.signs, 1)
	_account.operation_completed.emit(1, &"sign_in", &"cancelled")
	assert_true(_view._paid_panel._account_operation.is_empty())
	_view._paid_panel._synchronize()
	assert_true(_sent.is_empty()); assert_eq(_session.model().connectivity, &"unknown")


func test_boosts_keep_earned_only_flow() -> void:
	var original: int = Economy.balance()
	_view._on_buy("boost", &"coin_bonus", 200)
	assert_eq(Economy.boost_count(&"coin_bonus"), 1); assert_eq(Economy.balance(), original - 200)
	assert_false(_view._dialog.visible); assert_true(_journal.trace.is_empty())


func test_current_owner_ambiguous_paused_and_review_records_are_visible_without_replacement() -> void:
	await _online()
	assert_true(_session.confirm(_session.prepare_confirmation(&"paid", "character", &"drag")))
	await _frames(); var sent_before: int = _sent.size()
	var record: Dictionary = _journal.records.values()[0].meta
	for pair: Array in [["AMBIGUOUS", "STORE_AMBIGUOUS"], ["PAUSED", "STORE_RECOVERY_REQUIRED"], ["REVIEW", "STORE_REVIEW"]]:
		record.phase = pair[0]
		_session.call("_refresh_records", _session.access_stamp().epoch); await _frames()
		assert_eq(_view._paid_panel._recovery.text, tr(pair[1]))
		assert_string_contains(_view._paid_panel._toggle.text, tr(pair[1]))
		assert_null(_session.prepare_confirmation(&"paid", "character", &"drag"))
	assert_eq(_sent.size(), sent_before); assert_eq(_journal.records.size(), 1)


func test_mock_paid_dialog_creates_one_original_request_without_local_credit() -> void:
	_session.set("mock_controls", true); await _online(false, "active", 1000)
	var dialog: StorePaymentDialog = _open()
	dialog._choose(&"paid", dialog._revision)
	assert_not_null(dialog._ticket)
	var preview: Dictionary = _session.confirmation_preview(dialog._ticket)
	assert_eq(preview.source, &"paid"); assert_eq(preview.item, &"drag")
	assert_string_contains(dialog._summary.text, str(preview.price))
	var revision: int = dialog._revision
	dialog._submit(revision); dialog._submit(revision); await _frames()
	assert_eq(_journal.records.size(), 1); assert_eq(_sent.size(), 3)
	assert_eq(_journal.records.values()[0].meta.postCount, 1)
	assert_eq(Economy.balance(), 2000); assert_false(Economy.is_unlocked("character", &"drag"))
	assert_false(PurchaseService.REAL_PURCHASES_ENABLED)


func test_mock_pack_uses_existing_purchase_lane_once_and_metadata_change_cancels() -> void:
	_session.set("mock_controls", true); await _online()
	var dialog: StorePaymentDialog = _view._dialog
	dialog.open_pack(&"coins_500"); assert_true(dialog.visible)
	assert_string_contains(dialog._summary.text, _purchases.price)
	var revision: int = dialog._revision
	dialog._submit(revision); dialog._submit(revision)
	assert_eq(_purchases.calls, [&"coins_500"]); assert_eq(Economy.balance(), 2000)
	_purchases.state = 2
	dialog.open_pack(&"coins_500"); _purchases.price = "new synthetic price"
	dialog._submit(dialog._revision)
	assert_eq(_purchases.calls, [&"coins_500"]); assert_false(dialog.visible)


func test_catalog_synchronization_and_independent_unlock_cancel_open_confirmation() -> void:
	await _online()
	var dialog: StorePaymentDialog = _open(); dialog._choose(&"earned", dialog._revision)
	var ticket: RefCounted = dialog._ticket
	assert_true(_session.synchronize()); assert_false(dialog.visible); assert_false(_session.confirm(ticket))
	await _frames(); var catalog: Dictionary = P.catalog(); catalog.catalogVersion += 1
	_reply(catalog); await _frames(); _reply(H.full()); await _frames()
	dialog = _open(); dialog._choose(&"earned", dialog._revision); ticket = dialog._ticket
	Economy.unlock("character", &"drag")
	assert_false(dialog.visible); assert_false(_session.confirm(ticket))
	assert_eq(Economy.balance(), 2000)
