class_name ProgressSyncProfile
extends RefCounted

## Import only campaign stars into the latest profile. Never replay completion/reward delivery.
static func apply(current: SaveData, stars: Dictionary, persist: Callable) -> SaveData:
	if not ProgressSyncData.stars_valid(stars) or not ProgressSyncData.stars_valid(current.campaign_stars): return null
	var merged: Dictionary = ProgressSyncData.merge(current.campaign_stars, stars)
	if merged == current.campaign_stars: return current
	var next: SaveData = SaveData.from_dict(current.to_dict())
	next.campaign_stars = merged
	return next if persist.call(next) == true else null
