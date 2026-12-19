import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseStagingConfig } from "../src/staging/config.js";
import { crc32c, stagingKeys } from "../src/staging/kms.js";

function config() {
  const r = JSON.parse(readFileSync("ops/staging-config.example.json", "utf8"));
  return parseStagingConfig({ ...r, deploymentIdentity: "a".repeat(64), schemaDigest: "b".repeat(64),
    image: r.image.replace("REPLACE_WITH_REVIEWED_IMAGE_DIGEST", "c".repeat(64)), proxyImage: r.proxyImage.replace("REPLACE_WITH_REVIEWED_PROXY_DIGEST", "d".repeat(64)),
    sessionExpiresAt: new Date(Date.now() + 3600000).toISOString(), invokerExceptionApproved: true });
}
test("KMS envelope wrapper validates version, checksum and payload length without adding dependencies", async () => {
  assert.equal(crc32c(Buffer.from("123456789")), "3808858755"); const c = config(); const plain = Buffer.alloc(32, 7); const wrapped = Buffer.from("synthetic-ciphertext");
  const routes: string[] = [];
  const keys = stagingKeys(c, async (url, data) => {
    routes.push(url); assert.ok(!url.includes("cryptoKeyVersions"));
    if (url.endsWith(":encrypt")) { assert.equal(data.plaintextCrc32c, crc32c(plain));
      return { name: c.kmsEncryptVersion, verifiedPlaintextCrc32c: true, ciphertext: wrapped.toString("base64"), ciphertextCrc32c: crc32c(wrapped) }; }
    assert.equal(data.ciphertextCrc32c, crc32c(wrapped)); return { plaintext: plain.toString("base64"), plaintextCrc32c: crc32c(plain) };
  });
  const result = await keys.wrap(plain); assert.deepEqual(result.wrappedKey, wrapped);
  assert.deepEqual(await keys.unwrap(wrapped, result.keyVersion), plain); assert.equal(routes.length, 2);
  await assert.rejects(keys.unwrap(wrapped, "projects/foreign/key"), /staging-key-unavailable/u);
  await assert.rejects(keys.wrap(Buffer.alloc(31)), /staging-key-unavailable/u); assert.equal(routes.length, 2);
});
test("KMS corruption, primary rotation and errors fail closed without exposing provider canaries or retry", async () => {
  const c = config(); const plain = Buffer.alloc(32); const body = { name: c.kmsEncryptVersion, verifiedPlaintextCrc32c: true,
    ciphertext: "YQ==", ciphertextCrc32c: crc32c(Buffer.from("a")) }; let calls = 0;
  for (const patch of [{ name: c.kmsEncryptVersion + "9" }, { verifiedPlaintextCrc32c: false }, { ciphertextCrc32c: "0" }, { ciphertext: "!!" }]) {
    const key = stagingKeys(c, async () => { calls++; return { ...body, ...patch }; });
    await assert.rejects(key.wrap(plain), { message: "staging-key-unavailable" });
  }
  const key = stagingKeys(c, async () => { calls++; throw new Error("CANARY_PROVIDER_SECRET"); });
  await assert.rejects(key.wrap(plain), { message: "staging-key-unavailable" }); assert.equal(calls, 5);
  await assert.rejects(stagingKeys(c, async () => ({ plaintext: plain.toString("base64"), plaintextCrc32c: "0" })).unwrap(Buffer.from("a"), c.kmsEncryptVersion));
});
