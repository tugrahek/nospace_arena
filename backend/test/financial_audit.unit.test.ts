import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { createHash } from "node:crypto";
import { serialize } from "node:v8";
import { auditFinancialSnapshot } from "../src/financial_audit.js";
import { canonicalShadow, ShadowAuditError, shadowDigest, shadowLimits, verifyShadowCheckpoint } from "../src/financial_audit_contracts.js";
import type { ShadowDocument, ShadowReader, ShadowReport } from "../src/financial_audit_contracts.js";
import { fixtureCatalog } from "./paid_unlock_fixtures.js";
import { catalogDigest } from "../src/unlock_catalog.js";

type Value = Record<string, unknown>;
const uid = "owner-a"; const scope = { uid, environment: "test" as const }; const base = `wallets/${uid}`;
const readTime = new Timestamp(1_800_000_000, 1000); const id = (n: number) => n.toString(16).padStart(64, "0");
const code = (c: string) => (e: unknown) => e instanceof ShadowAuditError && e.code === c;
/** Synthetic original sources, not production purchases. No service validator or allocator builds this model. */
function model(count = 2, observation = readTime) {
  const docs = new Map<string, Value>(); const now = new Timestamp(1_700_000_000, 1000);
  for (let n = 1; n <= count; n++) {
    const purchaseId = id(n); const time = new Timestamp(now.seconds + n, 1000);
    docs.set(`purchases/${purchaseId}`, { purchaseId, uid, packageName: "com.tugrahek.nospace", sku: "coins_500", quantity: 1, coins: 500,
      catalogVersion: 1, environment: "test", accountBinding: "synthetic-binding", status: "credited", verifiedAt: time });
    docs.set(`${base}/ledger/purchase_credit_${purchaseId}`, { eventId: `purchase_credit_${purchaseId}`, uid,
      cause: { kind: "purchase_credit", purchaseId }, delta: 500, balanceAfter: n * 500, walletVersion: n, createdAt: time });
    docs.set(`${base}/fundingLots/${purchaseId}`, { schemaVersion: 1, uid, purchaseId, packageName: "com.tugrahek.nospace", environment: "test",
      sku: "coins_500", catalogVersion: 1, originalCoins: 500, creditedAt: time, creditWalletVersion: n, availableCoins: 500, allocatedCoins: 0 });
    docs.set(`consumptionOutbox/${purchaseId}`, { purchaseId, uid, state: "pending", attempts: 0, nextAttemptAt: time,
      acknowledgementDeadlineAt: new Timestamp(time.seconds + 3600, 1000) });
  }
  docs.set(base, { schemaVersion: 1, uid, paidBalance: count * 500, version: count, status: "active", updatedAt: now });
  const document = (path: string): ShadowDocument => ({ path, id: path.split("/").at(-1)!, data: docs.get(path), readTime: observation });
  const reader: ShadowReader = {
    async points(paths) { return paths.map(document); },
    async page(kind, after, limit) {
      const prefix = kind === "purchases" ? "purchases/" : `${base}/${kind}/`;
      const paths = [...docs.keys()].filter((p) => p.startsWith(prefix) && (after === null || p.slice(prefix.length) > after)).sort().slice(0, limit);
      return { documents: paths.map(document), readTime: observation, cursor: paths.length === limit ? paths.at(-1)!.slice(prefix.length) : null };
    },
    async refunds(ids) {
      const paths = [...docs.keys()].filter((p) => p.startsWith("refunds/") && ids.includes(String(docs.get(p)!.purchaseId))).slice(0, 1);
      return { documents: paths.map(document), readTime: observation, cursor: null };
    },
  };
  return { docs, reader };
}
/** Reference fixture writer retains at most four real eligible permanent rights. */
function grant(m: ReturnType<typeof model>, item = "drag", price = 300, requestNumber = 1) {
  const catalog = fixtureCatalog(price); const entry = catalog.entries.find((e) => e.itemId === item)!; const cost = entry.paidCoins;
  m.docs.set("paidUnlockCatalogVersions/1", catalog as unknown as Value);
  const wallet = m.docs.get(base)!; const now = new Timestamp(1_710_000_000, 1000); const requestId = id(100000 + requestNumber);
  const request = { requestId, itemKind: entry.itemKind, itemId: item, catalogVersion: 1 };
  const spendId = createHash("sha256").update(JSON.stringify(["nospace:paid-unlock:v1", uid, requestId])).digest("hex");
  const funding: { purchaseId: string; coins: number }[] = []; let needed = cost;
  for (const path of [...m.docs.keys()].filter((p) => p.startsWith(`${base}/fundingLots/`)).sort()) {
    const lot = m.docs.get(path)!; const take = Math.min(Number(lot.availableCoins), needed); if (!take) continue;
    funding.push({ purchaseId: String(lot.purchaseId), coins: take }); lot.availableCoins = Number(lot.availableCoins) - take;
    lot.allocatedCoins = Number(lot.allocatedCoins) + take; needed -= take; if (needed === 0) break;
  }
  assert.equal(needed, 0);
  const version = Number(wallet.version) + 1; const entitlementVersion = [...m.docs.keys()].filter((p) => p.startsWith(`${base}/entitlements/`)).length + 1;
  wallet.version = version; wallet.paidBalance = Number(wallet.paidBalance) - cost;
  const receipt = { schemaVersion: 1, uid, environment: "test", spendId, request, outcome: "purchased", debit: cost, price: cost,
    evaluatedCatalogVersion: 1, catalogDigest: catalogDigest(catalog), balanceAfter: wallet.paidBalance, walletVersion: version,
    entitlementVersion, funding, purchaseIds: funding.map((f) => f.purchaseId), createdAt: now };
  m.docs.set(`${base}/spendReceipts/${spendId}`, receipt); m.docs.set(`${base}/spendAllocations/${spendId}`, { ...receipt });
  m.docs.set(`${base}/ledger/unlock_debit_${spendId}`, { eventId: `unlock_debit_${spendId}`, uid,
    cause: { kind: "unlock_debit", spendId }, delta: -cost, balanceAfter: wallet.paidBalance, walletVersion: version, createdAt: now });
  m.docs.set(`${base}/entitlements/${entry.itemKind}_${item}`, { schemaVersion: 1, uid, environment: "test", itemKind: entry.itemKind,
    itemId: item, spendId, cost, funding, status: "active", version: entitlementVersion, updatedAt: now });
  m.docs.set(`${base}/entitlementState/current`, { schemaVersion: 1, uid, environment: "test", version: entitlementVersion, updatedAt: now });
  return receipt;
}
/** Independent BigInt conservation oracle; does not call the audited code or shared financial helpers. */
function reference(m: ReturnType<typeof model>) {
  let credits = 0n; let debits = 0n; let allocations = 0n; const events: number[] = [];
  for (const [path, value] of m.docs) {
    if (path.startsWith(`${base}/ledger/`)) { const n = BigInt(Number(value.delta)); if (n > 0n) credits += n; else debits -= n; events.push(Number(value.walletVersion)); }
    if (path.startsWith(`${base}/spendAllocations/`)) for (const f of value.funding as { coins: number }[]) allocations += BigInt(f.coins);
  }
  assert.equal(debits, allocations); assert.deepEqual(events.sort((a, b) => a - b), Array.from({ length: events.length }, (_, n) => n + 1));
  return { originalCoins: Number(credits), allocatedCoins: Number(allocations), availableCoins: Number(credits - debits) };
}
for (const count of [0, 1, 32, 33, 128, 129, 256, 257, 2048]) {
  test(`shadow independent oracle validates ${count} valid credit lots and complete ledger`, async (t) => {
    const m = model(count); const report = await auditFinancialSnapshot(m.reader, scope);
    const expected = reference(m); for (const [k, v] of Object.entries(expected)) assert.equal(report.checkpoint[k as keyof typeof expected], v);
    assert.equal(report.checkpoint.walletVersion, count); assert.equal(report.checkpoint.counts.fundingLots, count);
    assert.equal(report.checkpoint.authority, "none"); assert.equal(report.checkpoint.trustedRoot, false);
    if (count === 2048) t.diagnostic(JSON.stringify({ scenario: "2048-credit-lots", ...report.costs }));
  });
}
test("shadow deterministic checkpoint ignores page sizing, key insertion order and observation time", async () => {
  const a = model(33); const b = model(33, new Timestamp(readTime.seconds + 1, 2000));
  for (const [path, value] of b.docs) b.docs.set(path, Object.fromEntries(Object.entries(value).reverse()));
  const left = await auditFinancialSnapshot(a.reader, scope, { pageSize: 1 });
  const right = await auditFinancialSnapshot(b.reader, scope, { pageSize: 17 });
  assert.notDeepEqual(left.observedReadTime, right.observedReadTime);
  assert.deepEqual(left.checkpoint, right.checkpoint); verifyShadowCheckpoint(left.checkpoint, right.checkpoint);
});
test("shadow source allocations match independent conservation and source-to-spend reverse digest", async () => {
  const m = model(40); const receipt = grant(m, "drag", 16000);
  const report = await auditFinancialSnapshot(m.reader, scope); const expected = reference(m);
  assert.equal(report.checkpoint.allocatedCoins, expected.allocatedCoins); assert.equal(report.checkpoint.counts.spendAllocations, 1);
  const trace = receipt.funding.map((f) => [f.purchaseId, receipt.spendId, f.coins]);
  assert.equal(report.checkpoint.refundTraceDigest, shadowDigest(trace));
  assert.equal(receipt.funding.length, 32);
});
const corruptions: [string, (m: ReturnType<typeof model>) => void][] = [
  ["missing original purchase", (m) => { m.docs.delete(`purchases/${id(1)}`); }],
  ["missing exhausted or available source", (m) => { m.docs.delete(`${base}/fundingLots/${id(1)}`); }],
  ["missing ledger", (m) => { m.docs.delete(`${base}/ledger/purchase_credit_${id(1)}`); }],
  ["missing outbox", (m) => { m.docs.delete(`consumptionOutbox/${id(1)}`); }],
  ["unexplained balance", (m) => { m.docs.get(base)!.paidBalance = 1001; }],
  ["duplicate ledger version", (m) => { m.docs.get(`${base}/ledger/purchase_credit_${id(2)}`)!.walletVersion = 1; }],
  ["orphan ledger", (m) => { m.docs.set(`${base}/ledger/orphan`, { delta: 0, walletVersion: 3 }); }],
  ["corrupt source identity", (m) => { m.docs.get(`purchases/${id(1)}`)!.uid = "other-owner"; }],
  ["review source", (m) => { m.docs.get(`consumptionOutbox/${id(1)}`)!.state = "review_required"; }],
  ["refund marker", (m) => { m.docs.set("refunds/refund", { purchaseId: id(1) }); }],
  ["tombstone", (m) => { m.docs.set(`tokenTombstones/${id(1)}`, {}); }],
  ["partial outbox lease", (m) => { m.docs.get(`consumptionOutbox/${id(1)}`)!.leaseToken = id(2); }],
  ["negative reconciliation counter", (m) => { m.docs.get(`consumptionOutbox/${id(1)}`)!.reconciliationAttempts = -1; }],
  ["negative lease generation", (m) => { m.docs.get(`consumptionOutbox/${id(1)}`)!.leaseGeneration = -1; }],
  ["safe integer overflow", (m) => { m.docs.get(base)!.paidBalance = Number.MAX_SAFE_INTEGER + 1; }],
];
for (const [name, change] of corruptions) test(`shadow fails closed on ${name} without writes`, async () => {
  const m = model(); change(m); const before = serialize([...m.docs.entries()]);
  await assert.rejects(auditFinancialSnapshot(m.reader, scope), code("shadow-integrity-failed"));
  assert.deepEqual(serialize([...m.docs.entries()]), before);
});
for (const name of ["wrong FIFO", "receipt conflict", "missing catalog", "catalog tamper", "missing entitlement", "malformed 129 allocations", "unsupported 33-pair receipt"]) {
  test(`shadow rejects ${name} rather than inventing additional grant histories`, async () => {
    const m = model(40); const receipt = grant(m); const spend = m.docs.get(`${base}/spendAllocations/${receipt.spendId}`)!;
    if (name === "wrong FIFO") { receipt.funding[0]!.purchaseId = id(2); spend.funding = receipt.funding; }
    if (name === "receipt conflict") spend.balanceAfter = 1;
    if (name === "missing catalog") m.docs.delete("paidUnlockCatalogVersions/1");
    if (name === "catalog tamper") (m.docs.get("paidUnlockCatalogVersions/1")!.entries as Value[])[0]!.paidCoins = 301;
    if (name === "missing entitlement") m.docs.delete(`${base}/entitlements/character_drag`);
    if (name === "malformed 129 allocations") for (let n = 1; n <= 129; n++) m.docs.set(`${base}/spendAllocations/${id(n)}`, { impossible: true });
    if (name === "unsupported 33-pair receipt") { receipt.funding.splice(0, 1, ...Array.from({ length: 33 }, (_, n) => ({ purchaseId: id(n + 1), coins: 1 }))); }
    await assert.rejects(auditFinancialSnapshot(m.reader, scope), code("shadow-integrity-failed"));
  });
}
for (const fault of ["duplicate", "backwards cursor", "missing cursor", "foreign path", "changed readTime", "changed closing wallet"]) {
  test(`shadow rejects inconsistent pagination: ${fault}`, async () => {
    const m = model(); const original = m.reader.page.bind(m.reader); let altered = false;
    m.reader.page = async (kind, after, limit) => {
      const page = await original(kind, after, limit);
      if (kind !== "fundingLots" || altered) return page; altered = true;
      if (fault === "duplicate") return { ...page, documents: [page.documents[0]!, page.documents[0]!] };
      if (fault === "backwards cursor") return { ...page, cursor: after ?? "bad" };
      if (fault === "missing cursor") return { ...page, cursor: null };
      if (fault === "foreign path") return { ...page, documents: [{ ...page.documents[0]!, path: "wallets/foreign/fundingLots/x" }] };
      if (fault === "changed readTime") return { ...page, readTime: new Timestamp(readTime.seconds + 1, 0) };
      return page;
    };
    if (fault === "changed closing wallet") {
      const points = m.reader.points.bind(m.reader); let calls = 0;
      m.reader.points = async (paths) => { if (++calls === 3) m.docs.get(base)!.version = 999; return points(paths); };
    }
    await assert.rejects(auditFinancialSnapshot(m.reader, scope, { pageSize: 1 }), code("shadow-snapshot-inconsistent"));
  });
}
test("shadow budgets are finite, validated, enforce boundary+1 and sanitize infrastructure errors", async () => {
  for (const options of [{ pageSize: 0 }, { maxDocuments: Infinity }, { maxPages: NaN }, { maxBytes: -1 }, { maxElapsedMs: 60001 }])
    assert.throws(() => shadowLimits(options), code("invalid-shadow-options"));
  for (const options of [{ maxDocuments: 1 }, { maxPages: 1 }, { maxBytes: 1 }])
    await assert.rejects(auditFinancialSnapshot(model().reader, scope, options), code("shadow-resource-limit"));
  const m = model(); m.reader.points = async () => { throw new Error("SYNTHETIC_SHADOW_SECRET"); };
  await assert.rejects(auditFinancialSnapshot(m.reader, scope), (e: unknown) => e instanceof ShadowAuditError &&
    e.code === "shadow-unavailable" && !JSON.stringify(e).includes("SYNTHETIC_SHADOW_SECRET"));
});
test("shadow canonical encoding preserves nanoseconds, -0 and tagged arrays without getter execution", () => {
  assert.notEqual(canonicalShadow(new Timestamp(10, 1)), canonicalShadow(new Timestamp(10, 2)));
  assert.notEqual(canonicalShadow(new Timestamp(10, 1)), canonicalShadow(["timestamp", 10, 1]));
  assert.notEqual(canonicalShadow(-0), canonicalShadow(0));
  let invoked = false; const value = Object.defineProperty({}, "x", { enumerable: true, get() { invoked = true; return 1; } });
  assert.throws(() => canonicalShadow(value), code("shadow-integrity-failed")); assert.equal(invoked, false);
  const cyclic: unknown[] = []; cyclic.push(cyclic);
  for (const invalid of [cyclic, new Date(), NaN, undefined, [, 1], Object.assign([1], { extra: 2 }), { x: Symbol() }])
    assert.throws(() => canonicalShadow(invalid), code("shadow-integrity-failed"));
});
test("shadow checkpoint comparison detects stale, conflicting, unknown and forged-authority evidence", async () => {
  const report: ShadowReport = await auditFinancialSnapshot(model().reader, scope); const checkpoint = report.checkpoint;
  verifyShadowCheckpoint(checkpoint, checkpoint);
  const old = (await auditFinancialSnapshot(model(1).reader, scope)).checkpoint;
  assert.throws(() => verifyShadowCheckpoint(old, checkpoint), code("shadow-checkpoint-stale"));
  for (const bad of [{ ...checkpoint, trustedRoot: true }, { ...checkpoint, paidBalance: 1 }, { ...checkpoint, extra: 1 }])
    assert.throws(() => verifyShadowCheckpoint(bad, checkpoint), code("shadow-checkpoint-mismatch"));
  assert.throws(() => verifyShadowCheckpoint(checkpoint, { ...checkpoint, checkpointDigest: "0".repeat(64) }), code("shadow-checkpoint-mismatch"));
});

