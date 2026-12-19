import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Auth } from "firebase-admin/auth";
import { requireGooglePrincipal } from "../src/auth.js";
import type { FinancialCall } from "../src/financial_backend.js";
import { parseStagingConfig } from "../src/staging/config.js";
import { stagingAuthority } from "../src/staging/authority.js";

test("staging read authority rejects reconstructed principal, non-tester and every financial/provider mutation", async () => {
  const raw = JSON.parse(readFileSync("ops/staging-config.example.json", "utf8"));
  const c = parseStagingConfig({ ...raw, deploymentIdentity: "a".repeat(64), schemaDigest: "b".repeat(64),
    image: raw.image.replace("REPLACE_WITH_REVIEWED_IMAGE_DIGEST", "c".repeat(64)), proxyImage: raw.proxyImage.replace("REPLACE_WITH_REVIEWED_PROXY_DIGEST", "d".repeat(64)),
    sessionExpiresAt: new Date(Date.now() + 3600000).toISOString(), invokerExceptionApproved: true });
  const principal = (uid: string) => requireGooglePrincipal("Bearer synthetic", { verifyIdToken: async (_: string, revoked: boolean) => {
    assert.equal(revoked, true); return { uid, firebase: { sign_in_provider: "google.com" } };
  } } as unknown as Auth);
  const owner = await principal(c.syntheticUids[0]!); let calls = 0;
  const authority = stagingAuthority(c, { execute: async () => { calls++; return { synthetic: true }; } });
  const call = (operation: FinancialCall["operation"]): FinancialCall => ({ operation, body: {}, authorization: "Bearer synthetic" });
  for (const op of ["binding", "intent", "verify", "paid-unlock"] as const) await assert.rejects(authority.execute(owner, call(op)), /service-not-configured/u);
  await assert.rejects(authority.execute({ ...owner }, call("wallet")), /unauthenticated/u);
  await assert.rejects(authority.execute(await principal("non-tester"), call("wallet")), /forbidden/u);
  assert.equal(calls, 0);
  for (const op of ["wallet", "paid-catalog", "paid-receipt", "paid-entitlements", "intent-status"] as const) await authority.execute(owner, call(op));
  assert.equal(calls, 5);
});
