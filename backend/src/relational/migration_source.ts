import type { Firestore,CollectionReference,DocumentReference } from "firebase-admin/firestore";
import type { WalletPrincipal } from "../auth.js";
import type { WalletDeployment } from "../verification_contracts.js";
import type { FenceEnrollment } from "../financial_fence_contracts.js";
import { FinancialFence } from "../financial_fence.js";
import { assertShadowEmulator } from "../shadow_funding_snapshot.js";
import { auditSpending } from "../spending_audit.js";
import { canonical,detach,digest,encodeData,MigrationError,MIGRATION_LIMITS } from "./migration_contracts.js";
import {SpendingError} from "../spending_contracts.js";
import {CreditError} from "../credit.js";
import {FundingError} from "../funding_lots.js";
import type { MigrationSnapshot,MigrationRecord } from "./migration_contracts.js";
export interface FrozenSource{readonly kind:"frozen-migration-source"}
interface Evidence{db:Firestore;principal:WalletPrincipal;deployment:WalletDeployment;enrollment:FenceEnrollment;snapshot:MigrationSnapshot}
const proofs=new WeakMap<object,Evidence>();
async function inventory(db:Firestore):Promise<DocumentReference[]>{
 const result:DocumentReference[]=[];
 async function walk(collection:CollectionReference):Promise<void>{
  for(const ref of await collection.listDocuments()){
   result.push(ref);if(result.length>MIGRATION_LIMITS.records)throw new MigrationError();
   for(const child of await ref.listCollections())await walk(child);
  }
 }
 for(const c of await db.listCollections())if(c.id!=="apiRateLimits")await walk(c);
 return result.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
}
async function frozen(e:Omit<Evidence,"snapshot">){
 assertShadowEmulator(e.db,e.principal,e.deployment);
 const f=await new FinancialFence(e.db,e.principal,e.deployment).observe(e.enrollment);
 if(f.policy?.control.mode!=="frozen")throw new MigrationError();return f;
}
async function collect(e:Omit<Evidence,"snapshot">):Promise<MigrationSnapshot>{
 const fence=await frozen(e),refs=await inventory(e.db);
 const captured=await e.db.runTransaction(async tx=>{
  const docs=[];let bytes=0;
  for(let n=0;n<refs.length;n+=100){
   for(const d of await tx.getAll(...refs.slice(n,n+100)))if(d.exists){
    bytes+=Buffer.byteLength(canonical(encodeData(d.data())));if(bytes>MIGRATION_LIMITS.bytes)throw new MigrationError();docs.push(d);
   }
  }
  const uids=new Set([e.principal.uid,...docs.filter(d=>d.exists&&/^wallets\/[^/]+$/u.test(d.ref.path)).map(d=>d.id)]);
  let audited=true;
  for(const uid of uids)try{await auditSpending(tx,e.db,uid,"test");}
  catch(error){if(error instanceof SpendingError||error instanceof CreditError||error instanceof FundingError)audited=false;else throw error;}
  const records=docs.map(d=>({path:d.ref.path,revision:d.updateTime!.seconds+":"+d.updateTime!.nanoseconds,data:encodeData(d.data())})) as MigrationRecord[];
  return {records,audited};
 },{readOnly:true});
 if(canonical((await inventory(e.db)).map(r=>r.path))!==canonical(refs.map(r=>r.path))||canonical(await frozen(e))!==canonical(fence))throw new MigrationError();
 const base={format:1 as const,projectId:"demo-nospace-wallet" as const,environment:"test" as const,uid:e.principal.uid,...captured,fence:detach(fence)};
 if(Buffer.byteLength(canonical(base))>MIGRATION_LIMITS.bytes)throw new MigrationError();
 return {...base,digest:digest(base)};
}
/** Complete emulator inventory under an existing global writer freeze; no production/greenfield inference. */
export async function captureFrozenSource(db:Firestore,principal:WalletPrincipal,deployment:WalletDeployment,enrollment:FenceEnrollment):Promise<FrozenSource>{
 const owner={db,principal,deployment:Object.freeze({...deployment}),enrollment:Object.freeze({...enrollment})};
 const snapshot=await collect(owner);const proof=Object.freeze({kind:"frozen-migration-source" as const});
 proofs.set(proof,{...owner,snapshot});return proof;
}
/** Structural copies, old digests and missing controls never authorize staging. */
export function sourceSnapshot(proof:FrozenSource):MigrationSnapshot{
 const e=proofs.get(proof);if(!e)throw new MigrationError();return detach(e.snapshot);
}
/** Re-enumerate all source records, revisions and controls; unchanged balance is insufficient. */
export async function revalidateSource(proof:FrozenSource):Promise<void>{
 const e=proofs.get(proof);if(!e||canonical(await collect(e))!==canonical(e.snapshot))throw new MigrationError();
}
