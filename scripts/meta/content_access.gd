class_name ContentAccess
extends RefCounted

## Selectable content only. Mode-assigned content is resolved exclusively by PaidRunGuard.
const DEFAULTS: Dictionary = {"character": &"pulse", "arena": &"void"}


## Unknown identifiers and kind mismatches cannot gain access from any ownership source.
static func definition(kind: String, id: StringName) -> Resource:
	var entries: Array = ContentCatalog.CHARACTERS if kind == "character" else ContentCatalog.ARENAS if kind == "arena" else []
	for entry: Resource in entries:
		if entry.id == id: return entry
	return null


## Free defaults and independently earned ownership never depend on account/network state.
static func independent(economy: Node, kind: String, id: StringName) -> bool:
	return definition(kind, id) != null and (DEFAULTS.get(kind) == id or economy.is_unlocked(kind, id))


## Paid authority is queried live; it is never copied into earned ownership.
static func selectable(economy: Node, paid: Node, kind: String, id: StringName) -> bool:
	if definition(kind, id) == null: return false
	return independent(economy, kind, id) or (is_instance_valid(paid) and paid.usable(String(id)))


## Saved preferences may restore independent ownership only, never a paid-only right.
static func saved(economy: Node, kind: String) -> StringName:
	var id: StringName = economy.selected_character() if kind == "character" else economy.selected_arena()
	return id if independent(economy, kind, id) else DEFAULTS[kind]


## Session equipment may override saved earned preferences while its current authority lasts.
static func resolve(economy: Node, paid: Node, equipment: Dictionary) -> Dictionary:
	var result: Dictionary = {}
	for kind: String in DEFAULTS:
		var id: StringName = StringName(equipment.get(kind, &""))
		result[kind] = id if selectable(economy, paid, kind, id) else saved(economy, kind)
	return result