test("shadow validates four reachable grants with independent BigInt conservation", async () => {
  const m = model(4); ["drag", "halt", "ember", "frost"].forEach((item, n) => grant(m, item, 300, n + 1));
  const report = await auditFinancialSnapshot(m.reader, scope); const expected = reference(m);
  assert.equal(report.checkpoint.entitlementVersion, 4); assert.equal(report.checkpoint.allocatedCoins, expected.allocatedCoins);
  assert.equal(report.checkpoint.paidBalance, 100);
});
test("shadow historical FIFO rejects fully balanced consistent copies that fund from a newer lot", async () => {
  const m = model(); const receipt = grant(m); receipt.funding[0]!.purchaseId = id(2); receipt.purchaseIds[0] = id(2);
  const first = m.docs.get(`${base}/fundingLots/${id(1)}`)!; const second = m.docs.get(`${base}/fundingLots/${id(2)}`)!;
  first.availableCoins = 500; first.allocatedCoins = 0; second.availableCoins = 200; second.allocatedCoins = 300;
  assert.deepEqual(reference(m), { originalCoins: 1000, allocatedCoins: 300, availableCoins: 700 });
  await assert.rejects(auditFinancialSnapshot(m.reader, scope), code("shadow-integrity-failed"));
});
test("shadow never skips corruption in an exhausted historical funding source", async () => {
  const m = model(); grant(m, "drag", 500); const lot = m.docs.get(`${base}/fundingLots/${id(1)}`)!;
  assert.equal(lot.availableCoins, 0); m.docs.get(`purchases/${id(1)}`)!.accountBinding = "";
  await assert.rejects(auditFinancialSnapshot(m.reader, scope), code("shadow-integrity-failed"));
});
test("shadow keeps an observed snapshot detached from subsequent reader object mutations", async () => {
  const m = model(); const points = m.reader.points.bind(m.reader); let calls = 0;
  m.reader.points = async (paths) => {
    if (++calls === 2) m.docs.get(base)!.paidBalance = 999;
    return points(paths);
  };
  await assert.rejects(auditFinancialSnapshot(m.reader, scope), code("shadow-snapshot-inconsistent"));
});
test("shadow enforces exact document budget and rejects accessors before IO", async () => {
  const m = model(1); const expected = await auditFinancialSnapshot(m.reader, scope);
  await auditFinancialSnapshot(m.reader, scope, { maxDocuments: expected.costs.documentReads });
  await assert.rejects(auditFinancialSnapshot(m.reader, scope, { maxDocuments: expected.costs.documentReads - 1 }), code("shadow-resource-limit"));
  let invoked = false; const opts = Object.defineProperty({}, "maxDocuments", { enumerable: true, get() { invoked = true; return 1; } });
  assert.throws(() => shadowLimits(opts), code("invalid-shadow-options")); assert.equal(invoked, false);
  const forged = { ...expected.checkpoint, trustedRoot: true } as unknown as typeof expected.checkpoint;
  const { checkpointDigest: _d, ...content } = forged; const self = { ...forged, checkpointDigest: shadowDigest(content) };
  assert.throws(() => verifyShadowCheckpoint(self, self), code("shadow-checkpoint-mismatch"));
});
