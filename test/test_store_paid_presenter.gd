extends GutTest

const P = preload("res://scripts/ui/store_paid_presenter.gd")


func test_wallet_states_remain_distinct_without_inventing_an_amount() -> void:
	var model: Dictionary = {"uid": "", "wallet_state": &"unknown", "paid_balance": null}
	assert_eq(P.wallet_key(model), "STORE_ACCOUNT_OUT"); assert_null(model.paid_balance)
	model.uid = "owner"; assert_eq(P.wallet_key(model), "STORE_UNKNOWN")
	for pair: Array in [[&"loading", "STORE_SYNCING"], [&"active", "STORE_WALLET_ACTIVE"],
			[&"review", "STORE_REVIEW"], [&"closed", "STORE_CLOSED"], [&"unavailable", "STORE_UNAVAILABLE"]]:
		model.wallet_state = pair[0]; assert_eq(P.wallet_key(model), pair[1])
	model.connectivity = &"offline"; assert_eq(P.wallet_key(model), "STORE_OFFLINE")


func test_recovery_priorities_preserve_ambiguous_paused_and_review() -> void:
	var model: Dictionary = {"spending": [{"phase": "AMBIGUOUS"}]}
	assert_eq(P.recovery_key(model), "STORE_AMBIGUOUS")
	model.billing = {"current": {"phase": "PAUSED"}}
	assert_eq(P.recovery_key(model), "STORE_RECOVERY_REQUIRED")
	model.spending.append({"phase": "REVIEW"}); assert_eq(P.recovery_key(model), "STORE_REVIEW")


func test_observed_credit_and_missing_history_never_mean_wallet_success() -> void:
	var model: Dictionary = {"billing": {"current": {"phase": "CREDIT_OBSERVED"}}}
	assert_eq(P.recovery_key(model), "STORE_RECOVERY_UNKNOWN")
	model.journal_available = true; model.billing_available = true
	assert_eq(P.recovery_key(model), "STORE_RECOVERY_IDLE")
	model.preparation = &"preparing"; assert_eq(P.recovery_key(model), "STORE_PENDING")
	model.preparation = &"unavailable"; assert_eq(P.recovery_key(model), "STORE_RECOVERY_REQUIRED")


func test_only_current_validated_catalog_can_supply_a_display_price() -> void:
	var model: Dictionary = {"wallet_state": &"active", "connectivity": &"connected",
		"catalog": {"entries": [{"itemKind": "character", "itemId": "drag", "paidCoins": 150.0, "enabled": true}]}}
	assert_eq(P.paid_price(model, "character", &"drag"), 150)
	assert_null(P.paid_price(model, "arena", &"drag"))
	model.connectivity = &"offline"; assert_null(P.paid_price(model, "character", &"drag"))
	model.connectivity = &"connected"; model.wallet_state = &"review"
	assert_null(P.paid_price(model, "character", &"drag"))


func test_production_gate_unknown_debt_and_unresolved_request_cannot_enable_spending() -> void:
	var model: Dictionary = {"real_purchases_enabled": false, "wallet_state": &"active",
		"connectivity": &"connected", "journal_available": true, "spend_pending": false, "paid_balance": 200}
	assert_false(P.spending_enabled(model, 150))
	model.real_purchases_enabled = true; assert_true(P.spending_enabled(model, 150))
	for balance: Variant in [null, -20, 149]:
		model.paid_balance = balance; assert_false(P.spending_enabled(model, 150))
	model.paid_balance = 200.0; model.spend_pending = true; assert_false(P.spending_enabled(model, 150))
	assert_false(P.spending_enabled(model, null))
