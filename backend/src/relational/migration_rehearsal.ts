import type { PoolClient } from "pg";
import type { DiagnosticDeployment } from "./contracts.js";
import type { FrozenSource } from "./migration_source.js";
import { revalidateSource } from "./migration_source.js";
import { publishMigration } from "./migration_staging.js";
import type { MigrationRun } from "./migration_staging.js";
import { MigrationError } from "./migration_contracts.js";
export interface PublishedRehearsal{readonly kind:"published-rehearsal"}
const publications=new WeakMap<object,{source:FrozenSource;identity:string;database:string}>();
/** In-memory provenance is reacquired after restart; a persisted status/hash cannot mint it. */
export function publishedGuard(value:PublishedRehearsal,config:DiagnosticDeployment):()=>Promise<void>{
 const entry=publications.get(value);
 if(!entry||entry.identity!==config.identity||entry.database!==config.database)throw new MigrationError();
 return ()=>revalidateSource(entry.source);
}
/** Explicit local rehearsal. Publication never grants production or cross-database authority. */
export async function rehearsePublication(c:PoolClient,config:DiagnosticDeployment,source:FrozenSource,run:MigrationRun){
 if(run.state==="quarantined")return {state:"quarantined" as const,production:false as const};
 const state=await publishMigration(c,config,source,run);
 await revalidateSource(source);
 const publication=Object.freeze({kind:"published-rehearsal" as const});
 publications.set(publication,{source,identity:config.identity,database:config.database});
 return {state,production:false as const,publication};
}
