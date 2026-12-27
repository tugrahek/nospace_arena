class_name ProgressSyncFixture
extends RefCounted

const PATH: String = "user://step40e_capsule_fixture.json"
const PROFILE: String = "user://step40e_profile_fixture.json"

class Account extends Node:
	signal identity_changed()
	signal session_changed(uid: String, generation: int)
	signal identity_token_received(request: int, uid: String, generation: int, token: String)
	signal operation_completed(request: int, operation: StringName, result: StringName)
	var uid: String = "sync-a"
	var generation: int = 1
	var linked: bool = true
	var token_calls: int = 0
	func identity_uid() -> String: return uid
	func session_generation() -> int: return generation
	func is_identity_linked() -> bool: return linked
	func identity_busy() -> bool: return false
	func request_identity_id_token() -> int:
		token_calls += 1
		identity_token_received.emit(token_calls, uid, generation, "synthetic-identity-proof")
		operation_completed.emit(token_calls, &"identity_token", &"identity_token_received")
		return token_calls
	func switch(next: String) -> void:
		uid = next; generation += 1
		session_changed.emit(uid, generation); identity_changed.emit()

class Store extends ProgressSyncStore:
	var writes: int = 0
	var fail_on: int = -1
	func save_capsule(value: Dictionary) -> bool:
		writes += 1
		return false if writes == fail_on else super.save_capsule(value)

var data: SaveData = SaveData.new_default()
var store: Store = Store.new(PATH)
var cloud: Dictionary = {}
var calls: Array = []
var failure: bool = false
var apply_failure: bool = false
var applications: int = 0
var before_response: Callable
var forced_response: Dictionary = {}


func read() -> Dictionary:
	return data.campaign_stars.duplicate(true)


func apply(stars: Dictionary) -> bool:
	var next: SaveData = ProgressSyncProfile.apply(data, stars, persist)
	if next == null: return false
	if next != data: applications += 1
	data = next
	return true


func persist(next: SaveData) -> bool:
	return not apply_failure and SaveStore.save_to(PROFILE, next)


func available() -> bool:
	return true


func server(operation: StringName, fields: Dictionary, context: Dictionary) -> Dictionary:
	calls.append({"operation": operation, "fields": fields.duplicate(true), "uid": context.uid})
	if failure: return {"ok": false}
	if not forced_response.is_empty(): return {"ok": true, "data": forced_response.duplicate(true)}
	var value: Dictionary = cloud.get(context.uid, {"schema": 1, "catalog": 1, "uid": context.uid, "revision": 0, "stars": {}})
	if operation == &"merge":
		var merged: Dictionary = ProgressSyncData.merge(value.stars, fields.stars)
		if merged != value.stars: value.revision += 1; value.stars = merged
		cloud[context.uid] = value.duplicate(true)
	var response: Dictionary = {"ok": true, "data": value.duplicate(true)}
	if before_response.is_valid(): await before_response.call()
	return response


func coordinator(account: Node) -> ProgressSyncCoordinator:
	var result: ProgressSyncCoordinator = ProgressSyncCoordinator.new()
	result.configure(account, read, apply, store, server, available)
	return result


static func clean() -> void:
	for path: String in [PATH, PROFILE]:
		for suffix: String in ["", ".tmp", ".bak"]:
			if FileAccess.file_exists(path + suffix): DirAccess.remove_absolute(path + suffix)
