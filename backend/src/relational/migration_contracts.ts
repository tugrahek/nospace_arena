import { createHash } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
export const MIGRATION_LIMITS=Object.freeze({records:10000,bytes:16*1024*1024,statementMs:120000,queryMs:125000,totalMs:600000});
export interface MigrationRecord{readonly path:string;readonly revision:string;readonly data:unknown}
export interface MigrationSnapshot{readonly format:1;readonly projectId:"demo-nospace-wallet";readonly environment:"test";readonly uid:string;readonly audited:boolean;
 readonly records:readonly MigrationRecord[];readonly fence:unknown;readonly digest:string}
export type Rows=Record<string,unknown>[];
export interface MigrationImage{readonly uid:string;readonly accounts:Rows;readonly catalogs:Rows;readonly catalog_head:Rows;
 readonly purchases:Rows;readonly sources:Rows;readonly ledger:Rows;readonly outboxes:Rows;readonly commands:Rows;
 readonly receipts:Rows;readonly allocations:Rows;readonly grant_events:Rows;readonly grants:Rows;
 readonly bindings:Rows;readonly intents:Rows}
export class MigrationError extends Error{constructor(){super("migration-review-required");}}
/** Stable evidence hash only. Never a source-authority credential. */
export function canonical(value:unknown):string{
 if(value instanceof Timestamp)return canonical({$timestamp:[value.seconds,value.nanoseconds]});
 if(Array.isArray(value))return "["+value.map(canonical).join(",")+"]";
 if(value!==null&&typeof value==="object")return "{"+Object.keys(value).sort().map(k=>JSON.stringify(k)+":"+canonical((value as Record<string,unknown>)[k])).join(",")+"}";
 if(value===undefined||typeof value==="number"&&!Number.isFinite(value))throw new MigrationError();
 return JSON.stringify(value);
}
export function digest(value:unknown):string{return createHash("sha256").update(canonical(value)).digest("hex");}
/** Detach timestamp-preserving raw source records before asynchronous work. */
export function detach<T>(value:T):T{return JSON.parse(canonical(value)) as T;}
/** Encode every source object explicitly so marker-shaped ordinary objects cannot impersonate timestamps. */
export function encodeData(value:unknown):unknown{
 if(value instanceof Timestamp)return {$timestamp:[value.seconds,value.nanoseconds]};
 if(value instanceof Uint8Array)return {$bytes:Buffer.from(value).toString("base64")};
 if(Array.isArray(value))return value.map(encodeData);
 if(value!==null&&typeof value==="object"){
  if(Object.getPrototypeOf(value)!==Object.prototype&&Object.getPrototypeOf(value)!==null)throw new MigrationError();
  return {$object:Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>[k,encodeData(v)])};
 }
 if(typeof value==="number"&&!Number.isFinite(value))return {$number:String(value)};
 if(value===undefined)throw new MigrationError();return value;
}
/** Decode only the source encoding; raw source timestamp precision and value types are retained. */
export function revive(value:unknown):unknown{
 if(Array.isArray(value))return value.map(revive);
 if(value!==null&&typeof value==="object"){
  const d=value as Record<string,unknown>;
  if(Object.keys(d).length===1&&Array.isArray(d.$timestamp))return new Timestamp(d.$timestamp[0] as number,d.$timestamp[1] as number);
  if(Object.keys(d).length===1&&Array.isArray(d.$object))return Object.fromEntries((d.$object as [string,unknown][]).map(([k,v])=>[k,revive(v)]));
  if(Object.keys(d).length===1&&typeof d.$number==="string")return Number(d.$number);
  if(Object.keys(d).length===1&&typeof d.$bytes==="string")return Buffer.from(d.$bytes,"base64");
  return Object.fromEntries(Object.entries(d).map(([k,v])=>[k,revive(v)]));
 }
 return value;
}
