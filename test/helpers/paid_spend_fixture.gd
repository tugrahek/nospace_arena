extends RefCounted

## Control-flow model only. Kotlin tests establish native storage/crypto/permit guarantees.
const F = preload("res://test/helpers/paid_api_fixture.gd")
const Contracts = preload("res://scripts/monetization/paid_spend_contracts.gd")

class NativeStore extends Node:
	signal released
	var account: Node
	var records: Dictionary = {}
	var tickets: Dictionary = {}
	var trace: Array[String] = []
	var fail: String = ""
	var pause: String = ""
	var serial: int = 0
	var wait_ms: int = 0
	var simulate_lost_prepare: bool = false
	var before_authorization: Callable
	var after_prepare: Callable
	func is_available() -> bool: return true
	func ok(data: Dictionary = {}) -> Dictionary: return {"ok": true, "code": "ok", "data": data.duplicate(true)}
	func error(code: String = "storage_unavailable") -> Dictionary: return {"ok": false, "code": code, "data": {}}
	func capture_intent(kind: String, item: String, version: int) -> Dictionary:
		var intent: Dictionary = {"uid": account.current_uid(), "generation": account.session_generation(),
			"fields": PackedStringArray([kind, item, str(version)])}
		intent.make_read_only(); return intent
	func prepare_intent(intent: Dictionary) -> Dictionary:
		if before_authorization.is_valid(): before_authorization.call()
		if intent.uid != account.current_uid() or intent.generation != account.session_generation(): return error("stale_session")
		return await execute("prepare", "", 0, intent.fields)
	func execute(op: String, id: String = "", revision: int = 0, fields: PackedStringArray = []) -> Dictionary:
		trace.append(op)
		var owner: String = account.current_uid()
		var generation: int = account.session_generation()
		if pause == op: await released
		if owner.is_empty() or owner != account.current_uid() or generation != account.session_generation(): return error("stale_session")
		if op == fail: return error()
		if op == "prepare":
			var prepared: Dictionary = _prepare(owner, fields)
			if after_prepare.is_valid(): after_prepare.call()
			return prepared
		if op == "list":
			var result: Array[Dictionary] = []
			for v: Dictionary in records.values():
				if v.owner == owner: result.append(v.meta.duplicate(true))
			return ok({"records": result})
		if not records.has(id) or records[id].owner != owner: return error("not_found")
		var r: Dictionary = records[id].meta
		if op == "read": return ok(r)
		if op == "consume": return _consume(id, owner, generation, fields)
		if revision != r.revision: return error("revision_conflict")
		if fields.size() < 3 or fields[0] != r.itemKind or fields[1] != r.itemId or int(fields[2]) != r.catalogVersion: return error("context_conflict")
		if op == "permit": return _permit(r, owner, generation, fields)
		if op != "mark" or r.phase == "RESOLVED": return error("invalid_record")
		r.phase = fields[3]; r.reason = fields[4]; r.outcome = fields[5]; r.revision += 1
		return ok(r)
	func _prepare(owner: String, f: PackedStringArray) -> Dictionary:
		for v: Dictionary in records.values():
			if v.owner == owner and v.meta.phase != "RESOLVED":
				if v.meta.itemKind != f[0] or v.meta.itemId != f[1] or v.meta.catalogVersion != int(f[2]): return error("spend_pending")
				return ok(v.meta)
		serial += 1
		var id: String = "%064x" % serial
		var r: Dictionary = {"requestId": id, "itemKind": f[0], "itemId": f[1], "catalogVersion": int(f[2]),
			"revision": 1, "phase": "PREPARED", "reason": "", "postCount": 0, "lookupCount": 0, "outcome": "", "waitMs": 0}
		records[id] = {"owner": owner, "meta": r}
		if simulate_lost_prepare: return error("persistence_unconfirmed")
		return ok(r)
	func _permit(r: Dictionary, owner: String, generation: int, f: PackedStringArray) -> Dictionary:
		var key: String = "postCount" if f[3] == "paid_unlock" else "lookupCount"
		if r[key] >= (5 if key == "postCount" else 10) or r.phase in ["RESOLVED", "PAUSED", "REVIEW"]: return error("submission_blocked")
		r[key] += 1; r.phase = "DISPATCHING" if key == "postCount" else "RECONCILING"; r.reason = ""; r.revision += 1; r.waitMs = wait_ms
		var ticket: String = "%064x" % (r.revision + 1000)
		tickets[ticket] = {"id": r.requestId, "owner": owner, "generation": generation, "fields": f.duplicate(), "revision": r.revision}
		return ok({"record": r, "ticket": ticket})
	func _consume(id: String, owner: String, generation: int, f: PackedStringArray) -> Dictionary:
		var ticket: String = f[7]
		if not tickets.has(ticket): return error("invalid_permit")
		var p: Dictionary = tickets[ticket]; tickets.erase(ticket)
		var original: PackedStringArray = f.slice(0, 7)
		if p.id != id or p.owner != owner or p.generation != generation or p.fields != original or p.revision != records[id].meta.revision: return error("invalid_permit")
		return ok()

static func response(r: Dictionary, outcome: String = "purchased") -> Dictionary:
	var data: Dictionary = F.result()
	data.historicalOutcome.request = Contracts.request(r)
	data.currentWallet.version = 2 + r.requestId.right(8).hex_to_int()
	data.currentEntitlement.itemId = r.itemId
	data.currentEntitlement.itemKind = r.itemKind
	data.historicalOutcome.outcome = outcome
	if outcome != "purchased": data.historicalOutcome.debit = 0
	if outcome == "catalog-changed":
		data.historicalOutcome.price = null; data.historicalOutcome.evaluatedCatalogVersion = int(r.catalogVersion) + 1
	if outcome == "insufficient-balance": data.historicalOutcome.balanceAfter = 0; data.currentWallet.paidBalance = 0
	return data
