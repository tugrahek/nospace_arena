import assert from "node:assert/strict";
import { test } from "node:test";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { AuthenticationError, AuthenticationUnavailableError, assertGooglePrincipal, requireGooglePrincipal } from "../src/auth.js";
import type { WalletPrincipal } from "../src/auth.js";
import { assertVerifiedIdentity, requireVerifiedIdentity } from "../src/identity/verified_principal.js";
import type { VerifiedIdentityPrincipal } from "../src/identity/verified_principal.js";
import { claims, principal } from "./identity_contract_fixtures.js";

for (const provider of ["anonymous", "google.com"]) {
  test(`new identity boundary verifies ${provider} with revocation enabled`, async () => {
    const calls: unknown[][] = [];
    const decoded = claims(provider);
    const p = await requireVerifiedIdentity("Bearer synthetic", { async verifyIdToken(...args) { calls.push(args); return decoded; } });
    assert.deepEqual(calls, [["synthetic", true]]);
    assert.deepEqual(p, { uid: "guest-a", signInProvider: provider, expiresAtMs: decoded.exp * 1000 });
    assert.equal(Object.isFrozen(p), true);
    assertVerifiedIdentity(p);
    assert.throws(() => assertGooglePrincipal(p as unknown as WalletPrincipal), AuthenticationError);
  });
}

test("copies, JSON, prototypes and old Google capabilities cannot enter the new boundary", async () => {
  const p = await principal();
  const old = await requireGooglePrincipal("Bearer synthetic", { verifyIdToken: async () => claims("google.com") });
  for (const forged of [{ ...p }, JSON.parse(JSON.stringify(p)), Object.create(p), old, null, 5]) {
    assert.throws(() => assertVerifiedIdentity(forged as VerifiedIdentityPrincipal), AuthenticationError);
  }
  assertGooglePrincipal(old);
});

test("anonymous restart and same-UID Google link preserve UID without minting financial authority", async () => {
  const before = await principal();
  const restart = await principal();
  const linked = await principal("google.com");
  assert.equal(before.uid, restart.uid);
  assert.equal(linked.uid, before.uid);
  assert.notEqual(before, restart);
  await assert.rejects(requireGooglePrincipal("Bearer synthetic", { verifyIdToken: async () => claims() }), AuthenticationError);
});

test("linked-provider metadata never replaces the verified sign-in provider or proves game ownership", async () => {
  const decoded = claims(); decoded.firebase.identities = { "google.com": ["synthetic-provider-id"] };
  const p = await requireVerifiedIdentity("Bearer synthetic", { verifyIdToken: async () => decoded });
  assert.equal(p.signInProvider, "anonymous");
  assert.equal(Object.hasOwn(p, "ownership"), false);
});

test("malformed headers and oversized input fail before Admin", async () => {
  let calls = 0;
  for (const h of [null, undefined, 1, [], ["Bearer a"], "", "bearer a", "Bearer a b", " Bearer a", "Bearer a\n", `Bearer ${"x".repeat(8192)}`]) {
    await assert.rejects(requireVerifiedIdentity(h, { verifyIdToken: async () => { calls++; return claims(); } }), AuthenticationError);
  }
  assert.equal(calls, 0);
});

test("unsupported sign-in providers and unsafe UIDs fail closed", async () => {
  for (const provider of ["password", "custom", "apple.com", "", "google.com "]) {
    await assert.rejects(principal(provider), AuthenticationError);
  }
  for (const uid of ["", " ", "x/y", ".", "..", "__reserved__", "x\n", "x\u0000", "x".repeat(129)]) {
    await assert.rejects(principal("anonymous", uid), AuthenticationError);
  }
});

test("subject mismatch, missing provider, malformed and expired expiry are rejected", async () => {
  for (const change of [{ sub: "foreign" }, { firebase: undefined }, { exp: 0 }, { exp: NaN }, { exp: Infinity }, { exp: 1.5 }]) {
    const decoded = { ...claims(), ...change } as ReturnType<typeof claims>;
    await assert.rejects(requireVerifiedIdentity("Bearer synthetic", { verifyIdToken: async () => decoded }), AuthenticationError);
  }
  for (const decoded of [null, undefined, 5]) {
    await assert.rejects(requireVerifiedIdentity("Bearer synthetic", {
      verifyIdToken: async () => decoded as unknown as ReturnType<typeof claims>,
    }), AuthenticationError);
  }
});

test("issued principal expires even if retained by the caller", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const p = await principal();
  t.mock.timers.setTime(p.expiresAtMs);
  assert.throws(() => assertVerifiedIdentity(p), AuthenticationError);
});

test("revocation/provider failures are sanitized; service outages stay distinct", async () => {
  for (const code of ["auth/id-token-revoked", "auth/user-disabled", "auth/argument-error", "auth/internal-error", "ETIMEDOUT"]) {
    await assert.rejects(requireVerifiedIdentity("Bearer secret-token", {
      verifyIdToken: async () => { throw Object.assign(new Error("private-response"), { code }); },
    }), error => {
      assert.ok(error instanceof (code === "auth/internal-error" || code === "ETIMEDOUT" ? AuthenticationUnavailableError : AuthenticationError));
      assert.equal(JSON.stringify(error).includes("private"), false);
      assert.equal(error.stack?.includes("secret-token"), false);
      return true;
    });
  }
});

test("bounded verifier timeout does not mint a late principal or retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  let finish!: (value: ReturnType<typeof claims>) => void;
  const result = requireVerifiedIdentity("Bearer synthetic", { verifyIdToken: () => {
    calls++; return new Promise(resolve => { finish = resolve; });
  } });
  const rejected = assert.rejects(result, AuthenticationUnavailableError);
  await Promise.resolve();
  t.mock.timers.tick(5000);
  await rejected;
  finish(claims());
  assert.equal(calls, 1);
});

test("real Admin rejects an unsigned anonymous token without a provider call", async () => {
  const app = initializeApp({ projectId: "demo-identity-contract" }, "identity-contract-negative");
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const forged = `${encode({ alg: "none", typ: "JWT" })}.${encode(claims())}.`;
  try { await assert.rejects(requireVerifiedIdentity(`Bearer ${forged}`, getAuth(app)), AuthenticationError); }
  finally { await deleteApp(app); }
});
