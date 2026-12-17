import pg from "pg";
import {readFileSync,writeFileSync,realpathSync,statfsSync} from "node:fs";
import {resolve} from "node:path";
import {createHash} from "node:crypto";
const evidence=process.env.P1_EVIDENCE,data=process.env.P1_DATA_DIRECTORY;
if(!evidence||!data||!process.argv.includes("--setup"))throw new Error("Explicit isolated fresh setup only");
const config=JSON.parse(readFileSync(resolve(evidence,"runtime.json"),"utf8"));
if(config.host!=="127.0.0.1"||config.projectId!=="demo-nospace-wallet"||config.lifecycle!==2||
 !/^p1_lifecycle_integration_[a-z0-9_]+$/u.test(config.database)||!/^[a-f0-9]{64}$/u.test(config.identity))throw new Error("Unsafe rehearsal target");
for(const [path,limit]of [[data,80*1024**3],[evidence,3*1024**3]]){
 const s=statfsSync(path);if(s.bavail*s.bsize<limit)throw new Error("Rehearsal disk reserve breached");
}
const admin=new pg.Client({...config,database:"postgres",user:"postgres",statement_timeout:120000,query_timeout:125000,connectionTimeoutMillis:5000});
await admin.connect();
try{
 const actual=(await admin.query("SHOW data_directory")).rows[0].data_directory;
 if(realpathSync(actual).toLowerCase()!==realpathSync(data).toLowerCase())throw new Error("Unexpected cluster");
 if((await admin.query("SELECT FROM pg_database WHERE datname=$1",[config.database])).rowCount)throw new Error("Refuse existing database overwrite");
 await admin.query("CREATE DATABASE "+config.database+" TEMPLATE template0");
}finally{await admin.end();}
const c=new pg.Client({...config,user:"postgres",statement_timeout:120000,query_timeout:125000,connectionTimeoutMillis:5000});
await c.connect();const started=performance.now();
try{
 await c.query("BEGIN");await c.query("SET LOCAL transaction_timeout='600s'");
 const sqls=["001_financial_core.sql","002_financial_guards.sql","003_financial_lifecycle.sql","004_lifecycle_audit.sql","005_lifecycle_mutations.sql","006_consumption_guards.sql","007_migration_rehearsal.sql"];
 const hashes={};
 for(const name of sqls){
  if(performance.now()-started>600000)throw new Error("Setup aggregate deadline");
  const bytes=readFileSync(new URL("../sql/"+name,import.meta.url));hashes[name]=createHash("sha256").update(bytes).digest("hex");
  await c.query(bytes.toString("utf8"));
 }
 await c.query("INSERT INTO finance.deployment VALUES(true,$1,$2,'test','diagnostic',1)",[config.identity,config.projectId]);
 await c.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
 // Reuse existing accepted cluster roles; no new roles, passwords, grants or production bootstrap.
 const roles=(await c.query("SELECT pg_has_role('p1_app','p1_runtime','MEMBER') app,pg_has_role('p1_admin','p1_enroller','MEMBER') issuer")).rows[0];
 if(!roles.app||!roles.issuer)throw new Error("Accepted diagnostic roles missing");
 await c.query("COMMIT");
 writeFileSync(resolve(evidence,"setup-fingerprint.json"),JSON.stringify({node:process.version,config,sqlSha256:hashes,production:false,createdFresh:true,elapsedMs:performance.now()-started},null,2));
}catch(e){await c.query("ROLLBACK").catch(()=>{});throw e;}finally{await c.end();}
