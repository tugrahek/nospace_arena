import assert from "node:assert/strict";
import { test } from "node:test";
import { attachedSecretTransport, qualificationPassword } from "../src/qualification/secret.js";
import { crc32c } from "../src/staging/kms.js";
import { qualificationFixture, secretResult } from "./qualification_fixtures.js";

test("secret callback is lazy, exact-version, uncached and supplies only checked synthetic UTF8", async () => {
  const c = qualificationFixture(); const versions: string[] = [];
  const password = qualificationPassword(c, async version => { versions.push(version); return secretResult(version); });
  assert.equal(versions.length, 0);
  assert.equal(await password(), "SYNTHETIC_QUALIFICATION_PASSWORD");
  assert.equal(await password(), "SYNTHETIC_QUALIFICATION_PASSWORD");
  assert.deepEqual(versions, [c.passwordVersion, c.passwordVersion]);
});

test("secret callback rejects wrong version, missing/corrupt checksum, malformed base64/UTF8 and unbounded/control payloads", async () => {
  const c = qualificationFixture(); const good = secretResult(c.passwordVersion);
  const invalid = [null, {}, { ...good, name: c.passwordVersion.replace("/7", "/8") },
    { name: good.name, payload: { data: good.payload.data } },
    { name: good.name, payload: { ...good.payload, dataCrc32c: "0" } },
    { name: good.name, payload: { data: "////", dataCrc32c: "0" } },
    { name: good.name, payload: { data: "////", dataCrc32c: crc32c(Buffer.from("////", "base64")) } },
    { name: good.name, payload: { data: "YQ==\n", dataCrc32c: "0" } },
    secretResult(c.passwordVersion, ""), secretResult(c.passwordVersion, " "),
    secretResult(c.passwordVersion, "x\u0000y"), secretResult(c.passwordVersion, "x\ny"),
    secretResult(c.passwordVersion, "x".repeat(4097))];
  for (const value of invalid) {
    await assert.rejects(qualificationPassword(c, async () => value)(), { message: "qualification-secret-unavailable" });
  }
});

test("attached metadata transport rejects wrong account environment, alternate version and later overrides without network", async () => {
  const c = qualificationFixture();
  assert.throws(() => attachedSecretTransport(c, {}));
  const env: NodeJS.ProcessEnv = { K_SERVICE: c.service, GOOGLE_CLOUD_PROJECT: c.projectId };
  const send = attachedSecretTransport(c, env); // Construction never requests a token or secret.
  await assert.rejects(send(c.passwordVersion.replace("/7", "/8")), { message: "qualification-secret-unavailable" });
  env.GCE_METADATA_HOST = "PRIVATE_CANARY";
  await assert.rejects(send(c.passwordVersion), { message: "qualification-secret-unavailable" });
});

test("provider error is sanitized and never retried or replaced with an ambient password", async () => {
  const c = qualificationFixture(); let calls = 0;
  await assert.rejects(qualificationPassword(c, async () => { calls++; throw new Error("PRIVATE_CANARY"); })(),
    { message: "qualification-secret-unavailable" });
  assert.equal(calls, 1); assert.throws(() => qualificationPassword({ ...c }, async () => ({})));
});

test("expiry during secret fetch discards response and rejects subsequent authentication before transport", async t => {
  const c = qualificationFixture(); let calls = 0;
  const password = qualificationPassword(c, async () => {
    calls++; t.mock.method(Date, "now", () => Date.parse(c.neon.sessionExpiresAt)); return secretResult(c.passwordVersion);
  });
  await assert.rejects(password(), { message: "qualification-secret-unavailable" });
  await assert.rejects(password()); assert.equal(calls, 1);
});

test("hung secret fetch has an absolute deadline and late response never yields a password", async t => {
  const c = qualificationFixture(); let complete!: (v: unknown) => void; let calls = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const password = qualificationPassword(c, () => { calls++; return new Promise(resolve => { complete = resolve; }); });
  const result = assert.rejects(password(), { message: "qualification-secret-unavailable" });
  t.mock.timers.tick(5000); await result; complete(secretResult(c.passwordVersion)); assert.equal(calls, 1);
});
