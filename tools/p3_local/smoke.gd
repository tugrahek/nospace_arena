extends SceneTree
## Real Godot -> verified loopback HTTPS -> existing backend API smoke test.
var session: Node
var received: Array[Dictionary] = []
var cancellations: int = 0
var failures: int = 0

func _initialize() -> void:
	_run.call_deferred()

func _check(condition: bool, description: String) -> void:
	if not condition:
		failures += 1
		push_error(description)

func _run() -> void:
	session = load(get_script().resource_path.get_base_dir() + "/session.gd").new()
	session.certificate_path = OS.get_cmdline_user_args()[0]
	root.add_child(session)
	session.api.request_completed.connect(_completed)
	session.api.request_cancelled.connect(func(_id: int) -> void: cancellations += 1)
	_check(session.api.account_binding() > 0, "binding request started")
	await _wait()
	_check(_ok(), "account A binding over TLS")
	var binding_a: Variant = received[-1].data.get("accountBinding") if not received.is_empty() else null
	received.clear()
	session.switch_account("beta")
	session.api.account_binding()
	await _wait()
	_check(_ok() and received[-1].data.get("accountBinding") != binding_a, "account isolation")
	received.clear()
	session.identity.expire_next = true
	session.api.paid_wallet()
	await _wait()
	_check(_ok() and received[-1].data.get("paidBalance") == 0, "wallet DTO")
	_check(session.identity.refresh_count == 1, "one forced refresh after 401")
	await _containment()
	print("P3_LOCAL_SMOKE failures=%d; binding/isolation/wallet/refresh/logout/transport/scene" % failures)
	session.queue_free()
	await process_frame
	quit(0 if failures == 0 else 1)

func _containment() -> void:
	received.clear()
	session.api.paid_wallet()
	session.account.sign_out()
	await create_timer(0.15).timeout
	_check(cancellations == 1 and received.is_empty(), "logout cancels delivery")
	var transport: Node = load(get_script().resource_path.get_base_dir() + "/transport.gd").new()
	transport.certificate = session.certificate
	root.add_child(transport)
	var rejected: int = transport.request_raw("https://api.nospace.invalid/v1/paid-wallet", ["Authorization: Bearer real-token"], HTTPClient.METHOD_GET, PackedByteArray())
	_check(rejected == ERR_UNAUTHORIZED and transport.get_child_count() == 0, "non-fixture credential blocked before network")
	_check(not transport._allowed("/v1/checkout-intents", HTTPClient.METHOD_POST), "financial mutation blocked")
	transport.queue_free()
	var scene: PackedScene = load(get_script().resource_path.get_base_dir() + "/LocalBackend.tscn")
	_check(scene != null, "scene parsed")
	if scene != null:
		var panel: Node = scene.instantiate()
		_check(panel != null, "scene instantiated")
		root.add_child(panel)
		for size: Vector2i in [Vector2i(720, 1280), Vector2i(1080, 1920), Vector2i(1080, 2400)]:
			root.size = size
			await process_frame
			await process_frame
			_check(panel.get_combined_minimum_size().y <= size.y, "portrait controls fit")
		panel.queue_free()

func _wait() -> void:
	var deadline: int = Time.get_ticks_msec() + 8000
	while received.is_empty() and Time.get_ticks_msec() < deadline:
		await process_frame

func _ok() -> bool:
	return not received.is_empty() and received[-1].result == &"ok"

func _completed(_id: int, _uid: String, _generation: int, _operation: StringName, result: StringName, data: Dictionary) -> void:
	received.append({"result": result, "data": data})
