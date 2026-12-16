import pg from 'pg';
import {readFileSync,writeFileSync,statfsSync,realpathSync} from 'node:fs';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const evidence=process.env.P1_EVIDENCE,data=process.env.P1_DATA_DIRECTORY;
if(!evidence||!data)throw new Error('Explicit isolated evidence/data required');
const config=JSON.parse(readFileSync(resolve(evidence,'runtime.json'),'utf8'));
if(config.host!=='127.0.0.1'||!/^p1_lifecycle_[a-z0-9_]+$/.test(config.database)||config.lifecycle!==2||!config.projectId.startsWith('demo-'))throw new Error('Unsafe lifecycle target');
for(const [p,minimum]of [[data,process.argv.includes('--setup')?80*1024**3:62*1024**3],[evidence,3*1024**3]]){
 const s=statfsSync(p);if(s.bavail*s.bsize<minimum)throw new Error('Lifecycle disk reserve breached');
}
if(process.argv.includes('--setup')){
 const setup=spawnSync(process.execPath,[fileURLToPath(new URL('./relational_acceptance.mjs',import.meta.url)),'--setup'],{stdio:'inherit',env:process.env,timeout:600000,windowsHide:true});
 if(setup.status!==0)throw new Error('Base setup failed');
}
const pool=new pg.Pool({...config,user:'postgres',max:1,connectionTimeoutMillis:5000,statement_timeout:120000,query_timeout:125000});
try{
 const c=await pool.connect();
 try{
  const actual=(await c.query("SELECT current_setting('data_directory') path")).rows[0].path;
  if(realpathSync(actual).toLowerCase()!==realpathSync(data).toLowerCase())throw new Error('Unexpected cluster');
  if(process.argv.includes('--setup')||process.argv.includes('--extend')){
   const pin=(await c.query('SELECT identity FROM finance.deployment')).rows;
   if(pin.length!==1||pin[0].identity!==config.identity)throw new Error('Deployment identity mismatch');
   if((await c.query("SELECT to_regclass('finance.lifecycle_schema') present")).rows[0].present)throw new Error('Existing lifecycle schema refused');
   await c.query('BEGIN');await c.query("SET LOCAL transaction_timeout='600s'");
   for(const n of ['003_financial_lifecycle.sql','004_lifecycle_audit.sql','005_lifecycle_mutations.sql','006_consumption_guards.sql'])
    await c.query(readFileSync(new URL('../sql/'+n,import.meta.url),'utf8'));
   await c.query('COMMIT');
  }
  const runtime=(await c.query(`SELECT version() postgres,current_setting('fsync') fsync,current_setting('synchronous_commit') synchronous_commit,
   current_setting('full_page_writes') full_page_writes,current_setting('shared_buffers') shared_buffers,current_setting('max_connections') max_connections,
   current_setting('max_pred_locks_per_transaction') predicate_transaction,current_setting('max_pred_locks_per_relation') predicate_relation,
   current_setting('max_pred_locks_per_page') predicate_page,current_setting('max_locks_per_transaction') ddl_locks,current_setting('temp_file_limit') temp_file_limit,
   current_setting('track_io_timing') track_io_timing`)).rows[0];
  const lifecycle=(await c.query('SELECT version FROM finance.lifecycle_schema')).rows;
  if(lifecycle.length!==1||lifecycle[0].version!==2)throw new Error('Missing lifecycle contract');
  writeFileSync(resolve(evidence,'lifecycle-runtime-fingerprint.json'),JSON.stringify({node:process.version,runtime,lifecycle,
   sqlSha256:Object.fromEntries(['001_financial_core.sql','002_financial_guards.sql','003_financial_lifecycle.sql','004_lifecycle_audit.sql','005_lifecycle_mutations.sql','006_consumption_guards.sql'].map(n=>[n,createHash('sha256').update(readFileSync(new URL('../sql/'+n,import.meta.url))).digest('hex')])),
   lockSha256:createHash('sha256').update(readFileSync(new URL('../package-lock.json',import.meta.url))).digest('hex'),production:false,migration:false},null,2));
 }finally{c.release();}
}finally{await pool.end();}
