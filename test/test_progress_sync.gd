extends GutTest

const Fixture = preload("res://test/helpers/progress_sync_fixture.gd")
var _fixture: ProgressSyncFixture
var _account: ProgressSyncFixture.Account
var _sync: ProgressSyncCoordinator


func before_each() -> void:
	Fixture.clean()
	_fixture = Fixture.new()
	_fixture.data.campaign_stars = {"c01": 1}
	_account = Fixture.Account.new(); add_child_autofree(_account)
	_sync = _fixture.coordinator(_account); add_child_autofree(_sync)


func after_all() -> void:
	Fixture.clean()


func _enable() -> void:
	await _sync.preview()
	await _sync.confirm()


func test_default_off_and_preview_neither_mutate_nor_dispatch_merge() -> void:
	await _sync.sync_on_menu()
	assert_true(_fixture.calls.is_empty())
	assert_false(_sync.consented())
	_fixture.cloud["sync-a"] = {"schema": 1, "catalog": 1, "uid": "sync-a", "revision": 1, "stars": {"c02": 2}}
	await _sync.preview()
	assert_eq(_sync.preview_stars().merged, {"c01": 1, "c02": 2})
	assert_eq(_fixture.read(), {"c01": 1})
	assert_eq(_fixture.store.writes, 0)
	assert_false(_sync.consented())
	_sync.cancel_preview()
	assert_true(_sync.preview_stars().is_empty())


func test_confirm_binds_owner_before_merge_and_duplicate_sync_is_not_completion() -> void:
	await _enable()
	assert_true(_sync.consented())
	assert_eq(_fixture.store.load_capsule().owner, "sync-a")
	assert_eq(_sync.status, &"synced")
	assert_eq(_fixture.applications, 0, "already local progress is not replayed as a completion")
	var revision: int = _fixture.cloud["sync-a"].revision
	await _sync.sync_now()
	assert_eq(_fixture.cloud["sync-a"].revision, revision)
	assert_eq(_fixture.applications, 0)
	for call: Dictionary in _fixture.calls:
		assert_false(call.fields.has("currency"))
		assert_false(call.fields.has("uid"))


func test_two_device_maxima_converge_without_overwriting_either_device() -> void:
	await _enable()
	_fixture.data.campaign_stars = {"c01": 3, "c02": 1}
	await _sync.sync_now()
	var other: Dictionary = _fixture.cloud["sync-a"]
	other.revision += 1; other.stars = ProgressSyncData.merge(other.stars, {"c01": 2, "c03": 2})
	await _sync.sync_now()
	assert_eq(_fixture.read(), {"c01": 3, "c02": 1, "c03": 2})
	assert_eq(_fixture.cloud["sync-a"].stars, _fixture.read())
	await _sync.sync_on_menu()
	assert_eq(_sync.status, &"synced")


func test_stale_equal_conflicting_and_newer_regressive_replies_preserve_current() -> void:
	_fixture.data.campaign_stars = {"c01": 3}
	await _enable()
	var current: Dictionary = _fixture.cloud["sync-a"].duplicate(true)
	for revision: int in [0, 1, 2]:
		_fixture.forced_response = current.duplicate(true)
		_fixture.forced_response.revision = revision; _fixture.forced_response.stars = {"c01": 1}
		await _sync.sync_now()
		assert_eq(_sync.status, &"retry")
		assert_eq(_fixture.read(), {"c01": 3})
		assert_eq(_fixture.store.load_capsule().cloud, current)


func test_wrong_owner_reply_is_rejected() -> void:
	await _enable()
	_fixture.forced_response = {"schema": 1, "catalog": 1, "uid": "sync-b", "revision": 20, "stars": {"c02": 3}}
	await _sync.sync_now()
	assert_eq(_fixture.read(), {"c01": 1})
	assert_eq(_sync.status, &"retry")
	assert_eq(_fixture.store.load_capsule().cloud.uid, "sync-a")


