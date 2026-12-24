class_name RemoveAdsPanel
extends VBoxContainer

## Hidden during production-disabled development; fixtures can inspect every truthful state.
var coordinator: RemoveAdsCoordinator
@onready var _title: Label = $Title
@onready var _details: Label = $Details
@onready var _status: Label = $Status
@onready var _purchase: Button = $Actions/Purchase
@onready var _restore: Button = $Actions/Restore


func _ready() -> void:
	if coordinator == null: coordinator = PurchaseService.remove_ads()
	coordinator.status_changed.connect(refresh)
	_restore.pressed.connect(coordinator.restore)
	refresh()


func refresh() -> void:
	_title.text = tr("REMOVE_ADS_TITLE")
	_details.text = tr("REMOVE_ADS_DETAILS")
	_status.text = tr("REMOVE_ADS_" + String(coordinator.status).to_upper())
	_purchase.text = tr("REMOVE_ADS_UNAVAILABLE")
	_purchase.disabled = true # No product value/forced-placement approval; sales stay closed.
	_restore.text = tr("REMOVE_ADS_RESTORE")
	_restore.disabled = not coordinator.can_restore()
