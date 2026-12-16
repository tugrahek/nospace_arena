import { Timestamp } from "firebase-admin/firestore";
import type { PlayClient } from "../play_client.js";
import type { KeyWrapper } from "../token_store.js";
import { VerificationError } from "../verification_contracts.js";
import { verifyPlayResponse } from "../play_verifier.js";
import { RelationalOutbox } from "./consumption_outbox.js";
import type { Lease } from "./consumption_outbox.js";
import { consumptionState } from "./consumption_integrity.js";
import type { ConsumptionState } from "./consumption_integrity.js";
import { decryptToken } from "./token_store.js";
import { WORKER_LIMITS } from "./lifecycle_contracts.js";
export type WorkerResult="skipped"|"stale"|"consumed"|"review_required"|"retry";
const transient=(e:unknown)=>e instanceof VerificationError&&["play-timeout","play-transient","play-unavailable"].includes(e.code);
/** No scheduler/endpoint and no wallet/credit writer. Provider and database cannot commit atomically. */
export class RelationalConsumptionWorker{
  constructor(private readonly store:RelationalOutbox,private readonly play:Pick<PlayClient,"getPurchase"|"consumePurchase">,private readonly keys:KeyWrapper){}
  /** Explicit bounded batch only; no scheduler or background activation. */
  async processDueBatch(limit:number):Promise<readonly WorkerResult[]>{
    const results:WorkerResult[]=[];for(const id of await this.store.due(limit))results.push(await this.process(id));return results;
  }
  /** Failed evidence may decrease eligibility; no failure mints or retries a financial command. */
  async process(id:string):Promise<WorkerResult>{
    const lease=await this.store.claim(id);if(!lease)return "skipped";
    try{return await this.run(lease);}catch{
      try{return await this.store.finish(lease,'review_required',0)?'review_required':'stale';}catch{return 'stale';}
    }
  }
  private async reconcile(lease:Lease,state:ConsumptionState,token:string){
    await consumptionState(this.store,lease,state);if(!await this.store.dispatch(lease,false))throw new VerificationError('play-unavailable');
    const d=verifyPlayResponse(await this.play.getPurchase(token),state.expected,Timestamp.now());
    if(d.state!=="purchased"||!d.deadlineAt.isEqual(state.deadline)||d.completedAt.valueOf()<state.created.valueOf()||d.completedAt.valueOf()>state.expires.valueOf())throw new VerificationError("review-required");return d;
  }
  private async finish(lease:Lease,state:ConsumptionState,outcome:"consumed"|"review_required"|"retry"):Promise<WorkerResult>{
    if(outcome==="consumed")await consumptionState(this.store,lease,state);
    return await this.store.finish(lease,outcome,state.attempts)?outcome:"stale";
  }
  private async run(lease:Lease):Promise<WorkerResult>{
    const state=await consumptionState(this.store,lease);
    try{
      const token=await decryptToken(state.envelope,state.context,state.intentId,this.keys);
      const decision=await this.reconcile(lease,state,token);
      if(decision.consumed)return this.finish(lease,state,"consumed");
      if(lease.reconciliationOnly||state.deadline.toMillis()<=Date.now())return this.finish(lease,state,"review_required");
      await consumptionState(this.store,lease,state);if(!await this.store.dispatch(lease,true))return this.finish(lease,state,'retry');
      if(state.deadline.toMillis()-Date.now()<=WORKER_LIMITS.callMs)return this.finish(lease,state,"retry");
      try{await this.play.consumePurchase(state.context.sku,token);}
      catch(error){
        try{if((await this.reconcile(lease,state,token)).consumed)return this.finish(lease,state,"consumed");}
        catch(e){return this.finish(lease,state,transient(e)&&transient(error)&&!lease.reconciliationOnly?"retry":"review_required");}
        return this.finish(lease,state,transient(error)&&!lease.reconciliationOnly?"retry":"review_required");
      }
      return this.finish(lease,state,"consumed");
    }catch(error){return this.finish(lease,state,transient(error)&&!lease.reconciliationOnly?"retry":"review_required");}
  }
}
