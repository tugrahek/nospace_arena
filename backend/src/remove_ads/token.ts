import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import type { KeyWrapper } from "../token_store.js";
import { ANDROID_PACKAGE } from "../catalog.js";
import { purchaseIdentity } from "../purchase_identity.js";
import { isRecord } from "../verification_contracts.js";
import { REMOVE_ADS_SKU, RemoveAdsError, tokenValue } from "./contracts.js";
export interface EnvelopeContext { readonly uid: string; readonly id: string; readonly intent: string }
const aad = (c: EnvelopeContext) => Buffer.from(JSON.stringify(["nospace.remove-ads",1,ANDROID_PACKAGE,
  REMOVE_ADS_SKU,"test",c.uid,c.id,c.intent]));

/** Standard authenticated envelope encryption, original owner/source/intent bound; no plaintext fallback. */
export async function protect(token: string, context: EnvelopeContext, keys: KeyWrapper): Promise<unknown> {
  tokenValue(token); const key = randomBytes(32), nonce = randomBytes(12);
  try {
    const cipher = createCipheriv("aes-256-gcm",key,nonce); cipher.setAAD(aad(context));
    const data = Buffer.concat([cipher.update(token,"utf8"),cipher.final()]);
    const wrapped = await keys.wrap(key);
    if (!wrapped.wrappedKey.length || wrapped.wrappedKey.length > 32768 || !wrapped.keyVersion || wrapped.keyVersion.length > 2048)
      throw new RemoveAdsError("unavailable");
    return { v: 1, data: data.toString("base64"), nonce: nonce.toString("base64"), tag: cipher.getAuthTag().toString("base64"),
      wrapped: Buffer.from(wrapped.wrappedKey).toString("base64"), keyVersion: wrapped.keyVersion };
  } catch { throw new RemoveAdsError("unavailable"); }
  finally { key.fill(0); }
}

/** Rejects envelope substitution and verifies token identity after authenticated decryption. */
export async function unprotect(raw: unknown, context: EnvelopeContext, keys: KeyWrapper): Promise<string> {
  let key: Buffer | undefined;
  try {
    if (!isRecord(raw) || raw.v !== 1 || typeof raw.keyVersion !== "string" || !raw.keyVersion || raw.keyVersion.length > 2048)
      throw new Error();
    const unwrapped = await keys.unwrap(bytes(raw.wrapped),raw.keyVersion); key = Buffer.from(unwrapped); unwrapped.fill(0);
    if (key.length !== 32) throw new Error();
    const cipher = createDecipheriv("aes-256-gcm",key,bytes(raw.nonce,12)); cipher.setAAD(aad(context));
    cipher.setAuthTag(bytes(raw.tag,16));
    const token = Buffer.concat([cipher.update(bytes(raw.data)),cipher.final()]).toString("utf8"); tokenValue(token);
    if (purchaseIdentity(ANDROID_PACKAGE,token) !== context.id) throw new Error();
    return token;
  } catch { throw new RemoveAdsError("unavailable"); }
  finally { key?.fill(0); }
}
function bytes(raw: unknown, size?: number): Buffer {
  if (typeof raw !== "string" || !raw || raw.length > 65536) throw new Error();
  const value = Buffer.from(raw,"base64");
  if (value.toString("base64") !== raw || (size !== undefined && value.length !== size)) throw new Error();
  return value;
}
