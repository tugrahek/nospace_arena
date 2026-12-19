import { GoogleAuth } from "google-auth-library";
import type { KeyWrapper } from "../token_store.js";
import { assertStagingConfig, STAGING_LIMITS } from "./config.js";
import type { StagingConfig } from "./config.js";

export type KmsTransport = (url: string, data: Readonly<Record<string, unknown>>) => Promise<unknown>;
/** Castagnoli checksum without adding a dependency; input is bounded by the envelope boundary. */
export function crc32c(bytes: Uint8Array): string {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0x82f63b78 : 0);
  }
  return String((crc ^ 0xffffffff) >>> 0);
}
function decode(value: unknown): Buffer {
  if (typeof value !== "string" || value.length < 1 || value.length > 65536) throw new Error("kms-invalid");
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) throw new Error("kms-invalid"); return bytes;
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("kms-invalid");
  return value as Record<string, unknown>;
}
/** Existing ADC library; no raw response, error, credentials or key material reaches logs or callers. */
export function kmsTransport(): KmsTransport {
  const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloudkms"] });
  return async (url, data) => {
    const result = await auth.request({ url, method: "POST", data, timeout: STAGING_LIMITS.dependencyMs, retry: false });
    return result.data;
  };
}
/** KMS primary may rotate: wrap succeeds only when returned version equals the explicitly approved one. */
export function stagingKeys(c: StagingConfig, send: KmsTransport = kmsTransport()): KeyWrapper {
  assertStagingConfig(c); const key = c.kmsEncryptVersion.replace(/\/cryptoKeyVersions\/\d+$/u, "");
  const url = `https://cloudkms.googleapis.com/v1/${key}`;
  return Object.freeze({
    async wrap(input: Uint8Array) {
      try {
        assertStagingConfig(c); if (input.byteLength !== 32) throw new Error();
        const r = record(await send(url + ":encrypt", { plaintext: Buffer.from(input).toString("base64"), plaintextCrc32c: crc32c(input) }));
        const wrappedKey = decode(r.ciphertext);
        if (r.name !== c.kmsEncryptVersion || r.verifiedPlaintextCrc32c !== true || String(r.ciphertextCrc32c) !== crc32c(wrappedKey)) throw new Error();
        return { wrappedKey, keyVersion: c.kmsEncryptVersion };
      } catch { throw new Error("staging-key-unavailable"); }
    },
    async unwrap(input: Uint8Array, version: string) {
      let plaintext: Buffer | undefined;
      try {
        assertStagingConfig(c);
        if (!c.kmsDecryptVersions.includes(version) || input.byteLength < 1 || input.byteLength > 49152) throw new Error();
        const r = record(await send(url + ":decrypt", { ciphertext: Buffer.from(input).toString("base64"), ciphertextCrc32c: crc32c(input) }));
        plaintext = decode(r.plaintext);
        if (plaintext.length !== 32 || String(r.plaintextCrc32c) !== crc32c(plaintext)) throw new Error();
        return plaintext;
      } catch { plaintext?.fill(0); throw new Error("staging-key-unavailable"); }
    },
  });
}
