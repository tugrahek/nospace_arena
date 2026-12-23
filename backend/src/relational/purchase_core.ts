import { randomBytes } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import { assertPurchaseActor } from "./purchase_authority.js";
import type { PurchaseActor } from "./purchase_authority.js";
import { requireCoinPack,ANDROID_PACKAGE } from "../catalog.js";
import type { KeyWrapper,TokenContext } from "../token_store.js";
import type { PlayClient } from "../play_client.js";
import { verifyPlayResponse } from "../play_verifier.js";
import { VerificationError } from "../verification_contracts.js";
import { purchaseIdentity } from "../purchase_identity.js";
import { metrics,transaction } from "./connection.js";
import type { FinancialSession } from "./connection.js";
import { now } from "./contracts.js";
import { opaque } from "./lifecycle_contracts.js";
import { persistToken } from "./token_store.js";
import { creditCore } from "./credit_core.js";
interface Intent {id:string;uid:string;binding:string;sku:string;created_sec:number;created_nano:number;expires_sec:number;expires_nano:number;purchase_id:string|null}
/** Local diagnostic composition only; no exported Function, scheduler or financial HTTP route. */
export class PurchaseCore{
  constructor(private readonly db:FinancialSession,private readonly play:Pick<PlayClient,"getPurchase">,private readonly keys:KeyWrapper){}
  /** One immutable binding per verified owner, including concurrent issuance. */
  async binding(principal:PurchaseActor):Promise<string>{
    assertPurchaseActor(this.db,principal);const candidate=randomBytes(32).toString("hex");
    return transaction(this.db,metrics(),async c=>(await c.query("SELECT finance.bind_account($1,$2) b",[principal.uid,candidate])).rows[0].b as string);
  }
  /** Issue a distinct exact checkout intent without changing the binding. */
  async intent(principal:PurchaseActor,sku:string):Promise<Intent>{
    assertPurchaseActor(this.db,principal);requireCoinPack(sku,1);await this.binding(principal);
    const id=randomBytes(32).toString("hex");const t=now();
    return transaction(this.db,metrics(),async c=>(await c.query("SELECT finance.issue_intent($1,$2,$3,$4,$5) i",[principal.uid,id,sku,t.seconds,t.nanoseconds])).rows[0].i as Intent);
  }
  private async readIntent(principal:PurchaseActor,id:string):Promise<Intent>{
    assertPurchaseActor(this.db,principal);opaque(id);
    return transaction(this.db,metrics(),async c=>{
      const r=(await c.query("SELECT * FROM finance.intents WHERE uid=$1 AND id=$2",[principal.uid,id])).rows[0];
      if(!r)throw new VerificationError("ownership-conflict");
      return {...r,created_sec:Number(r.created_sec),created_nano:Number(r.created_nano),expires_sec:Number(r.expires_sec),expires_nano:Number(r.expires_nano)} as Intent;
    },true);
  }
  /** Exact provider intent binding is retained; account/SKU recency is never used to guess it. */
  async verifyAndCredit(principal:PurchaseActor,intentId:string,token:string){
    const intent=await this.readIntent(principal,intentId);const pack=requireCoinPack(intent.sku,1);
    const decision=verifyPlayResponse(await this.play.getPurchase(token),{sku:pack.sku,environment:"test",accountBinding:intent.binding,intentBinding:intent.id},Timestamp.now());
    if(decision.state!=="purchased")return {outcome:decision.state};
    const id=purchaseIdentity(ANDROID_PACKAGE,token);
    if(intent.purchase_id!==null&&intent.purchase_id!==id)throw new VerificationError("ownership-conflict");
    const existing=await transaction(this.db,metrics(),async c=>(await c.query("SELECT verified_sec::text,verified_nano::text FROM finance.purchases WHERE uid=$1 AND id=$2",[principal.uid,id])).rows[0] as {verified_sec:string;verified_nano:string}|undefined,true);
    if(!existing&&(decision.consumed||decision.deadlineAt.toMillis()<=Date.now()))throw new VerificationError("review-required");
    await transaction(this.db,metrics(),async c=>{await c.query("SELECT finance.claim_intent($1,$2,$3,$4,$5,$6)",
      [principal.uid,intent.id,id,intent.sku,decision.completedAt.seconds,decision.completedAt.nanoseconds]);});
    const context:TokenContext={purchaseId:id,uid:principal.uid,packageName:ANDROID_PACKAGE,sku:pack.sku,environment:"test"};
    await persistToken(this.db,context,intent.id,token,this.keys);
    if(!existing&&decision.deadlineAt.toMillis()<=Date.now())throw new VerificationError("review-required");
    return {outcome:existing?"already_credited":"credited",credit:await creditCore(this.db,principal,{...context,purchaseToken:token,quantity:1,
      accountBinding:intent.binding,purchaseState:"purchased",verifiedAt:existing?new Timestamp(Number(existing.verified_sec),Number(existing.verified_nano)):Timestamp.now(),acknowledgementDeadlineAt:decision.deadlineAt})};
  }
}
