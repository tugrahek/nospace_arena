import { createCipheriv,createDecipheriv,randomBytes } from "node:crypto";
import { purchaseIdentity } from "../purchase_identity.js";
import { ANDROID_PACKAGE } from "../catalog.js";
import type { KeyWrapper,TokenContext } from "../token_store.js";
import { VerificationError } from "../verification_contracts.js";
import { metrics,transaction } from "./connection.js";
import type { FinancialDatabase } from "./connection.js";
import { opaque } from "./lifecycle_contracts.js";
export interface Envelope {readonly format:2;readonly ciphertext:string;readonly nonce:string;readonly tag:string;readonly wrappedDek:string;readonly keyVersion:string}
const aad=(c:TokenContext,i:string)=>Buffer.from(JSON.stringify(["nospace.purchase-token",2,c.purchaseId,c.uid,c.packageName,c.sku,c.environment,i]));
function bytes(s:string,size?:number):Buffer{
  if(typeof s!=="string"||s.length<1||s.length>65536)throw new VerificationError("token-unavailable");
  const b=Buffer.from(s,"base64");if(b.toString("base64")!==s||(size!==undefined&&b.length!==size))throw new VerificationError("token-unavailable");return b;
}
/** Envelope encryption occurs outside SQL; plaintext and keys are never persisted in diagnostics. */
export async function encryptToken(c:TokenContext,intent:string,token:string,keys:KeyWrapper):Promise<Envelope>{
  opaque(intent);opaque(c.purchaseId);const dek=randomBytes(32);
  try{
    if(c.packageName!==ANDROID_PACKAGE||c.environment!=="test"||purchaseIdentity(c.packageName,token)!==c.purchaseId)throw new Error();
    const nonce=randomBytes(12);const cipher=createCipheriv("aes-256-gcm",dek,nonce);cipher.setAAD(aad(c,intent));
    const ciphertext=Buffer.concat([cipher.update(token,"utf8"),cipher.final()]);const wrapped=await keys.wrap(dek);
    if(!wrapped.keyVersion||wrapped.keyVersion.length>2048)throw new Error();
    return {format:2,ciphertext:ciphertext.toString("base64"),nonce:nonce.toString("base64"),tag:cipher.getAuthTag().toString("base64"),
      wrappedDek:Buffer.from(wrapped.wrappedKey).toString("base64"),keyVersion:wrapped.keyVersion};
  }catch{throw new VerificationError("token-unavailable");}finally{dek.fill(0);}
}
/** Authenticate the original owner/intent context and global token identity before returning plaintext. */
export async function decryptToken(value:Envelope,c:TokenContext,intent:string,keys:KeyWrapper):Promise<string>{
  let dek:Buffer|undefined;
  try{
    if(!value||value.format!==2||typeof value.keyVersion!=="string"||!value.keyVersion||value.keyVersion.length>2048)throw new Error();
    dek=Buffer.from(await keys.unwrap(bytes(value.wrappedDek),value.keyVersion));if(dek.length!==32)throw new Error();
    const cipher=createDecipheriv("aes-256-gcm",dek,bytes(value.nonce,12));cipher.setAAD(aad(c,intent));cipher.setAuthTag(bytes(value.tag,16));
    const token=Buffer.concat([cipher.update(bytes(value.ciphertext)),cipher.final()]).toString("utf8");
    if(purchaseIdentity(c.packageName,token)!==c.purchaseId)throw new Error();return token;
  }catch{throw new VerificationError("token-unavailable");}finally{dek?.fill(0);}
}
/** Retains the original envelope on replay. No token deletion or key-loss fallback exists. */
export async function persistToken(db:FinancialDatabase,c:TokenContext,intent:string,token:string,keys:KeyWrapper):Promise<void>{
  const existing=await transaction(db,metrics(),async client=>(await client.query("SELECT envelope FROM finance.protected_tokens WHERE uid=$1 AND id=$2",[c.uid,c.purchaseId])).rows[0]?.envelope as Envelope|undefined,true);
  if(existing){if(await decryptToken(existing,c,intent,keys)!==token)throw new VerificationError('token-unavailable');return;}
  const envelope=await encryptToken(c,intent,token,keys);
  const stored=await transaction(db,metrics(),async client=>{
    await client.query("SELECT finance.persist_token($1,$2,$3,$4,$5)",[c.uid,intent,c.purchaseId,c.sku,JSON.stringify(envelope)]);
    return (await client.query("SELECT envelope FROM finance.protected_tokens WHERE uid=$1 AND id=$2",[c.uid,c.purchaseId])).rows[0].envelope as Envelope;
  });
  if(await decryptToken(stored,c,intent,keys)!==token)throw new VerificationError("token-unavailable");
}
