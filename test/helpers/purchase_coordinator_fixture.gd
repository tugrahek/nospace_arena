extends RefCounted

## In-memory test ports only; native crypto/durability are exercised by the Kotlin suite.
class Account extends Node:
	signal session_changed(uid: String, generation: int)
	signal id_token_received(request: int, uid: String, generation: int, token: String)
	signal operation_completed(request: int, operation: StringName, result: StringName)
	var uid: String = "owner-a"
	var generation: int = 1
	var sequence: int = 0
	var forced: Array[bool] = []
	var fail_token: bool = false
	func current_uid() -> String: return uid
	func session_generation() -> int: return generation
	func is_available() -> bool: return true
	func request_id_token(refresh: bool) -> int:
		sequence += 1; forced.append(refresh)
		_reply.call_deferred(sequence, uid, generation)
		return sequence
	func _reply(request: int, owner: String, gen: int) -> void:
		if fail_token: operation_completed.emit(request, &"token", &"token_unavailable"); return
		id_token_received.emit(request, owner, gen, "synthetic.firebase.token")
	func switch(owner: String = "") -> void:
		uid = owner; generation += 1; session_changed.emit(uid, generation)

class Billing extends "res://scripts/monetization/purchase_backend.gd":
	var launches: Array[Dictionary] = []
	var finished: Array[int] = []
	var offer_available: bool = true
	func checkout_offer(_sku: StringName) -> Dictionary:
		if not offer_available: return {}
		return {"purchase_option_id": "buy", "offer_id": "offer"}
	func purchase_attributed(token: int, sku: StringName, context: Dictionary) -> void:
		launches.append({"token": token, "sku": sku, "context": context.duplicate(true)})
	func finish_coin_flow(token: int) -> void: finished.append(token)

class Host extends Node:
	signal restore_completed(token: int)
	var progress: Array[Array] = []
	var restores: int = 0
	func is_available() -> bool: return true
	func restore_purchases() -> int: restores += 1; return 0
	func coordinated_purchase(token: int, result: StringName) -> void: progress.append([token, result])

class Transport extends Node:
	signal request_completed(result: int, status: int, headers: PackedStringArray, body: PackedByteArray)
	var sent: Array[Dictionary]
	func request_raw(url: String, headers: PackedStringArray, method: int, body: PackedByteArray) -> int:
		sent.append({"url": url, "headers": headers, "method": method, "body": body.duplicate()})
		return OK
	func cancel_request() -> void: pass

class NativeStore extends Node:
	var account: Node
	var records: Dictionary = {}
	var handles: Dictionary = {}
	var trace: Array[String] = []
	var fail: String = ""
	var blocked: Array[String] = []
	var quarantined: Array[PackedStringArray] = []
	var sequence: int = 0
	var delay: bool = false
	func is_available() -> bool: return true
	func _result(data: Dictionary = {}) -> Dictionary: return {"ok": true, "code": "ok", "data": data}
	func _error() -> Dictionary: return {"ok": false, "code": "storage_unavailable", "data": {}}
	func execute(op: String, id: String = "", revision: int = 0, fields: PackedStringArray = []) -> Dictionary:
		trace.append(op)
		if op == "permit": trace.append("permit:" + fields[0])
		var owner: String = account.current_uid()
		var gen: int = account.session_generation()
		if delay: await get_tree().process_frame
		if op == fail or op in blocked: return _error()
		if op not in ["late", "quarantine"] and (owner.is_empty() or owner != account.current_uid() or gen != account.session_generation()): return _error()
		if op == "quarantine": quarantined.append(fields); return _result()
		if op == "reserve":
			if records.size() >= 128: return _error()
			sequence += 1
			id = "%032x" % sequence
			var r: Dictionary = {"id": id, "revision": 1, "phase": "RESERVED", "reason": "", "verifyCount": 0, "statusCount": 0,
				"intentId": fields[0], "sku": fields[1], "binding": fields[2], "profile": fields[3], "option": fields[4], "offer": fields[5], "expiresAt": fields[6]}
			records[id] = {"owner": owner, "meta": r, "token": ""}
			var handle: String = "handle-" + id
			handles[handle] = id
			return _result({"record": r.duplicate(true), "handle": handle})
		if op == "list":
			var result: Array = []
			for value: Dictionary in records.values():
				if value.owner == owner: result.append(value.meta.duplicate(true))
			return _result({"records": result})
		if op == "late":
			if not handles.has(id): return _error()
			id = handles[id]
		elif not records.has(id) or records[id].owner != owner: return _error()
		var value: Dictionary = records[id]
		var r: Dictionary = value.meta
		if op == "read": return _result(r.duplicate(true))
		if op == "claim": return _result(r.duplicate(true).merged({"token": value.token}))
		if op != "late" and int(r.revision) != revision: return _error()
		if op in ["capture", "late"]:
			if r.sku != fields[2] or r.binding != fields[3] or r.profile != fields[4]: return _error()
			if not value.token.is_empty() and value.token != fields[0]: return _error()
			if value.token == fields[0] and r.phase not in ["UNKNOWN", "PENDING"]: return _result(r.duplicate(true))
			value.token = fields[0]; r.phase = fields[1]
		elif op == "mark":
			if fields[0] == "LAUNCH_UNKNOWN" and r.phase != "RESERVED": return _error()
			r.phase = fields[0]; r.reason = fields[1]
		elif op == "permit":
			var key: String = "verifyCount" if fields[0] == "verify" else "statusCount"
			if int(r[key]) >= (5 if key == "verifyCount" else 10): return _error()
			if key == "verifyCount" and (value.token.is_empty() or r.phase not in ["PURCHASED", "SUBMITTING", "AMBIGUOUS"]): return _error()
			r[key] += 1
			if key == "verifyCount": r.phase = "SUBMITTING"
		else: return _error()
		r.revision += 1
		return _result(r.duplicate(true))

static func purchase(profile: String, binding: String = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", state: int = 1, token: String = "synthetic-play-token") -> Dictionary:
	return {"purchase_token": token, "purchase_state": state, "product_ids": ["coins_500"], "quantity": 1,
		"original_json": JSON.stringify({"obfuscatedAccountId": binding, "obfuscatedProfileId": profile})}
