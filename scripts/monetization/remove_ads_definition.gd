class_name RemoveAdsDefinition
extends Resource

## Permanent product contract. Publication and sales remain explicitly disabled.
const SKU: StringName = &"remove_ads"
const SALES_ENABLED: bool = false

@export var product_id: StringName = SKU


func metadata() -> PurchaseProduct:
	return PurchaseProduct.new(SKU, PurchaseProduct.Kind.NON_CONSUMABLE)
