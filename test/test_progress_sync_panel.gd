extends GutTest

const Fixture = preload("res://test/helpers/progress_sync_fixture.gd")
const PANEL: PackedScene = preload("res://scenes/ui/ProgressSyncPanel.tscn")


func before_each() -> void:
	Fixture.clean()


func after_all() -> void:
	Fixture.clean()
	TranslationServer.set_locale("en")


func test_disabled_shipped_panel_is_clear_at_three_portrait_sizes() -> void:
	TranslationServer.set_locale("tr")
	for width: int in [720, 1080]:
		var panel: ProgressSyncPanel = PANEL.instantiate()
		panel.size.x = width - 64
		add_child_autofree(panel)
		await get_tree().process_frame
		assert_true(panel.get_node("Actions/Enable").disabled)
		assert_lte(panel.get_combined_minimum_size().x, float(width - 64))
		assert_eq(panel.get_node("Heading").text, "İlerleme eşitleme")
		assert_true(panel.get_node("Status").text.contains("henüz kullanıma açık değil"))
		assert_gte(panel.get_node("Actions/Enable").size.y, 108.0)
	assert_false(ProgressSyncClient.ENABLED)
	assert_false(PurchaseService.REAL_PURCHASES_ENABLED)


func test_preview_discloses_merge_and_cancel_does_not_consent() -> void:
	var fixture: ProgressSyncFixture = Fixture.new()
	fixture.data.campaign_stars = {"c01": 1}
	fixture.cloud["sync-a"] = {"schema": 1, "catalog": 1, "uid": "sync-a", "revision": 1, "stars": {"c01": 3, "c02": 2}}
	var account: ProgressSyncFixture.Account = Fixture.Account.new(); add_child_autofree(account)
	var sync: ProgressSyncCoordinator = fixture.coordinator(account); add_child_autofree(sync)
	var panel: ProgressSyncPanel = PANEL.instantiate(); panel.coordinator = sync
	panel.size.x = 656; add_child_autofree(panel)
	await sync.preview()
	await get_tree().process_frame
	assert_true(panel.get_node("Preview").visible)
	assert_true(panel.get_node("Preview").text.contains("c01: 1 / 3"))
	assert_true(panel.get_node("Actions/Confirm").visible)
	assert_false(sync.consented())
	panel.get_node("Actions/Cancel").pressed.emit()
	assert_false(sync.consented())
	assert_true(sync.preview_stars().is_empty())
