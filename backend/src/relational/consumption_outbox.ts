import { randomBytes } from "node:crypto";
import { metrics,transaction } from "./connection.js";
import type { FinancialDatabase } from "./connection.js";
import { opaque,WORKER_LIMITS } from "./lifecycle_contracts.js";
import { VerificationError } from "../verification_contracts.js";
export interface Lease{readonly purchaseId:string;readonly uid:string;readonly token:string;readonly generation:number;readonly reconciliationOnly:boolean;readonly revision:number}
const claims=new WeakMap<object,FinancialDatabase>();
/** Claims are process-local capabilities issued only after a confirmed durable claim commit. */
export class RelationalOutbox{
  constructor(readonly db:FinancialDatabase,private readonly jitter:()=>number=Math.random){}
  /** Read-only candidate enumeration; ownership and timing are rechecked by claim. */
  async due(limit:number):Promise<readonly string[]>{
    if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw new VerificationError('invalid-request');
    return transaction(this.db,metrics(),async c=>(await c.query(`SELECT id FROM finance.outboxes
      WHERE state='pending' AND next_sec::numeric*1000000000+next_nano<=extract(epoch FROM clock_timestamp())*1000000000
      ORDER BY next_sec,next_nano,id LIMIT $1`,[limit])).rows.map(r=>r.id as string),true);
  }
  /** Issue a lease capability only after confirmed SERIALIZABLE commit. */
  async claim(id:string):Promise<Lease|null>{
    opaque(id);const token=randomBytes(32).toString("hex");
    const result=await transaction(this.db,metrics(),async c=>(await c.query("SELECT finance.claim_consumption($1,$2) lease",[id,token])).rows[0].lease as Lease|null);
    if(!result)return null;const lease=Object.freeze(result);claims.set(lease,this.db);return lease;
  }
  /** Object identity prevents reconstructed caller metadata from becoming a capability. */
  authorize(lease:Lease):void{
    if(claims.get(lease)!==this.db)throw new VerificationError("review-required");
  }
  /** Reserve at most one POST; false means the remaining budget forbids dispatch. */
  async dispatch(lease:Lease,post:boolean):Promise<boolean>{
    this.authorize(lease);
    return transaction(this.db,metrics(),async c=>Number((await c.query("SELECT finance.consumption_dispatch($1,$2,$3,$4,$5) revision",
      [lease.purchaseId,lease.token,lease.generation,lease.revision,post])).rows[0].revision)>=0);
  }
  /** Epoch/revision CAS settles one owned lease without touching money or credit. */
  async finish(lease:Lease,outcome:"consumed"|"review_required"|"retry",attempts:number):Promise<boolean>{
    this.authorize(lease);const jitter=this.jitter();
    if(!Number.isFinite(jitter)||jitter<0||jitter>1||!Number.isSafeInteger(attempts)||attempts<0||attempts>WORKER_LIMITS.attempts)throw new VerificationError("review-required");
    const delay=outcome==="retry"?Math.min(300000,Math.floor(5000*2**Math.min(Math.max(attempts-1,0),6)*(1+jitter))):0;
    return transaction(this.db,metrics(),async c=>(await c.query("SELECT finance.finish_consumption($1,$2,$3,$4,$5,$6) done",
      [lease.purchaseId,lease.token,lease.generation,lease.revision,outcome,delay])).rows[0].done as boolean);
  }
}
