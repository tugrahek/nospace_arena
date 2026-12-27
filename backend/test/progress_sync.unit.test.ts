import assert from "node:assert/strict";
import test from "node:test";
import { claims } from "./identity_contract_fixtures.js";
import { LEVEL_IDS, mergeStars, parseRequest, parseStars, projection } from "../src/progress_sync/contracts.js";
import { assertProgressPrincipal, requireProgressPrincipal } from "../src/progress_sync/identity.js";
import { ProgressSyncService } from "../src/progress_sync/service.js";

const auth = { verifyIdToken: async () => claims("anonymous", "sync-a") };
const users = { getUser: async (uid: string) => ({ uid, disabled: false, providerData: [{ providerId: "google.com" }] }) };

test("progress max merge is associative commutative idempotent and canonical", () => {
  const values = [{}, { c01: 1 }, { c01: 3, c02: 1 }, { c03: 2 }, { c01: 0 }].map(parseStars);
  for (const a of values) for (const b of values) for (const c of values) {
    assert.deepEqual(mergeStars(a, b), mergeStars(b, a));
    assert.deepEqual(mergeStars(a, a), a);
    assert.deepEqual(mergeStars(mergeStars(a, b), c), mergeStars(a, mergeStars(b, c)));
  }
  assert.equal(LEVEL_IDS.length, 12);
});

test("progress DTO rejects every sensitive field and malformed stars", () => {
  for (const key of ["uid", "currency", "wallet", "debt", "unlocked", "iap_entitlements", "iap_transactions",
    "boost_charges", "armed_boosts", "supply_boxes", "supply_acquisition_days", "last_claim_epoch_day",
    "streak_day", "rewarded_mission_bonus_epoch_day", "mission_progress", "daily_attempts"]) {
    assert.throws(() => parseRequest("merge", { schema: 1, catalog: 1, stars: {}, [key]: 1 }));
    assert.throws(() => parseStars({ [key]: 1 }));
  }
  for (const invalid of [null, [], { c99: 1 }, { c01: true }, { c01: 1.5 }, { c01: -1 }, { c01: 4 }]) {
    assert.throws(() => parseStars(invalid));
  }
  assert.throws(() => parseRequest("preview", { schema: 1, catalog: 1, stars: {} }));
  assert.throws(() => parseRequest("merge", { schema: 2, catalog: 1, stars: {} }));
  assert.throws(() => projection({ schema: 1, catalog: 1, uid: "sync-b", revision: 1, stars: {} }, "sync-a"));
});

test("sync capability requires verified token and server Google linkage, never client metadata", async () => {
  const p = await requireProgressPrincipal("Bearer synthetic", auth, users);
  assertProgressPrincipal(p);
  assert.throws(() => assertProgressPrincipal({ uid: p.uid }));
  for (const user of [
    { uid: "sync-a", disabled: false, providerData: [] },
    { uid: "sync-b", disabled: false, providerData: [{ providerId: "google.com" }] },
    { uid: "sync-a", disabled: true, providerData: [{ providerId: "google.com" }] },
  ]) await assert.rejects(requireProgressPrincipal("Bearer synthetic", auth, { getUser: async () => user }));
  await assert.rejects(requireProgressPrincipal("Bearer synthetic", { verifyIdToken: async () => { throw Error("private-token"); } }, users), /unauthenticated/);
});

test("sync payload is snapshotted before authentication await and only UID-scoped data reaches repository", async () => {
  const input = { schema: 1, catalog: 1, stars: { c01: 1 } };
  const calls: unknown[] = [];
  const service = new ProgressSyncService({ exchange: async (p, operation, stars) => {
    assertProgressPrincipal(p); calls.push([p.uid, operation, stars]);
    return { schema: 1, catalog: 1, uid: p.uid, revision: 1, stars };
  } }, { verifyIdToken: async () => { input.stars.c01 = 3; return claims("anonymous", "sync-a"); } }, users);
  assert.deepEqual((await service.exchange("Bearer synthetic", "merge", input)).stars, { c01: 1 });
  assert.deepEqual(calls, [["sync-a", "merge", { c01: 1 }]]);
});

test("invalid financial upload rejects before authentication or persistence", async () => {
  let called = false;
  const service = new ProgressSyncService({ exchange: async () => { called = true; throw Error("unexpected"); } },
    { verifyIdToken: async () => { called = true; return claims(); } }, users);
  await assert.rejects(service.exchange("Bearer synthetic", "merge", { schema: 1, catalog: 1, stars: {}, currency: 500 }));
  assert.equal(called, false);
});
