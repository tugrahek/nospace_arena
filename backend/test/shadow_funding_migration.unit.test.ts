import { FinancialFence } from "../src/financial_fence.js";
import { issueWriterEnrollment, installWriterEnrollment } from "../src/financial_writer_fence.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { performance } from "node:perf_hooks";
import { Timestamp } from "firebase-admin/firestore";
import { ShadowFundingMigration, assertMigrationFence, checkMigrationBudget, settleInputReservation } from "../src/shadow_funding_migration.js";
import { captureFundingSnapshot, checkCaptureWindow, checkSnapshotAge, startCaptureClock } from "../src/shadow_funding_snapshot.js";
import { FundingIndexError, INDEX_BUDGET, encodedBytes } from "../src/funding_index_contracts.js";
import type { MigrationControl, MigrationJob } from "../src/funding_index_contracts.js";
import { createWalletDatabase } from "../src/verification_contracts.js";
import { deployment, principal } from "./verification-fixtures.js";

const id = "a".repeat(64); const owner = "b".repeat(64); const now = 1800000000000;
const lease = { id, owner, epoch: 1 };
const j: MigrationJob = { format: 1, scope: id, id, sequence: 1, epoch: 1, owner, started: now, phase: "CAPTURING",
  reads: 0, writes: 0, bytes: 0, documents: 2, readTime: null, head: null, plan: [], sources: null, active: null,
  authority: "none", trustedRoot: false, freshness: "unclaimed", reservation: null, capture: null };
const c: MigrationControl = { format: 1, scope: id, epoch: 1, sequence: 1, jobId: id, owner, until: now + 1, published: null };
const code = (value: string) => (e: unknown) => e instanceof FundingIndexError && e.code === value;
for (const key of ["reads", "writes", "bytes", "documents"] as const) test(`shadow durable cumulative ${key} exact boundary and boundary+1`, () => {
  const bound = INDEX_BUDGET[key]; checkMigrationBudget({ ...j, [key]: bound }, now);
  assert.throws(() => checkMigrationBudget({ ...j, [key]: bound + 1 }, now), code("shadow-index-budget"));
});