func test_account_switch_discards_old_reply_and_never_retags_pending() -> void:
	await _enable()
	_fixture.data.campaign_stars["c02"] = 2
	_fixture.before_response = func() -> void: _account.switch("sync-b")
	await _sync.sync_now()
	assert_eq(_sync.presentation_status(), &"owner_conflict")
	var calls: int = _fixture.calls.size()
	await _sync.sync_now(); await _sync.preview(); await _sync.sync_on_menu()
	assert_eq(_fixture.calls.size(), calls)
	assert_eq(_fixture.store.load_capsule().owner, "sync-a")
	assert_eq(_fixture.store.load_capsule().pending.c02, 2)
	assert_eq(_fixture.applications, 0)


func test_generation_change_fences_same_uid_reply_until_explicit_resume() -> void:
	await _enable()
	_fixture.before_response = func() -> void: _account.switch("sync-a")
	await _sync.sync_now()
	assert_eq(_sync.status, &"paused")
	var calls: int = _fixture.calls.size()
	await _sync.sync_on_menu()
	assert_eq(_fixture.calls.size(), calls)
	_fixture.before_response = Callable()
	await _sync.sync_now()
	assert_eq(_sync.status, &"synced")


func test_restart_preserves_consent_pending_and_offline_progress_without_auto_resume() -> void:
	await _enable()
	_fixture.failure = true
	_fixture.data.campaign_stars["c02"] = 2
	assert_true(_fixture.persist(_fixture.data))
	await _sync.sync_now()
	_sync = _fixture.coordinator(_account); add_child_autofree(_sync)
	_fixture.data = SaveStore.load_from(Fixture.PROFILE)
	var calls: int = _fixture.calls.size()
	await _sync.sync_on_menu()
	assert_eq(_fixture.calls.size(), calls)
	assert_true(_sync.consented())
	_fixture.failure = false
	await _sync.sync_now()
	assert_eq(_fixture.cloud["sync-a"].stars, {"c01": 1, "c02": 2})
	assert_true(_fixture.store.load_capsule().pending.is_empty())


func test_failed_consent_write_never_dispatches_merge() -> void:
	await _sync.preview()
	_fixture.store.fail_on = 1
	await _sync.confirm()
	assert_false(_sync.consented())
	assert_eq(_fixture.calls.size(), 1)
	assert_eq(_fixture.store.load_capsule().owner, "")


func test_pending_write_failure_never_dispatches_request() -> void:
	await _enable()
	var calls: int = _fixture.calls.size()
	_fixture.store.fail_on = _fixture.store.writes + 1
	_fixture.data.campaign_stars["c02"] = 2
	await _sync.sync_now()
	assert_eq(_fixture.calls.size(), calls)
	assert_eq(_fixture.read().c02, 2)
	assert_eq(_sync.status, &"storage_error")


func test_cloud_retention_write_failure_can_retry_committed_merge() -> void:
	await _enable()
	_fixture.data.campaign_stars["c02"] = 2
	_fixture.store.fail_on = _fixture.store.writes + 2
	await _sync.sync_now()
	assert_eq(_sync.status, &"storage_error")
	assert_eq(_fixture.cloud["sync-a"].stars.c02, 2)
	assert_eq(_fixture.store.load_capsule().pending.c02, 2)
	var revision: int = _fixture.cloud["sync-a"].revision
	await _sync.sync_now()
	assert_eq(_fixture.cloud["sync-a"].revision, revision)
	assert_eq(_sync.status, &"synced")


func test_import_failure_retains_cloud_and_pending_across_restart() -> void:
	await _enable()
	_fixture.cloud["sync-a"].stars["c02"] = 3; _fixture.cloud["sync-a"].revision += 1
	_fixture.apply_failure = true
	await _sync.sync_now()
	assert_eq(_sync.status, &"storage_error")
	assert_eq(_fixture.store.load_capsule().cloud.stars.c02, 3)
	assert_eq(_fixture.store.load_capsule().pending.c02, 3)
	assert_false(_fixture.read().has("c02"))
	_sync = _fixture.coordinator(_account); add_child_autofree(_sync)
	_fixture.apply_failure = false
	await _sync.sync_now()
	assert_eq(_fixture.read().c02, 3)
	assert_eq(_fixture.applications, 1)


func test_ack_write_failure_retries_without_duplicate_application() -> void:
	await _enable()
	_fixture.cloud["sync-a"].stars["c02"] = 3; _fixture.cloud["sync-a"].revision += 1
	_fixture.store.fail_on = _fixture.store.writes + 3
	await _sync.sync_now()
	assert_eq(_sync.status, &"storage_error")
	assert_eq(_fixture.applications, 1)
	_sync = _fixture.coordinator(_account); add_child_autofree(_sync)
	await _sync.sync_now()
	assert_eq(_fixture.applications, 1)
	assert_eq(_sync.status, &"synced")


