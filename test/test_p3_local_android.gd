extends GutTest

## Local integration only: no provider, network, paid authority or device durability claims.
const F = preload("res://test/helpers/purchase_coordinator_fixture.gd")
const R = preload("res://test/helpers/purchase_race_fixture.gd")
const Service = preload("res://scripts/monetization/purchase_service.gd")
const Api = preload("res://scripts/monetization/backend_api_client.gd")
const Coordinator = preload("res://scripts/monetization/purchase_coordinator.gd")
const HEADERS: PackedStringArray = ["Content-Type: application/json", "Cache-Control: no-store"]

class Account extends F.Account:
	var reject_token: bool = false
	func request_id_token(refresh: bool) -> int:
		if reject_token: return 0
		return super.request_id_token(refresh)

var _account: Account
var _store: F.NativeStore
var _billing: R.Billing
var _service: Service
var _api: Api
var _coordinator: Coordinator
var _sent: Array[Dictionary]
var _wires: Array[F.Transport]
var _results: Array[Dictionary]
var _economy: Dictionary


func before_each() -> void:
	_sent = []; _wires = []; _results = []
	_economy = Economy.get("_data").to_dict().duplicate(true)
	_account = Account.new(); add_child_autofree(_account)
	_store = F.NativeStore.new(); _store.account = _account; add_child_autofree(_store)
	_billing = R.Billing.new(); _service = Service.new(); _service.configure_backend(_billing)
	_api = Api.new(); assert_true(_api.configure(_account, _factory, Api.MOCK_ORIGIN))
	_coordinator = Coordinator.new(); assert_true(_coordinator.configure(_account, _api, _store, _billing, _service))
	_service.configure_purchase_coordinator(_coordinator)
	_api.request_completed.connect(_completed)
	add_child_autofree(_api); add_child_autofree(_service); _service.query_products()
	watch_signals(_service)


func after_each() -> void:
	_account.switch()
	await _frames()
	assert_eq(Economy.get("_data").to_dict(), _economy)
	assert_false(Service.REAL_PURCHASES_ENABLED)
	assert_eq(Api.TRUSTED_ORIGIN, "")


func _factory() -> Node:
	var wire: F.Transport = F.Transport.new(); wire.sent = _sent; _wires.append(wire); return wire


func _completed(request: int, _uid: String, _generation: int, _operation: StringName, result: StringName, data: Dictionary) -> void:
	_results.append({"request": request, "result": result, "data": data})


func _frames() -> void:
	for _i: int in 5: await get_tree().process_frame


func _reply(status: int, data: Dictionary) -> void:
	_wires.back().request_completed.emit(HTTPRequest.RESULT_SUCCESS, status, HEADERS, JSON.stringify(data).to_utf8_buffer())


func _wallet() -> Dictionary:
	return {"paidBalance": 0, "version": 0, "status": "active", "updatedAt": null}


func test_immediate_token_rejection_releases_real_coordinator_without_launch_or_persistence() -> void:
	_account.reject_token = true
	var token: int = _service.purchase(&"coins_500")
	assert_gt(token, 0)
	await _frames()
	assert_eq(_service.state, Service.State.IDLE, "immediate rejection must not strand the coordinator waiter")
	assert_eq(_service.get("_active_token"), 0)
	assert_true(_coordinator.get("_waits").is_empty())
	assert_signal_emitted_with_parameters(_service, "purchase_failed", [token, &"coins_500", &"checkout_unavailable"])
	assert_true(_sent.is_empty()); assert_true(_store.records.is_empty()); assert_true(_billing.launches.is_empty())


func test_rejected_token_completion_is_deferred_and_delivered_once() -> void:
	_account.reject_token = true
	var request: int = _api.account_binding()
	assert_gt(request, 0)
	assert_true(_results.is_empty(), "callers must receive the request identity before its completion")
	await _frames()
	assert_eq(_results, [{"request": request, "result": &"authentication_unavailable", "data": {}}])
	assert_true(_sent.is_empty())


func test_old_rejected_token_completion_cannot_finish_new_request() -> void:
	_account.reject_token = true
	var old: int = _api.account_binding()
	_api.cancel(); _account.reject_token = false
	var current: int = _api.paid_wallet()
	assert_gt(current, old)
	await _frames()
	assert_eq(_sent.size(), 1); assert_true(_results.is_empty())
	_reply(200, _wallet())
	assert_eq(_results.size(), 1); assert_eq(_results[0].request, current); assert_eq(_results[0].result, &"ok")


func test_immediate_refresh_rejection_has_one_completion_and_no_second_dispatch() -> void:
	var request: int = _api.account_binding()
	await _frames(); assert_eq(_sent.size(), 1)
	_account.reject_token = true
	_reply(401, {"error": "unauthenticated"})
	await _frames()
	assert_eq(_sent.size(), 1)
	assert_eq(_results, [{"request": request, "result": &"authentication_unavailable", "data": {}}])


func test_logout_before_deferred_rejection_cannot_release_new_owner_purchase() -> void:
	_account.reject_token = true
	var old: int = _service.purchase(&"coins_500")
	_account.switch(); _account.switch("owner-b"); _account.reject_token = false
	var current: int = _service.purchase(&"coins_500")
	assert_gt(current, old)
	await _frames()
	assert_eq(_service.get("_active_token"), current)
	assert_eq(_service.state, Service.State.PURCHASING)
	assert_eq(_sent.size(), 1); assert_true(_billing.launches.is_empty())


func test_backend_timeout_is_unknown_and_duplicate_callback_cannot_grant_or_retry() -> void:
	var token: int = _service.purchase(&"coins_500")
	await _frames(); assert_eq(_sent.size(), 1)
	var wire: F.Transport = _wires.back()
	var request: int = _api.get("_active").request
	wire.request_completed.emit(HTTPRequest.RESULT_TIMEOUT, 0, HEADERS, PackedByteArray())
	await _frames()
	_api._on_http_completed(HTTPRequest.RESULT_SUCCESS, 200, HEADERS, "{}".to_utf8_buffer(), request, 1)
	assert_eq(_results.size(), 1, "late duplicate completion cannot replace UNKNOWN")
	assert_eq(_results[0].result, &"transport_unknown")
	assert_eq(_service.state, Service.State.IDLE)
	assert_signal_emitted_with_parameters(_service, "purchase_failed", [token, &"coins_500", &"checkout_unavailable"])
	assert_eq(_sent.size(), 1); assert_true(_store.records.is_empty()); assert_true(_billing.launches.is_empty())


func test_unconfigured_production_client_and_noop_purchases_remain_unavailable() -> void:
	var closed: Api = Api.new(); assert_true(closed.configure(_account)); add_child_autofree(closed)
	assert_false(closed.is_available()); assert_eq(closed.account_binding(), 0); assert_eq(closed.paid_wallet(), 0)
	assert_false(PurchaseService.is_available())
	assert_eq(PurchaseService.purchase(&"coins_500"), 0)
	assert_true(_sent.is_empty())


func test_backend_unavailable_releases_checkout_without_touching_earned_currency() -> void:
	var token: int = _service.purchase(&"coins_500")
	await _frames()
	_reply(503, {"error": "service-not-configured"})
	await _frames()
	assert_eq(_service.state, Service.State.IDLE)
	assert_signal_emitted_with_parameters(_service, "purchase_failed", [token, &"coins_500", &"checkout_unavailable"])
	assert_eq(_results[0].result, &"service-not-configured")
	assert_true(_store.records.is_empty()); assert_true(_billing.launches.is_empty())
	assert_eq(_sent.size(), 1, "unavailability never starts an automatic retry")