type Ref = { path: string; id: string };
/** Detached snapshots are essential: failed transactions must not mutate durable test state. */
function detached<T>(value: T): T {
  if (value instanceof Timestamp) return new Timestamp(value.seconds, value.nanoseconds) as T;
  if (Array.isArray(value)) return value.map(detached) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, detached(v)])) as T;
  return value;
}
/** Real registered SDK identity, entirely in-memory IO. An empty wallet is a reachable audited history. */
async function memory(t: TestContext) {
  for (const [key, value] of Object.entries({ GCLOUD_PROJECT: deployment.projectId, FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" })) {
    const previous = process.env[key]; process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const db = createWalletDatabase(deployment); t.after(() => db.terminate());
  const user = await principal(); const start = Date.now(); const time = Timestamp.fromMillis(start);
  const store = new Map<string, unknown>();
  const h = { wall: start, financialCalls: 0, shadowCalls: 0, delivered: 0, step: 0, finalDelay: 0, sealAt: 0,
    failure: "" as "" | "delivery" | "before settlement" | "after settlement", pending: false, staged: 0, chunkDelay: 0,
    pause: null as null | { entered: () => void; wait: Promise<void> },
    sealDelay: 0, loseSealResponse: false, failQuarantine: false, confirmationFailure: "" as "" | "before" | "after" };
  t.mock.method(Date, "now", () => h.wall);
  const snap = (ref: Ref) => ({ ref, id: ref.id, exists: store.has(ref.path), data: () => detached(store.get(ref.path)), readTime: time, updateTime: time });
  const deliver = async (refs: Ref[]) => {
    h.shadowCalls++; const docs = refs.map(snap); h.delivered += docs.reduce((n, d) => n + encodedBytes(d.data()), 0); h.pending = true;
    if (h.failure === "delivery") { h.failure = ""; throw new Error("synthetic SDK delivery failure"); }
    if (h.pause) { const pause = h.pause; h.pause = null; pause.entered(); await pause.wait; } return docs;
  };
  Object.assign(db, { getAll: async (...refs: Ref[]) => deliver(refs) });
  Object.assign(db, { collection: (path: string) => {
    let cap = 32; let after = "";
    const q = { path, where: () => q, orderBy: () => q, limit: (n: number) => { cap = n; return q; },
      startAfter: (v: string) => { after = v; return q; }, get: async () => {
        const refs = [...store.keys()].filter((p) => p.startsWith(path + "/") && !p.slice(path.length + 1).includes("/") && p.slice(path.length + 1) > after)
          .sort().slice(0, cap).map((p) => ({ path: p, id: p.split("/").at(-1)! }));
        const docs = path.startsWith("shadowFunding/") ? await deliver(refs) : []; return { docs, size: docs.length, readTime: time };
      } }; return q;
  } });
  installTransactions(db, store, snap, h);
  enrollMemory(db, user, store);
  const m = new ShadowFundingMigration(db, user, deployment, () => h.wall); const handle = await m.begin(id);
  const jobPath = `${m.namespace}/generations/${id}`;
  return { db, user, m, handle, h, store, start, job: () => detached(store.get(jobPath)) as MigrationJob,
    setJob: (j: MigrationJob) => store.set(jobPath, detached(j)) };
}
type Harness = Awaited<ReturnType<typeof memory>>;
function enrollMemory(db: ReturnType<typeof createWalletDatabase>, user: Awaited<ReturnType<typeof principal>>, store: Map<string, unknown>): void {
  const fence = new FinancialFence(db, user, deployment);
  const enrollment = { policy: "1".repeat(64), scope: "2".repeat(64) };
  for (const kind of ["policy", "scope"] as const) {
    const control = { format: 1, kind, identity: fence[kind], registrationId: enrollment[kind],
      policyRegistrationId: enrollment.policy, mode: "v1", epoch: 1, eligibilityVersion: 1 };
    const sentinel = { format: 1, kind, identity: fence[kind], registrationId: enrollment[kind], policyRegistrationId: enrollment.policy };
    store.set(fence.paths[kind === "policy" ? "policyControl" : "scopeControl"], control);
    store.set(fence.paths[kind === "policy" ? "policyRegistration" : "scopeRegistration"], control);
    store.set(fence.paths[kind === "policy" ? "policyEnrollment" : "scopeEnrollment"], sentinel);
  }
  installWriterEnrollment(db, issueWriterEnrollment(db, user, deployment, enrollment));
}

/** Fault injection happens at explicit IO boundaries, including commit-success/response-loss ambiguity. */
function installTransactions(db: object, store: Map<string, unknown>, snap: (r: Ref) => unknown,
  h: { wall: number; financialCalls: number; step: number; finalDelay: number; sealAt: number; pending: boolean;
    failure: string; staged: number; chunkDelay: number; sealDelay: number; loseSealResponse: boolean;
    failQuarantine: boolean; confirmationFailure: string }): void {
  Object.assign(db, { runTransaction: async (action: (tx: never) => Promise<unknown>, options?: { readOnly?: boolean }) => {
    if (options?.readOnly) {
      let counted = false;
      const financial = () => { if (!counted) { counted = true; h.financialCalls++; h.wall += h.step; } };
      return action({ getAll: async (...refs: Ref[]) => {
        if (refs.some((r) => r.path.startsWith("wallets/"))) financial(); return refs.map(snap);
      }, get: async () => { financial(); return { docs: [], size: 0, readTime: Timestamp.fromMillis(h.wall - h.financialCalls * h.step) }; } } as never);
    }
    const writes: [string, unknown][] = [];
    const result = await action({ getAll: async (...refs: Ref[]) => {
      const j = store.get(refs[1]!.path) as MigrationJob | undefined;
      if (h.sealAt && refs.length === 2 && j?.phase === "CAPTURING" && j.head && store.has(`${refs[1]!.path}/nodes/sources_0_0000`)) h.wall = h.sealAt;
      return refs.map(snap);
    }, set: (r: Ref, v: unknown) => writes.push([r.path, v]), create: (r: Ref, v: unknown) => writes.push([r.path, v]) } as never);
    const j = writes.map(([, v]) => v as MigrationJob).find((v) => v.format === 2 && "phase" in v);
    const settlement = h.pending && j && !j.reservation;
    if (settlement && h.failure === "before settlement") { h.failure = ""; h.pending = false; throw new Error("synthetic accounting failure"); }
    persistFaults(store, writes, h);
    if (settlement) { h.pending = false; if (h.failure === "after settlement") { h.failure = ""; throw new Error("synthetic lost commit response"); } }
    if (h.financialCalls === 8 && h.finalDelay && j?.phase === "CAPTURING" && !j.reservation) { h.wall += h.finalDelay; h.finalDelay = 0; }
    if (writes.some(([p]) => p.endsWith("/nodes/sources_0_0000"))) { h.staged++; h.wall += h.chunkDelay; h.chunkDelay = 0; }
    return result;
  } });
}
/** Commit may apply after its callback's checks; quarantine is deliberately unavailable. */
function persistFaults(store: Map<string, unknown>, writes: [string, unknown][],
  h: { wall: number; sealDelay: number; loseSealResponse: boolean; failQuarantine: boolean; confirmationFailure: string }): void {
  const pair = writes.find(([, v]) => v && typeof v === "object" && "phase" in v);
  if (!pair) return;
  const [path, value] = pair; const j = value as MigrationJob;
  const before = store.get(path) as MigrationJob | undefined;
  const sealing = j.phase === "SEALED" && before?.phase === "CAPTURING";
  const capture = (j as MigrationJob & { capture?: { confirmation?: unknown } }).capture;
  const old = (before as MigrationJob & { capture?: { confirmation?: unknown } } | undefined)?.capture;
  const confirming = capture?.confirmation && !old?.confirmation;
  if (j.phase === "QUARANTINED" && h.failQuarantine) throw new Error("synthetic quarantine RPC failure");
  if (confirming && h.confirmationFailure === "before") throw new Error("synthetic confirmation RPC failure");
  if (sealing) { h.wall += h.sealDelay; h.sealDelay = 0; }
  for (const [p, v] of writes) store.set(p, detached(v));
  if (sealing && h.loseSealResponse) throw new Error("synthetic seal response loss/crash");
  if (confirming && h.confirmationFailure === "after") throw new Error("synthetic confirmation response loss");
}
async function sealed(t: TestContext): Promise<Harness> { const h = await memory(t); await h.m.capture(h.handle); return h; }

test("P2 shadow input insufficient byte reservation rejects before source IO", async (t) => {
  const a = await sealed(t); a.setJob({ ...a.job(), bytes: INDEX_BUDGET.bytes - 131072 - 10000 });
  await assert.rejects(a.m.build(a.handle)); assert.equal(a.h.shadowCalls, 0); assert.equal(a.job().phase, "QUARANTINED");
});
for (const failure of ["delivery", "before settlement", "after settlement"] as const) {
  test(`P2 shadow ${failure} cannot refund uncertain consumption on retry or reclaim`, async (t) => {
    const a = await sealed(t); const before = a.job().bytes; a.h.failure = failure;
    await assert.rejects(a.m.build(a.handle), code("shadow-index-unavailable")); const stopped = a.job();
    assert.ok(stopped.bytes >= before + (failure === "after settlement" ? a.h.delivered : INDEX_BUDGET.documentBytes));
    assert.equal(stopped.reservation === null, failure === "after settlement");
    if (stopped.reservation) { const calls = a.h.shadowCalls; await assert.rejects(a.m.build(a.handle), code("shadow-index-fenced")); assert.equal(a.h.shadowCalls, calls); }
    const next = await a.m.begin(id); assert.ok(a.job().bytes >= stopped.bytes); assert.equal(a.job().reservation, null);
    await assert.rejects(a.m.build(a.handle), code("shadow-index-fenced"));
    assert.equal((await a.m.build(next)).phase, "VERIFIED"); assert.equal(a.job().reservation, null);
  });
}
test("P2 stored enumeration also refuses insufficient bytes before query dispatch", async (t) => {
  const a = await sealed(t); await a.m.build(a.handle); const calls = a.h.shadowCalls;
  // One source read fits; the following 32-document enumeration reservation cannot fit.
  a.setJob({ ...a.job(), bytes: INDEX_BUDGET.bytes - 131072 - 150000 });
  await assert.rejects(a.m.publish(a.handle), code("shadow-index-budget"));
  assert.equal(a.h.shadowCalls - calls, 1); assert.equal(a.job().phase, "QUARANTINED");
});
test("P2 repeated accounting failures remain prepaid across 65 explicit epoch reclaims", async (t) => {
  const a = await sealed(t); let handle = a.handle; const before = a.job().bytes;
  for (let n = 0; n < 65; n++) {
    a.h.failure = "before settlement"; await assert.rejects(a.m.build(handle), code("shadow-index-unavailable"));
    assert.ok(a.job().reservation); handle = await a.m.begin(id);
  }
  assert.ok(a.job().bytes >= before + 65 * INDEX_BUDGET.documentBytes); assert.ok(a.job().bytes >= a.h.delivered);
});
for (const reclaim of [false, true]) test(`P2 concurrent shadow input cannot double-settle; reclaim=${reclaim}`, async (t) => {
  const a = await sealed(t); let entered!: () => void; let release!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  a.h.pause = { entered, wait: new Promise<void>((resolve) => { release = resolve; }) };
  const first = a.m.build(a.handle); await ready; const charged = a.job().bytes; const calls = a.h.shadowCalls;
  await assert.rejects(a.m.build(a.handle), code("shadow-index-fenced")); assert.equal(a.h.shadowCalls, calls);
  if (reclaim) {
    a.h.wall += INDEX_BUDGET.leaseMs;
    const next = new ShadowFundingMigration(a.db, a.user, deployment, () => a.h.wall); const handle = await next.begin(id);
    assert.ok(a.job().bytes >= charged); release(); await assert.rejects(first, code("shadow-index-fenced"));
    assert.equal((await next.build(handle)).phase, "VERIFIED");
  } else { release(); assert.equal((await first).phase, "VERIFIED"); }
  assert.equal(a.job().reservation, null);
});
test("P2 monotonic capture deadline cannot be extended by a wall clock adjustment", (t) => {
  const started = startCaptureClock(); t.mock.method(Date, "now", () => started.wall);
  t.mock.method(performance, "now", () => started.monotonic + 45001);
  assert.throws(() => checkCaptureWindow(started, null), code("shadow-index-expired"));
});
test("P2 final accounting latency cannot seal the reported 46-second capture", async (t) => {
  const a = await memory(t); a.h.step = 5000; a.h.finalDelay = 6000;
  await assert.rejects(a.m.capture(a.handle), code("shadow-index-expired"));
  assert.equal(a.h.wall - a.start, 46000); assert.equal(a.job().phase, "QUARANTINED");
  await assert.rejects(a.m.begin(id), code("shadow-index-stale")); await assert.rejects(a.m.publish(a.handle));
});
for (const elapsed of [44999, 45000, 45001]) test(`P2 fenced seal exact capture deadline ${elapsed}ms`, async (t) => {
  const a = await memory(t); a.h.step = 5000; a.h.sealAt = a.start + elapsed;
  if (elapsed <= 45000) assert.equal((await a.m.capture(a.handle)).phase, "SEALED");
  else { await assert.rejects(a.m.capture(a.handle), code("shadow-index-expired")); assert.equal(a.job().phase, "QUARANTINED"); }
});
test("P2 late source chunk acknowledgement cannot finish an expired capture", async (t) => {
  const a = await memory(t); a.h.step = 5000; a.h.chunkDelay = 6000;
  await assert.rejects(a.m.capture(a.handle), code("shadow-index-expired")); assert.equal(a.job().phase, "QUARANTINED");
});
async function unconfirmed(t: TestContext, late: boolean): Promise<Harness> {
  const a = await memory(t); a.h.step = 5000; a.h.failQuarantine = true;
  if (late) a.h.sealDelay = 6000; else a.h.loseSealResponse = true;
  await assert.rejects(a.m.capture(a.handle), code(late ? "shadow-index-expired" : "shadow-index-unavailable"));
  assert.equal(a.job().phase, "SEALED"); return a;
}
for (const late of [true, false]) {
  test(`deadline P2 build rejects unconfirmed seal despite failed quarantine; late=${late}`, async (t) => {
    const a = await unconfirmed(t, late); await assert.rejects(a.m.build(a.handle), (e: unknown) => e instanceof FundingIndexError);
    assert.equal(a.job().phase, "SEALED");
  });
  test(`deadline P2 publish independently rejects unconfirmed verified metadata; late=${late}`, async (t) => {
    const a = await unconfirmed(t, late); const path = `${a.m.namespace}/generations/${id}/nodes/`;
    // Adversarial shadow metadata, not a fabricated financial entitlement/history.
    const source = a.store.get(path + "sources_0_0000") as object;
    a.store.set(path + "active_0_0000", { ...source, kind: "active" });
    a.setJob({ ...a.job(), phase: "VERIFIED", documents: 4 });
    await assert.rejects(a.m.publish(a.handle), (e: unknown) => e instanceof FundingIndexError);
    assert.equal((a.store.get(a.m.namespace) as MigrationControl).published, null);
  });
  test(`deadline P2 capture replay cannot confirm a crashed seal; late=${late}`, async (t) => {
    const a = await unconfirmed(t, late); await assert.rejects(a.m.capture(a.handle), (e: unknown) => e instanceof FundingIndexError);
  });
  test(`deadline P2 restart and epoch takeover cannot promote an unconfirmed seal; late=${late}`, async (t) => {
    const a = await unconfirmed(t, late); const stopped = a.job(); a.h.wall += INDEX_BUDGET.leaseMs;
    const next = new ShadowFundingMigration(a.db, a.user, deployment, () => a.h.wall);
    await assert.rejects(next.begin(id), (e: unknown) => e instanceof FundingIndexError);
    assert.equal(a.job().phase, "SEALED"); assert.equal(a.job().epoch, stopped.epoch);
  });
}
test("deadline P2 failed confirmation RPC leaves build and publication ineligible without cleanup", async (t) => {
  const a = await memory(t); a.h.confirmationFailure = "before"; a.h.failQuarantine = true;
  await assert.rejects(a.m.capture(a.handle), code("shadow-index-unavailable"));
  assert.equal(a.job().capture!.confirmation, null); assert.equal(a.job().phase, "SEALED");
  await assert.rejects(a.m.build(a.handle), code("shadow-index-stale"));
  await assert.rejects(a.m.publish(a.handle), code("shadow-index-stale"));
  a.h.wall += INDEX_BUDGET.leaseMs;
  const next = new ShadowFundingMigration(a.db, a.user, deployment, () => a.h.wall);
  await assert.rejects(next.begin(id), code("shadow-index-stale"));
});
test("deadline P2 persisted timely confirmation recovers after response loss and epoch takeover", async (t) => {
  const a = await memory(t); a.h.confirmationFailure = "after";
  await assert.rejects(a.m.capture(a.handle), code("shadow-index-unavailable"));
  assert.ok(a.job().capture!.confirmation); const proof = detached(a.job().capture); const calls = a.h.financialCalls;
  a.h.wall += INDEX_BUDGET.captureMs + 1;
  const next = new ShadowFundingMigration(a.db, a.user, deployment, () => a.h.wall); const handle = await next.begin(id);
  await next.build(handle); await next.publish(handle);
  assert.deepEqual(a.job().capture, proof); assert.equal(a.h.financialCalls, calls);
});
for (const fault of ["root", "token", "owner", "epoch", "observedAt", "elapsedMs", "digest", "generation"] as const) {
  test(`deadline P2 corrupt capture confirmation rejects build and publish: ${fault}`, async (t) => {
    const a = await sealed(t); const j = a.job(); const proof = j.capture!.confirmation!;
    if (fault === "root" || fault === "digest") proof[fault] = "0".repeat(64);
    else if (fault === "token" || fault === "owner") j.capture![fault] = "0".repeat(64);
    else if (fault === "epoch") { j.epoch++; j.capture!.epoch++; }
    else if (fault === "generation") j.scope = "0".repeat(64);
    else proof[fault] = fault === "observedAt" ? a.start + 45001 : 45001;
    a.setJob(j);
    await assert.rejects(a.m.build(a.handle), (e: unknown) => e instanceof FundingIndexError);
    await assert.rejects(a.m.publish(a.handle), (e: unknown) => e instanceof FundingIndexError);
  });
}
for (const at of ["reservation", "SDK", "pin"] as const) test(`P2 capture checks deadline after awaited ${at}`, async (t) => {
  const a = await memory(t); let pins = 0;
  if (at === "SDK") a.h.step = 46000;
  await assert.rejects(captureFundingSnapshot(a.db, a.user, deployment, null, {
    reserve: async () => { if (at === "reservation") a.h.wall += 46000; },
    pin: async () => { pins++; if (at === "pin") a.h.wall += 46000; },
  }), code("shadow-index-expired"));
  if (at === "reservation") assert.equal(a.h.financialCalls, 0);
  if (at === "SDK") assert.equal(pins, 0);
});
test("shadow durable job elapsed budget counts suspension/resume and rejects clock rollback", () => {
  checkMigrationBudget(j, now + INDEX_BUDGET.jobMs);
  assert.throws(() => checkMigrationBudget(j, now + INDEX_BUDGET.jobMs + 1), code("shadow-index-expired"));
  assert.throws(() => checkMigrationBudget(j, now - 1), code("shadow-index-expired"));
});
for (const [name, control, job, handle, time] of [
  ["control epoch", { ...c, epoch: 2 }, j, lease, now],
  ["job epoch", c, { ...j, epoch: 2 }, lease, now],
  ["control owner", { ...c, owner: id }, j, lease, now],
  ["job owner", c, { ...j, owner: id }, lease, now],
  ["job identity", { ...c, jobId: owner }, j, lease, now],
  ["expired lease", c, j, lease, now + 1],
] as const) test(`shadow writer fence rejects ${name}`, () => {
  assert.throws(() => assertMigrationFence(control, job, handle, time), code("shadow-index-fenced"));
});
test("shadow writer fence accepts only matching live capabilities", () => { assertMigrationFence(c, j, lease, now); });
test("shadow snapshot exact age boundary, expiry and impossible future are fail-closed", () => {
  const t = Timestamp.fromMillis(now); checkSnapshotAge(t, now + INDEX_BUDGET.captureMs);
  assert.throws(() => checkSnapshotAge(t, now + INDEX_BUDGET.captureMs + 1), code("shadow-index-expired"));
  assert.throws(() => checkSnapshotAge(t, now - 5001), code("shadow-index-expired"));
});
test("shadow prepaid input reservation settles unused capacity once and never refunds observed work", () => {
  const job = { ...j, bytes: 2000, reservation: { token: id, bytes: 1000 } };
  settleInputReservation(job, { token: id, refund: 900 }); assert.equal(job.bytes, 1100); assert.equal(job.reservation, null);
  assert.throws(() => settleInputReservation(job, { token: id, refund: 900 }), code("shadow-index-fenced"));
  for (const value of [-1, 1001, Infinity]) {
    const fresh = { ...j, bytes: 2000, reservation: { token: id, bytes: 1000 } };
    assert.throws(() => settleInputReservation(fresh, { token: id, refund: value }), code("shadow-index-fenced"));
    assert.equal(fresh.bytes, 2000);
  }
});
