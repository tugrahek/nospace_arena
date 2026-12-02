class_name PaidSpendContracts
extends RefCounted

## Closed native journal metadata protocol. Metadata never establishes ownership.
const Paid = preload("res://scripts/monetization/paid_api_contracts.gd")
const Common = preload("res://scripts/monetization/backend_api_contracts.gd")
const PHASES: Array[String] = ["PREPARED", "DISPATCHING", "AMBIGUOUS", "RECONCILING", "RESOLVED", "PAUSED", "REVIEW"]
const REASONS: Array[String] = ["", "transport", "budget", "storage", "authentication", "integrity", "offline", "receipt_unknown"]
const OUTCOMES: Array[String] = ["purchased", "already-owned", "insufficient-balance", "catalog-changed"]
const CODES: Array[String] = ["ok", "invalid_record", "invalid_snapshot", "invalid_envelope", "stale_session", "not_authenticated", "session_unavailable", "not_found", "context_conflict", "revision_conflict", "spend_pending", "submission_blocked", "invalid_permit", "backoff", "capacity_exceeded", "storage_unavailable", "persistence_unconfirmed", "key_unavailable", "crypto_unavailable"]


## Immutable financial request, copied at every boundary.
static func request(r: Dictionary) -> Dictionary:
	var version: Variant = r.get("catalogVersion")
	if Common.integer(version): version = int(version)
	return {"requestId": r.get("requestId"), "itemKind": r.get("itemKind"), "itemId": r.get("itemId"), "catalogVersion": version}


## Validate the closed native record and state/counter relationships.
static func record(r: Variant) -> bool:
	if not Common.exact(r, ["requestId", "itemKind", "itemId", "catalogVersion", "revision", "phase", "reason", "postCount", "lookupCount", "outcome", "waitMs"]): return false
	if not Paid.unlock_request(request(r)) or not Common.integer(r.revision) or r.revision < 1: return false
	if not r.phase is String or r.phase not in PHASES or not r.reason is String or r.reason not in REASONS: return false
	if not Paid.natural(r.postCount) or r.postCount > 5 or not Paid.natural(r.lookupCount) or r.lookupCount > 10: return false
	if not Paid.natural(r.waitMs) or r.waitMs > 2160000 or not r.outcome is String: return false
	if (r.phase == "RESOLVED") != (r.outcome in OUTCOMES): return false
	if not r.outcome.is_empty() and r.outcome not in OUTCOMES: return false
	if r.phase == "PREPARED" and (r.postCount != 0 or r.lookupCount != 0 or r.reason != ""): return false
	if r.phase == "DISPATCHING" and r.postCount == 0: return false
	if r.phase == "RECONCILING" and r.lookupCount == 0: return false
	return r.reason != "receipt_unknown" or (r.phase == "AMBIGUOUS" and r.lookupCount > 0)


## Retained terminal history cannot hide duplicate identities or multiple unresolved records.
static func native_result(op: String, data: Variant) -> bool:
	if op in ["prepare", "read", "mark"]: return record(data)
	if op == "consume": return Common.exact(data, [])
	if op == "permit":
		return Common.exact(data, ["record", "ticket"]) and record(data.record) and Common.opaque(data.ticket)
	if op != "list" or not Common.exact(data, ["records"]) or not data.records is Array or data.records.size() > 256: return false
	var ids: Dictionary = {}
	var unresolved: int = 0
	for r: Variant in data.records:
		if not record(r) or ids.has(r.requestId): return false
		ids[r.requestId] = true
		if r.phase != "RESOLVED": unresolved += 1
	return unresolved <= 1
