import type { Firestore } from "firebase-admin/firestore";
import type { WalletDeployment } from "./verification_contracts.js";
import type { PurchaseCreditService } from "./purchase_credit_service.js";
import type { FinancialBackend,FinancialCall } from "./financial_backend.js";
import type { WalletPrincipal } from "./auth.js";
import { createCheckoutIntent,getOrCreateAccountBinding } from "./account_binding.js";
import { assertIntentOwner,getIntentStatus,getPaidWallet } from "./wallet_queries.js";
import { getPaidCatalog,getPaidEntitlements } from "./paid_queries.js";
import { PaidUnlockService } from "./paid_unlock_service.js";
import { projectCatalog,projectEntitlements,projectResult } from "./paid_api_contracts.js";
import { requireCoinPack } from "./catalog.js";
import { ApiError } from "./api_contracts.js";
/** Keeps the existing Firestore implementation and exact public projections. */
export function firestoreBackend(db:Firestore,purchases:PurchaseCreditService,deployment:WalletDeployment):FinancialBackend{
 const unlocks=new PaidUnlockService(db,deployment);
 return Object.freeze({async execute(p:WalletPrincipal,c:FinancialCall){
  const uid=p.uid,env=deployment.environment;
  switch(c.operation){
   case "paid-catalog":return projectCatalog(await getPaidCatalog(db,p,deployment));
   case "paid-entitlements":return projectEntitlements(await getPaidEntitlements(db,p,deployment),uid,env);
   case "paid-unlock":return projectResult(await unlocks.purchase(p,c.body),uid,env);
   case "paid-receipt":{
    const r=await unlocks.getReceipt(p,c.id!);if(!r)throw new ApiError(404,"not-found");return projectResult(r,uid,env);
   }
   case "wallet":return getPaidWallet(db,p,deployment);
   case "intent-status":return getIntentStatus(db,p,deployment,c.id!);
   case "binding":return {accountBinding:await getOrCreateAccountBinding(db,p,deployment)};
   case "intent":{
    const i=await createCheckoutIntent(db,p,requireCoinPack(c.body.sku as string,1).sku,deployment);
    return {intentId:i.intentId,sku:i.sku,obfuscatedAccountId:i.accountBinding,obfuscatedProfileId:i.intentId,expiresAt:i.expiresAt.toDate().toISOString()};
   }
   case "verify":
    if(await assertIntentOwner(db,p,c.body.intentId as string)!==c.body.sku)throw new ApiError(400,"invalid-request");
    return purchases.verifyAndCredit({authorization:c.authorization,intentId:c.body.intentId as string,sku:c.body.sku as string,purchaseToken:c.body.purchaseToken as string});
  }
 }});
}