func test_new_local_progress_during_request_is_not_cleared_by_old_ack() -> void:
	await _enable()
	_fixture.before_response = func() -> void: _fixture.data.campaign_stars["c02"] = 2
	await _sync.sync_now()
	assert_eq(_sync.status, &"pending")
	assert_eq(_fixture.store.load_capsule().pending, {"c02": 2})
	assert_false(_fixture.cloud["sync-a"].stars.has("c02"))
	_fixture.before_response = Callable()
	await _sync.sync_on_menu()
	assert_eq(_fixture.cloud["sync-a"].stars.c02, 2)
	assert_true(_fixture.store.load_capsule().pending.is_empty())


func test_opt_out_fences_inflight_result_and_restart_cannot_auto_send() -> void:
	await _enable()
	_fixture.before_response = _sync.disable
	await _sync.sync_now()
	assert_false(_sync.consented())
	assert_eq(_sync.status, &"off")
	_sync = _fixture.coordinator(_account); add_child_autofree(_sync)
	var calls: int = _fixture.calls.size()
	await _sync.sync_on_menu(); await _sync.sync_now()
	assert_eq(_fixture.calls.size(), calls)
	assert_false(_sync.consented())


func test_failed_opt_out_write_pauses_process_and_restart_requires_new_deliberate_resume() -> void:
	await _enable()
	_fixture.store.fail_on = _fixture.store.writes + 1
	_sync.disable()
	assert_false(_sync.consented())
	_sync = _fixture.coordinator(_account); add_child_autofree(_sync)
	var calls: int = _fixture.calls.size()
	_fixture.data.campaign_stars["c02"] = 1
	await _sync.sync_on_menu()
	assert_eq(_fixture.calls.size(), calls)
	assert_eq(_sync.status, &"paused")


func test_unknown_local_catalog_data_blocks_without_pruning() -> void:
	_fixture.data.campaign_stars["c99"] = 3
	await _sync.preview()
	await _sync.confirm()
	assert_false(_sync.consented())
	assert_eq(_fixture.read().c99, 3)
	assert_eq(_sync.status, &"review_required")


func test_corrupt_capsule_never_resets_owner_or_overwrites_file() -> void:
	var file: FileAccess = FileAccess.open(Fixture.PATH, FileAccess.WRITE)
	file.store_string("{broken"); file.close()
	_sync = _fixture.coordinator(_account); add_child_autofree(_sync)
	await _sync.preview(); await _sync.confirm()
	assert_false(_sync.can_sync())
	assert_eq(_sync.status, &"review_required")
	assert_eq(FileAccess.get_file_as_string(Fixture.PATH), "{broken")
	assert_true(_fixture.calls.is_empty())


func test_integral_float_response_is_canonicalized_before_checked_capsule_write() -> void:
	_fixture.forced_response = {"schema": 1.0, "catalog": 1.0, "uid": "sync-a", "revision": 2.0, "stars": {"c02": 2.0}}
	await _enable()
	assert_true(_sync.consented())
	assert_eq(_sync.status, &"pending", "unacknowledged local c01 remains pending")
	assert_eq(_fixture.read(), {"c01": 1, "c02": 2})
	var capsule: Dictionary = _fixture.store.load_capsule()
	assert_false(_fixture.store.blocked)
	assert_eq(capsule.cloud.revision, 2)
	assert_eq(capsule.cloud.stars, {"c02": 2})


func test_automatic_menu_retry_has_cooldown_but_manual_resume_remains_available() -> void:
	await _enable()
	_fixture.data.campaign_stars["c02"] = 2; _fixture.failure = true
	await _sync.sync_on_menu()
	var calls: int = _fixture.calls.size()
	await _sync.sync_on_menu(); await _sync.sync_on_menu()
	assert_eq(_fixture.calls.size(), calls)
	_fixture.failure = false
	await _sync.sync_now()
	assert_eq(_fixture.calls.size(), calls + 1)
	assert_eq(_sync.status, &"synced")
