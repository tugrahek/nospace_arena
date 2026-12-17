import { Timestamp } from "firebase-admin/firestore";
import { validateWallet,originalResult } from "../credit.js";
import { validateReceipt,validateEntitlement,same } from "../spending_contracts.js";
import { validateUnlockCatalog,catalogDigest,activeCatalog } from "../unlock_catalog.js";
import { validateFundingLot,fundingFromCredit } from "../funding_lots.js";
import type { VerifiedPurchase } from "../models.js";
import { MigrationError,revive,digest } from "./migration_contracts.js";
import type { MigrationSnapshot,MigrationImage,Rows } from "./migration_contracts.js";
type Data=Record<string,unknown>;
function object(v:unknown):Data{if(!v||typeof v!=="object"||Array.isArray(v))throw new MigrationError();return v as Data;}
function time(v:unknown):{sec:number;nano:number}{if(!(v instanceof Timestamp))throw new MigrationError();return {sec:v.seconds,nano:v.nanoseconds};}
function rowTime(v:unknown){const t=time(v);return {sec:t.sec,nano:t.nano};}
function appendCommand(rows:Rows,uid:string,kind:string,id:string,payload:unknown,result:unknown){
 rows.push({uid,kind,id,payload,result,token:digest(["imported-complete",uid,kind,id]),state:"complete",audit_xid:null,audit_revision:null});
}
/** Complete supported V1 history only. Unknown/refund/lease/token formats are quarantined, never discarded. */
export function mapMigration(snapshot:MigrationSnapshot):MigrationImage{
 if(snapshot.format!==1||snapshot.projectId!=="demo-nospace-wallet"||snapshot.environment!=="test"||snapshot.audited!==true)throw new MigrationError();
 const docs=new Map(snapshot.records.map(r=>[r.path,object(revive(r.data))]));
 if(docs.size!==snapshot.records.length)throw new MigrationError();
 const image:MigrationImage={uid:snapshot.uid,accounts:[],catalogs:[],catalog_head:[],purchases:[],sources:[],ledger:[],outboxes:[],
 commands:[],receipts:[],allocations:[],grant_events:[],grants:[],bindings:[],intents:[]};
 const supported=/^(?:wallets\/[^/]+(?:\/(?:ledger|fundingLots|spendReceipts|spendAllocations|entitlements|entitlementState|fundingMigration)\/[^/]+)?|purchases\/[^/]+|consumptionOutbox\/[^/]+|paidUnlockCatalog(?:Versions)?\/[^/]+|accountBindings\/[^/]+|bindingOwners\/[^/]+|checkoutIntents\/[^/]+|shadowFinancialFence[^/]*\/[^/]+(?:\/receipts\/[^/]+)?)$/u;
 for(const path of docs.keys())if(!supported.test(path))throw new MigrationError();
 const owners=new Set([snapshot.uid,...[...docs.keys()].filter(p=>/^wallets\/[^/]+$/u.test(p)).map(p=>p.split("/")[1]!)]);
 for(const uid of owners)mapAccount(image,docs,uid,snapshot.digest);
 for(const [path,data]of docs){
  if(path.startsWith("paidUnlockCatalogVersions/")){validateUnlockCatalog(data);if(String(data.version)!==path.split("/")[1])throw new MigrationError();
   image.catalogs.push({version:data.version,data,digest:catalogDigest(data)});
  }else if(path==="paidUnlockCatalog/active"){
   const catalog=docs.get("paidUnlockCatalogVersions/"+data.version);activeCatalog(data,catalog,"test");
   image.catalog_head.push({singleton:true,version:data.version});
  }else if(path.startsWith("purchases/"))mapCredit(image,docs,path,data,owners);
  else if(/^wallets\/[^/]+\/ledger\//u.test(path))mapLedger(image,path,data);
  else if(/^wallets\/[^/]+\/spendReceipts\//u.test(path))mapReceipt(image,docs,path,data);
  else if(/^wallets\/[^/]+\/entitlements\//u.test(path))mapGrant(image,path,data);
  else if(path.startsWith("accountBindings/"))mapBinding(image,docs,path,data);
  else if(path.startsWith("checkoutIntents/"))mapIntent(image,path,data);
 }
 if(image.catalog_head.length!==1||!image.catalogs.length)throw new MigrationError();
 // Every funding/outbox/allocation/right has an authoritative matching source; no orphan rows hidden by mapping.
 for(const [path,data]of docs){
  if(path.startsWith("consumptionOutbox/")&&!image.purchases.some(p=>p.id===data.purchaseId))throw new MigrationError();
  if(/\/fundingLots\//u.test(path)&&!image.sources.some(s=>s.uid===data.uid&&s.id===data.purchaseId))throw new MigrationError();
  if(/\/spendAllocations\//u.test(path)&&!image.receipts.some(r=>r.uid===data.uid&&r.id===data.spendId&&r.outcome==="purchased"))throw new MigrationError();
  if(path.startsWith("bindingOwners/")&&!image.bindings.some(b=>b.uid===data.uid&&b.binding===path.split("/")[1]))throw new MigrationError();
 }
 return image;
}
function mapAccount(image:MigrationImage,docs:Map<string,Data>,uid:string,source:string){
 const wallet=docs.get("wallets/"+uid);
 if(wallet)validateWallet(wallet,uid);
 else if([...docs].some(([p,d])=>p.startsWith("wallets/"+uid+"/")||d.uid===uid&&p.startsWith("purchases/")))throw new MigrationError();
 const entitlement=docs.get("wallets/"+uid+"/entitlementState/current");
 image.accounts.push({uid,enrollment:digest(["migration-enrollment",source,uid]),frozen:true,status:wallet?.status??"active",
 revision:0,balance:wallet?.paidBalance??0,wallet_version:wallet?.version??0,entitlement_version:entitlement?.version??0});
}
function mapCredit(image:MigrationImage,docs:Map<string,Data>,path:string,data:Data,owners:Set<string>){
 const p=data as unknown as VerifiedPurchase,id=path.split("/")[1]!,uid=p.uid;
 if(!owners.has(uid)||p.purchaseId!==id||p.status!=="credited"||p.environment!=="test")throw new MigrationError();
 const l=docs.get("wallets/"+uid+"/ledger/purchase_credit_"+id),o=docs.get("consumptionOutbox/"+id);
 const credit=originalResult(p,l,o),lot=docs.get("wallets/"+uid+"/fundingLots/"+id);
 validateFundingLot(lot,fundingFromCredit(p,l,uid,id,"test"));
 if(!o||Object.keys(o).some(k=>!["purchaseId","uid","state","attempts","reconciliationAttempts","nextAttemptAt","acknowledgementDeadlineAt"].includes(k)))throw new MigrationError();
 // A cleared/missing lease does not prove that an earlier provider POST settled.
 if(o.state==="pending"&&(o.attempts!==0||(o.reconciliationAttempts??0)!==0))throw new MigrationError();
 const verified=time(p.verifiedAt),s=rowTime(lot.creditedAt),next=time(o.nextAttemptAt),deadline=time(o.acknowledgementDeadlineAt);
 image.purchases.push({id,uid,package:p.packageName,environment:p.environment,sku:p.sku,quantity:p.quantity,coins:p.coins,
 catalog_version:p.catalogVersion,binding:p.accountBinding,status:p.status,verified_sec:verified.sec,verified_nano:verified.nano});
 image.sources.push({uid,id,original:lot.originalCoins,available:lot.availableCoins,allocated:lot.allocatedCoins,retired:0,
 credit_version:lot.creditWalletVersion,...s});
 image.outboxes.push({uid,id,state:o.state,attempts:o.attempts,reconciliation_attempts:o.reconciliationAttempts??0,
 next_sec:next.sec,next_nano:next.nano,deadline_sec:deadline.sec,deadline_nano:deadline.nano});
 appendCommand(image.commands,uid,"credit",id,{sku:p.sku,binding:p.accountBinding},credit);
}
function mapLedger(image:MigrationImage,path:string,data:Data){
 const uid=path.split("/")[1]!,cause=object(data.cause);
 if(data.uid!==uid||!["purchase_credit","unlock_debit"].includes(cause.kind as string)||data.eventId!==path.split("/")[3])throw new MigrationError();
 image.ledger.push({uid,version:data.walletVersion,event_id:data.eventId,kind:cause.kind,ref:cause.purchaseId??cause.spendId,
 delta:data.delta,balance:data.balanceAfter,...rowTime(data.createdAt)});
}
function mapReceipt(image:MigrationImage,docs:Map<string,Data>,path:string,data:Data){
 const uid=path.split("/")[1]!,id=path.split("/")[3]!;validateReceipt(data,uid,"test",id);
 if(data.outcome==="purchased"&&!same(data,docs.get("wallets/"+uid+"/spendAllocations/"+id)))throw new MigrationError();
 image.receipts.push({uid,id,request_id:data.request.requestId,request:data.request,outcome:data.outcome,debit:data.debit,price:data.price,
 catalog_version:data.evaluatedCatalogVersion,catalog_digest:data.catalogDigest,balance:data.balanceAfter,wallet_version:data.walletVersion,
 entitlement_version:data.entitlementVersion,...rowTime(data.createdAt),funding_digest:digest(data.funding.map(f=>[f.purchaseId,f.coins])),format_version:1});
 data.funding.forEach((f,ordinal)=>image.allocations.push({uid,spend_id:id,ordinal,purchase_id:f.purchaseId,coins:f.coins}));
 appendCommand(image.commands,uid,"spend",id,data.request,{spendId:id});
 if(data.outcome==="purchased")image.grant_events.push({uid,version:data.entitlementVersion,spend_id:id,action:"acquired",wallet_version:data.walletVersion,event_id:id});
}
function mapGrant(image:MigrationImage,path:string,data:Data){
 const uid=path.split("/")[1]!;validateEntitlement(data,uid,"test");
 if(path.split("/")[3]!==data.itemKind+"_"+data.itemId)throw new MigrationError();
 image.grants.push({uid,item_id:data.itemId,item_kind:data.itemKind,spend_id:data.spendId,version:data.version,status:data.status});
}
function mapBinding(image:MigrationImage,docs:Map<string,Data>,path:string,data:Data){
 const uid=path.split("/")[1]!,owner=docs.get("bindingOwners/"+data.binding);
 if(data.uid!==uid||data.environment!=="test"||data.packageName!=="com.tugrahek.nospace"||owner?.uid!==uid)throw new MigrationError();
 image.bindings.push({uid,binding:data.binding});
}
function mapIntent(image:MigrationImage,path:string,data:Data){
 if(data.intentId!==path.split("/")[1]||data.environment!=="test"||!["open","claimed"].includes(data.status as string))throw new MigrationError();
 const created=time(data.createdAt),expires=time(data.expiresAt);
 image.intents.push({id:data.intentId,uid:data.uid,binding:data.accountBinding,sku:data.sku,created_sec:created.sec,created_nano:created.nano,
 expires_sec:expires.sec,expires_nano:expires.nano,purchase_id:data.purchaseId??null});
}
