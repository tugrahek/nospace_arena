import { createHash } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import { ANDROID_PACKAGE,requireCoinPack } from "../catalog.js";
import type { TokenContext } from "../token_store.js";
import type { PlayExpectation } from "../play_verifier.js";
import type { Envelope } from "./token_store.js";
import type { RelationalOutbox,Lease } from "./consumption_outbox.js";
import { metrics,transaction } from "./connection.js";
import { VerificationError } from "../verification_contracts.js";
export interface ConsumptionState{readonly context:TokenContext;readonly expected:PlayExpectation;readonly envelope:Envelope;readonly intentId:string;
  readonly deadline:Timestamp;readonly created:Timestamp;readonly expires:Timestamp;readonly attempts:number;readonly fingerprint:string}
/** Same-snapshot original financial evidence, exact intent and lease are required before external I/O. */
export async function consumptionState(store:RelationalOutbox,lease:Lease,expected?:ConsumptionState):Promise<ConsumptionState>{
  store.authorize(lease);
  const r=await transaction(store.db,metrics(),async c=>(await c.query("SELECT finance.consumption_snapshot($1,$2,$3) snapshot",
    [lease.purchaseId,lease.token,lease.generation])).rows[0].snapshot,true);
  if(r.revision!==lease.revision)throw new VerificationError("review-required");
  const p=r.purchase;const i=r.intent;const o=r.outbox;const pack=requireCoinPack(p.sku,p.quantity);
  const context:TokenContext={uid:p.uid,purchaseId:p.id,packageName:ANDROID_PACKAGE,sku:pack.sku,environment:"test"};
  const state:ConsumptionState={context,expected:{sku:pack.sku,environment:"test",accountBinding:p.binding,intentBinding:i.id},
    envelope:r.envelope,intentId:i.id,deadline:new Timestamp(o.deadline_sec,o.deadline_nano),created:new Timestamp(i.created_sec,i.created_nano),
    expires:new Timestamp(i.expires_sec,i.expires_nano),attempts:o.attempts,fingerprint:createHash("sha256").update(JSON.stringify(r)).digest("hex")};
  if(expected&&state.fingerprint!==expected.fingerprint)throw new VerificationError("review-required");return state;
}
