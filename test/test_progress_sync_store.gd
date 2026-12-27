extends GutTest

const Fixture = preload("res://test/helpers/progress_sync_fixture.gd")
class PromotionFailure extends ProgressSyncStore:
	var fail: bool = true
	func _move(source: String, target: String) -> bool:
		return false if fail and source.ends_with(".tmp") else super._move(source, target)


func before_each() -> void:
	Fixture.clean()


func after_all() -> void:
	Fixture.clean()


func _capsule() -> Dictionary:
	return {"schema": 1, "owner": "sync-a", "consent": true, "pending": {"c02": 2},
		"cloud": {"schema": 1, "catalog": 1, "uid": "sync-a", "revision": 1, "stars": {"c01": 1}}}


func test_store_rejects_owner_change_and_lost_pending_without_touching_canonical() -> void:
	var store: ProgressSyncStore = ProgressSyncStore.new(Fixture.PATH)
	var accepted: Dictionary = _capsule()
	assert_true(store.save_capsule(accepted))
	var bytes: PackedByteArray = FileAccess.get_file_as_bytes(Fixture.PATH)
	var other: Dictionary = accepted.duplicate(true)
	other.owner = "sync-b"; other.cloud.uid = "sync-b"
	assert_false(store.save_capsule(other))
	other = accepted.duplicate(true); other.pending = {}
	assert_false(store.save_capsule(other))
	assert_eq(FileAccess.get_file_as_bytes(Fixture.PATH), bytes)
	other.cloud.revision = 2; other.cloud.stars = {"c01": 1, "c02": 2}
	assert_true(store.save_capsule(other), "pending can clear only when the cloud covers it")


func test_failed_first_promotion_retains_owner_in_temp_and_cannot_be_reowned() -> void:
	var store: PromotionFailure = PromotionFailure.new(Fixture.PATH)
	assert_false(store.save_capsule(_capsule()))
	assert_eq(store.load_capsule().owner, "sync-a")
	var other: Dictionary = _capsule()
	other.owner = "sync-b"; other.cloud.uid = "sync-b"
	assert_false(store.save_capsule(other))
	assert_eq(store.load_capsule().owner, "sync-a")
	store.fail = false
	assert_true(store.save_capsule(_capsule()))
	assert_eq(ProgressSyncStore.new(Fixture.PATH).load_capsule().owner, "sync-a")


func test_store_rejects_stale_and_conflicting_cloud_projection() -> void:
	var store: ProgressSyncStore = ProgressSyncStore.new(Fixture.PATH)
	assert_true(store.save_capsule(_capsule()))
	var old: Dictionary = _capsule()
	old.cloud.revision = 0
	assert_false(store.save_capsule(old))
	old.cloud.revision = 1; old.cloud.stars = {"c01": 3}
	assert_false(store.save_capsule(old))
	assert_eq(store.load_capsule().cloud.stars, {"c01": 1})
