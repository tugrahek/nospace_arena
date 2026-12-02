class_name PaidStoreIntents
extends RefCounted

## Opaque object identity, one outstanding confirmation, no requestId or persistence authority.
class Confirmation extends RefCounted:
	pass

var _pending: Dictionary = {}


## New explicit intent retires a previous unconfirmed choice, without touching a journal.
func issue(context: Dictionary) -> RefCounted:
	clear()
	var ticket: RefCounted = Confirmation.new()
	_pending[ticket] = context.duplicate(true)
	return ticket


## A forged, stale or duplicate confirmation can never be reused.
func take(ticket: RefCounted) -> Dictionary:
	var context: Dictionary = preview(ticket)
	clear()
	return context


## Defensive presentation copy; callers cannot modify the private confirmation context.
func preview(ticket: RefCounted) -> Dictionary:
	var result: Dictionary = _pending.get(ticket, {}).duplicate(true)
	result.make_read_only()
	return result


## Session/connectivity changes invalidate confirmation rather than silently rebinding it.
func clear() -> void:
	_pending.clear()


## Closing an old dialog retires only that dialog's capability, never a newer user's choice.
func cancel(ticket: RefCounted) -> void:
	_pending.erase(ticket)
