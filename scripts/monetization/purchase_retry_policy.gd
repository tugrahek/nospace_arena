class_name PurchaseRetryPolicy
extends RefCounted

## Delay is monotonic in process. Restart deliberately reapplies a complete interval from durable counts.
const DELAYS: Array[int] = [30, 120, 600, 1800]
const MAX_JITTER_SECONDS: int = 5
var _due: Dictionary = {}


func remaining(id: String, attempts: int, now_ms: int) -> float:
	if attempts <= 0:
		if not _due.has(id): _due[id] = now_ms
		return 0.0
	if not _due.has(id): postpone(id, attempts, now_ms)
	return maxf(0.0, float(int(_due[id]) - now_ms) / 1000.0)


func postpone(id: String, attempts: int, now_ms: int) -> void:
	var seconds: int = DELAYS[clampi(attempts - 1, 0, DELAYS.size() - 1)]
	var jitter: int = id.hash() % (MAX_JITTER_SECONDS + 1)
	_due[id] = now_ms + (seconds + absi(jitter)) * 1000


func clear() -> void:
	_due.clear()
