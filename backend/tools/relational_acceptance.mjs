import pg from 'pg';
import {readFileSync,writeFileSync,statfsSync,realpathSync} from 'node:fs';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
const evidence=process.env.P1_EVIDENCE;
if(!evidence)throw new Error('P1_EVIDENCE required');
const config=JSON.parse(readFileSync(resolve(evidence,'runtime.json'),'utf8'));
if(config.host!=='127.0.0.1'||!/^p1_[a-z0-9_]+$/.test(config.database)||!config.projectId.startsWith('demo-'))throw new Error('Unsafe target');
const data=process.env.P1_DATA_DIRECTORY;
if(!data)throw new Error('Explicit diagnostic data directory required');
for(const [path,reserve] of [[data,process.argv.includes('--setup')?80*1024**3:22*1024**3],[evidence,3*1024**3]]){const s=statfsSync(path);if(s.bavail*s.bsize<reserve)throw new Error('Diagnostic disk reserve breached');}
const pool=new pg.Pool({host:config.host,port:config.port,database:config.database,user:'postgres',max:1,connectionTimeoutMillis:5000,statement_timeout:120000,query_timeout:125000});
try{
 const c=await pool.connect();
 try{
  const actual=(await c.query("SELECT current_setting('data_directory') path")).rows[0].path;
  if(realpathSync(actual).toLowerCase()!==realpathSync(data).toLowerCase())throw new Error('Diagnostic data directory mismatch');
  if(process.argv.includes('--setup')){
   if((await c.query("SELECT to_regnamespace('finance') existing")).rows[0].existing)throw new Error('Existing financial schema: refusing overwrite');
   await c.query('BEGIN');await c.query("SET LOCAL transaction_timeout='600s'");
   for(const n of ['001_financial_core.sql','002_financial_guards.sql'])await c.query(readFileSync(new URL('../sql/'+n,import.meta.url),'utf8'));
   await c.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC; DO $$BEGIN CREATE ROLE p1_app LOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END$$; GRANT p1_runtime TO p1_app; DO $$BEGIN CREATE ROLE p1_admin LOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END$$; GRANT p1_enroller TO p1_admin");
   await c.query("INSERT INTO finance.deployment VALUES(true,$1,$2,'test','diagnostic',1)",[config.identity,config.projectId]);
   await c.query('COMMIT');
  }
  const runtime=(await c.query("SELECT version() postgres,current_setting('fsync') fsync,current_setting('synchronous_commit') synchronous_commit,current_setting('full_page_writes') full_page_writes,current_setting('shared_buffers') shared_buffers,current_setting('max_connections') max_connections,current_setting('max_pred_locks_per_transaction') predicate_transaction,current_setting('max_pred_locks_per_relation') predicate_relation,current_setting('max_pred_locks_per_page') predicate_page,current_setting('max_locks_per_transaction') ddl_locks,current_setting('temp_file_limit') temp_file_limit,current_setting('track_io_timing') track_io_timing")).rows[0];
  const dependencies={};for(const name of ['pg','@types/pg']){const p=JSON.parse(readFileSync(new URL('../node_modules/'+name+'/package.json',import.meta.url),'utf8'));dependencies[name]={name:p.name,version:p.version};}
  const lock=readFileSync(new URL('../package-lock.json',import.meta.url));
  writeFileSync(resolve(evidence,'runtime-fingerprint.json'),JSON.stringify({node:process.version,postgres:runtime,dependencies,lockSha256:createHash('sha256').update(lock).digest('hex'),production:false},null,2));
 }finally{c.release();}
}finally{await pool.end();}
