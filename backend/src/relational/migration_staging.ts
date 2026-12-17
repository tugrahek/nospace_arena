import type { PoolClient } from "pg";
import type { DiagnosticDeployment } from "./contracts.js";
import { sourceSnapshot,revalidateSource } from "./migration_source.js";
import type { FrozenSource } from "./migration_source.js";
import { mapMigration } from "./migration_mapping.js";
import { digest,MigrationError,MIGRATION_LIMITS } from "./migration_contracts.js";
export interface MigrationRun{readonly id:string;readonly token:string;readonly sourceDigest:string;readonly targetIdentity:string;readonly state:string}
async function issuer(c:PoolClient,config:DiagnosticDeployment):Promise<void>{
 const query={text:"SELECT current_database() db,current_user role,host(inet_server_addr()) host,inet_server_port() port,finance.migration_target_identity() identity",query_timeout:5000};
 const r=(await c.query(query)).rows[0];
 if(config.host!=="127.0.0.1"||config.projectId!=="demo-nospace-wallet"||config.lifecycle!==2||!/^p1_lifecycle_integration_[a-z0-9_]+$/u.test(config.database)||
 r.db!==config.database||r.host!==config.host||r.port!==config.port||r.role!=="p1_admin"||r.identity!==config.identity)throw new MigrationError();
}
/** Single-attempt bounded admin transaction; uncertain commit disconnects, never claims rollback. */
async function adminTransaction<T>(c:PoolClient,body:()=>Promise<T>,staging:boolean):Promise<T>{
 let commit=false;const started=performance.now();
 try{
  await c.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
  await c.query(staging?"SET LOCAL transaction_timeout='120s';SET LOCAL statement_timeout='120s';SET LOCAL lock_timeout='5s'":
   "SET LOCAL transaction_timeout='25s';SET LOCAL statement_timeout='25s';SET LOCAL lock_timeout='5s';SET LOCAL jit=off;SET LOCAL enable_seqscan=off;SET LOCAL plan_cache_mode=force_custom_plan");
  const result=await body();if(performance.now()-started>(staging?MIGRATION_LIMITS.totalMs:25000))throw new MigrationError();
  const finish={text:"COMMIT",query_timeout:Math.max(1,Math.floor((staging?MIGRATION_LIMITS.queryMs:30000)-(performance.now()-started)))};
  commit=true;await c.query(finish);return result;
 }catch(e){
  const code=(e as {code?:string}).code;
  if(commit&&code!=="40001"&&code!=="40P01")await c.end().catch(()=>{});
  else await c.query("ROLLBACK").catch(()=>c.end());
  throw new MigrationError();
 }
}
/** Raw complete source is retained even when its mapping must be quarantined. */
export async function stageMigration(c:PoolClient,config:DiagnosticDeployment,proof:FrozenSource,token:string):Promise<MigrationRun>{
 await issuer(c,config);await revalidateSource(proof);const source=sourceSnapshot(proof);
 let image:ReturnType<typeof mapMigration>|null;try{image=mapMigration(source);}catch{image=null;}
 const id=digest(["migration-rehearsal",config.identity,source.digest]);
 const query={text:"SELECT finance.stage_migration($1,$2,$3,$4,$5,$6) state",
 values:[id,token,config.identity,source.digest,JSON.stringify(source),image?JSON.stringify(image):null],query_timeout:125000};
 const state=await adminTransaction(c,async()=>String((await c.query(query)).rows[0].state),true);
 return Object.freeze({id,token,sourceDigest:source.digest,targetIdentity:config.identity,state});
}
/** One transaction publishes all imported wallets and the visibility marker, or none. */
export async function publishMigration(c:PoolClient,config:DiagnosticDeployment,proof:FrozenSource,run:MigrationRun):Promise<string>{
 await issuer(c,config);await revalidateSource(proof);
 if(sourceSnapshot(proof).digest!==run.sourceDigest||run.targetIdentity!==config.identity)throw new MigrationError();
 const query={text:"SELECT finance.publish_migration($1,$2,$3) state",values:[run.id,run.token,run.sourceDigest],query_timeout:25000};
 return adminTransaction(c,async()=>String((await c.query(query)).rows[0].state),false);
}
