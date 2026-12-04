import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { FieldPath } from "firebase-admin/firestore";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import { assertGooglePrincipal } from "./auth.js";
import type { WalletPrincipal } from "./auth.js";
import { assertDeployment, isOpaqueId } from "./verification_contracts.js";
import type { WalletDeployment } from "./verification_contracts.js";
import { currentWallet, debitEvidence } from "./spending_audit.js";
import { originalResult } from "./credit.js";
import { validateOutbox } from "./consumption_outbox.js";
import { compareFundingLots, fundingFromCredit, fundingTotals, validateFundingLot } from "./funding_lots.js";
import type { FundingLot, VerifiedPurchase } from "./models.js";
import { add, exact, itemKey, same, timestamp, validateEntitlement, validateEntitlementState, validateReceipt } from "./spending_contracts.js";
import type { SpendReceipt, UnlockEntitlement } from "./spending_contracts.js";
import { catalogDigest, validateUnlockCatalog } from "./unlock_catalog.js";
import { canonicalShadow, captureShadowDocument, SHADOW_KINDS, shadowCheck as check, ShadowAuditError, shadowDigest, shadowLimits } from "./financial_audit_contracts.js";
import type { ShadowCheckpoint, ShadowCosts, ShadowDocument, ShadowKind, ShadowLimits, ShadowReader, ShadowReport, ShadowScope } from "./financial_audit_contracts.js";

type Rows = Record<ShadowKind, Map<string, ShadowDocument>>;
const root = (uid: string) => `wallets/${uid}`;
const pathFor = (uid: string, kind: ShadowKind) => kind === "purchases" ? kind : `${root(uid)}/${kind}`;
interface Session {
  reader: ShadowReader; scope: ShadowScope; limits: ShadowLimits; costs: ShadowCosts; started: number;
  anchor: ShadowDocument; state: ShadowDocument; rows: Rows; points: Map<string, ShadowDocument>;
}
/** Standalone, non-authoritative observer. No endpoint, background hook, writes or financial service call. */
export async function auditFinancialHistory(db: Firestore, principal: WalletPrincipal, deployment: WalletDeployment,
  options: Partial<ShadowLimits> = {}): Promise<ShadowReport> {
  assertGooglePrincipal(principal); assertDeployment(db, deployment);
  const scope = Object.freeze({ uid: principal.uid, environment: deployment.environment }); const limits = shadowLimits(options);
  try { return await db.runTransaction((tx) => auditFinancialSnapshot(firestoreReader(db, tx, scope.uid), scope, limits), { readOnly: true }); }
  catch (error) { if (error instanceof ShadowAuditError) throw error; throw new ShadowAuditError("shadow-unavailable"); }
}
/** Injected readers are for offline/test snapshots; their completeness/authenticity is not a trust assertion. */
export async function auditFinancialSnapshot(reader: ShadowReader, input: ShadowScope,
  options: Partial<ShadowLimits> = {}): Promise<ShadowReport> {
  const limits = shadowLimits(options);
  check(input && typeof input.uid === "string" && input.uid.length > 0 && input.uid.length <= 128 &&
    input.uid.trim() === input.uid && !/[\u0000-\u001f/\u007f]/u.test(input.uid) && input.uid !== "." && input.uid !== ".." &&
    !/^__.*__$/u.test(input.uid) && ["test", "production"].includes(input.environment));
  const scope = Object.freeze({ uid: input.uid, environment: input.environment }); const started = performance.now();
  try {
    const s = await start(reader, scope, limits, started);
    for (const kind of SHADOW_KINDS) await collect(s, kind);
    await references(s); const checkpoint = evaluate(s); await finish(s); budget(s);
    return Object.freeze({ checkpoint, costs: Object.freeze({ ...s.costs, elapsedMs: performance.now() - started }), observedReadTime: s.anchor.readTime });
  } catch (error) {
    if (error instanceof ShadowAuditError) throw error;
    if (error instanceof Error && ["SpendingError", "FundingError", "CreditError"].includes(error.name)) throw new ShadowAuditError("shadow-integrity-failed");
    throw new ShadowAuditError("shadow-unavailable");
  }
}
function budget(s: Session): void {
  s.costs.peakHeapBytes = Math.max(s.costs.peakHeapBytes, process.memoryUsage().heapUsed);
  check(s.costs.documentReads <= s.limits.maxDocuments && s.costs.queryCalls <= s.limits.maxPages &&
    s.costs.canonicalBytes <= s.limits.maxBytes && performance.now() - s.started <= s.limits.maxElapsedMs, "shadow-resource-limit");
}
function snapshot(s: Session, time: unknown): void {
  check(timestamp(time) && same(time, s.anchor.readTime), "shadow-snapshot-inconsistent");
}
function account(s: Session, d: ShadowDocument, path: string): void {
  budget(s); snapshot(s, d.readTime);
  check(d.path === path && d.id === path.split("/").at(-1), "shadow-snapshot-inconsistent");
  s.costs.documentReads++; s.costs.canonicalBytes += Buffer.byteLength(canonicalShadow(d.data === undefined ? ["missing"] : ["present", d.data]));
  budget(s);
}
async function start(reader: ShadowReader, scope: ShadowScope, limits: ShadowLimits, started: number): Promise<Session> {
  const paths = [root(scope.uid), `${root(scope.uid)}/entitlementState/current`];
  check(limits.maxDocuments >= 2, "shadow-resource-limit");
  const docs = await reader.points(paths); check(docs.length === 2, "shadow-snapshot-inconsistent");
  const anchor = captureShadowDocument(docs[0]!);
  const rows = Object.fromEntries(SHADOW_KINDS.map((k) => [k, new Map()])) as Rows;
  const s: Session = { reader, scope, limits, started, anchor, state: captureShadowDocument(docs[1]!), rows, points: new Map(),
    costs: { documentReads: 0, queryCalls: 0, pointCalls: 1, canonicalBytes: 0, elapsedMs: 0, peakHeapBytes: 0 } };
  for (const [i, d] of docs.entries()) { account(s, d, paths[i]!); s.points.set(d.path, captureShadowDocument(d)); } return s;
}
async function collect(s: Session, kind: ShadowKind): Promise<void> {
  let cursor: string | null = null;
  do {
    budget(s); s.costs.queryCalls++; budget(s);
    const limit = Math.min(s.limits.pageSize, s.limits.maxDocuments - s.costs.documentReads);
    check(limit > 0, "shadow-resource-limit");
    const page = await s.reader.page(kind, cursor, limit); snapshot(s, page.readTime);
    check(page.documents.length <= limit, "shadow-snapshot-inconsistent");
    let last: string | null = cursor;
    for (const d of page.documents) {
      check(d.data !== undefined && d.id.length > 0 && !d.id.includes("/") && (last === null || d.id > last), "shadow-snapshot-inconsistent");
      account(s, d, `${pathFor(s.scope.uid, kind)}/${d.id}`); check(!s.rows[kind].has(d.id), "shadow-snapshot-inconsistent");
      s.rows[kind].set(d.id, captureShadowDocument(d)); last = d.id;
    }
    const expected: string | null = page.documents.length === limit ? last : null;
    check(page.cursor === expected && (page.cursor === null || page.cursor !== cursor), "shadow-snapshot-inconsistent"); cursor = page.cursor;
  } while (cursor !== null);
}
async function fetchPoints(s: Session, paths: readonly string[]): Promise<void> {
  for (let offset = 0; offset < paths.length; offset += s.limits.pageSize) {
    budget(s); const group = paths.slice(offset, offset + s.limits.pageSize); s.costs.pointCalls++;
    check(s.costs.documentReads + group.length <= s.limits.maxDocuments, "shadow-resource-limit");
    const docs = await s.reader.points(group); check(docs.length === group.length, "shadow-snapshot-inconsistent");
    for (const [i, d] of docs.entries()) { account(s, d, group[i]!); s.points.set(d.path, captureShadowDocument(d)); }
  }
}
async function references(s: Session): Promise<void> {
  const ids = [...s.rows.fundingLots.keys()]; const paths = new Set<string>();
  for (const id of ids) { check(isOpaqueId(id)); paths.add(`consumptionOutbox/${id}`); paths.add(`tokenTombstones/${id}`); }
  for (const d of s.rows.spendReceipts.values()) {
    validateReceipt(d.data, s.scope.uid, s.scope.environment, d.id); paths.add(`paidUnlockCatalogVersions/${d.data.evaluatedCatalogVersion}`);
  }
  await fetchPoints(s, [...paths].sort());
  for (let i = 0; i < ids.length; i += 10) {
    budget(s); s.costs.queryCalls++; budget(s);
    check(s.costs.documentReads < s.limits.maxDocuments, "shadow-resource-limit");
    const page = await s.reader.refunds(ids.slice(i, i + 10)); snapshot(s, page.readTime);
    check(page.documents.length <= 1 && page.cursor === null, "shadow-snapshot-inconsistent");
    for (const d of page.documents) account(s, d, d.path);
    check(page.documents.length === 0); budget(s);
  }
}
function data(s: Session, kind: ShadowKind, id: string): unknown { return s.rows[kind].get(id)?.data; }
function point(s: Session, path: string): unknown { check(s.points.has(path)); return s.points.get(path)!.data; }
function sources(s: Session): FundingLot[] {
  check(s.rows.fundingLots.size === s.rows.purchases.size);
  return [...s.rows.fundingLots.values()].map((d) => {
    const p = data(s, "purchases", d.id); const l = data(s, "ledger", `purchase_credit_${d.id}`);
    exact(p, ["purchaseId", "uid", "packageName", "sku", "quantity", "coins", "catalogVersion", "environment", "accountBinding", "status", "verifiedAt"]);
    exact(l, ["eventId", "uid", "cause", "delta", "balanceAfter", "walletVersion", "createdAt"]); exact(l.cause, ["kind", "purchaseId"]);
    const expected = fundingFromCredit(p, l, s.scope.uid, d.id, s.scope.environment); validateFundingLot(d.data, expected);
    const work = point(s, `consumptionOutbox/${d.id}`);
    check(p.status === "credited" && point(s, `tokenTombstones/${d.id}`) === undefined);
    check(work !== null && typeof work === "object" && (work as Record<string, unknown>).state !== "review_required");
    try { validateOutbox(work, d.id); } catch { throw new ShadowAuditError("shadow-integrity-failed"); }
    originalResult(p as unknown as VerifiedPurchase, l, work); return d.data;
  });
}
function purchased(s: Session): Map<string, SpendReceipt> {
  const result = new Map<string, SpendReceipt>();
  for (const d of s.rows.spendAllocations.values()) {
    validateReceipt(d.data, s.scope.uid, s.scope.environment, d.id); check(d.data.outcome === "purchased");
    check(same(d.data, data(s, "spendReceipts", d.id))); debitEvidence(data(s, "ledger", `unlock_debit_${d.id}`), d.data);
    result.set(d.id, d.data);
  } return result;
}
function rights(s: Session, spends: Map<string, SpendReceipt>): Map<string, UnlockEntitlement> {
  check(s.rows.entitlements.size <= 4 && spends.size === s.rows.entitlements.size);
  const result = new Map<string, UnlockEntitlement>();
  for (const d of s.rows.entitlements.values()) {
    validateEntitlement(d.data, s.scope.uid, s.scope.environment); const e = d.data; const receipt = spends.get(e.spendId);
    check(d.id === itemKey(e) && e.status === "active" && receipt && itemKey(receipt.request) === d.id &&
      e.cost === receipt.debit && e.version === receipt.entitlementVersion && same(e.funding, receipt.funding)); result.set(d.id, e);
  }
  const state = s.state.data; if (state !== undefined) validateEntitlementState(state, s.scope.uid, s.scope.environment);
  check((state?.version ?? 0) === spends.size && (spends.size === 0 || state !== undefined)); return result;
}
function fifo(pool: Map<string, FundingLot>, cost: number) {
  let remaining = cost; const result: { purchaseId: string; coins: number }[] = [];
  for (const lot of [...pool.values()].sort(compareFundingLots)) {
    if (remaining === 0) break; const coins = Math.min(lot.availableCoins, remaining);
    if (coins > 0) { result.push({ purchaseId: lot.purchaseId, coins }); remaining -= coins; }
  }
  check(remaining === 0); return result;
}
function history(s: Session, lots: FundingLot[], spends: Map<string, SpendReceipt>) {
  const byVersion = new Map<number, SpendReceipt>(); const lotMap = new Map(lots.map((l) => [l.purchaseId, l]));
  for (const receipt of spends.values()) { check(!byVersion.has(receipt.walletVersion)); byVersion.set(receipt.walletVersion, receipt); }
  const events = [...s.rows.ledger.values()].map((d) => d.data as Record<string, unknown>).sort((a, b) => Number(a.walletVersion) - Number(b.walletVersion));
  const pool = new Map<string, FundingLot>(); const versions = new Map<number, [number, number]>([[0, [0, 0]]]);
  let balance = 0; let grants = 0;
  for (const [i, event] of events.entries()) {
    check(event.walletVersion === i + 1 && Number.isSafeInteger(event.delta)); const cause = event.cause as Record<string, unknown>;
    if (cause?.kind === "purchase_credit") {
      const lot = lotMap.get(String(cause.purchaseId)); check(lot && lot.creditWalletVersion === i + 1 && !pool.has(lot.purchaseId));
      pool.set(lot.purchaseId, { ...lot, availableCoins: lot.originalCoins, allocatedCoins: 0 });
    } else {
      const receipt = byVersion.get(i + 1); check(cause?.kind === "unlock_debit" && receipt && receipt.entitlementVersion === ++grants);
      check(same(fifo(pool, receipt.debit), receipt.funding));
      for (const f of receipt.funding) {
        const lot = pool.get(f.purchaseId)!; check(lot);
        pool.set(f.purchaseId, { ...lot, availableCoins: lot.availableCoins - f.coins, allocatedCoins: add(lot.allocatedCoins, f.coins) });
      }
    }
    balance += event.delta as number; check(Number.isSafeInteger(balance) && balance >= 0 && event.balanceAfter === balance); versions.set(i + 1, [balance, grants]);
  }
  check(events.length === lots.length + spends.size && grants === spends.size && pool.size === lots.length);
  for (const lot of lots) check(same(lot, pool.get(lot.purchaseId))); return versions;
}
function receipts(s: Session, spends: Map<string, SpendReceipt>, entitlements: Map<string, UnlockEntitlement>, versions: Map<number, [number, number]>): void {
  for (const d of s.rows.spendReceipts.values()) {
    validateReceipt(d.data, s.scope.uid, s.scope.environment, d.id); const receipt = d.data;
    const v = versions.get(receipt.walletVersion); check(v && receipt.balanceAfter === v[0] && receipt.entitlementVersion === v[1]);
    const config = point(s, `paidUnlockCatalogVersions/${receipt.evaluatedCatalogVersion}`); validateUnlockCatalog(config);
    check(config.version === receipt.evaluatedCatalogVersion && catalogDigest(config) === receipt.catalogDigest);
    const entry = config.entries.find((e) => itemKey(e) === itemKey(receipt.request));
    if (receipt.outcome === "catalog-changed") check(config.version !== receipt.request.catalogVersion || !entry?.enabled);
    else check(config.version === receipt.request.catalogVersion && entry?.enabled && receipt.price === entry.paidCoins);
    if (receipt.outcome === "purchased") check(spends.has(d.id));
    else {
      check(!spends.has(d.id) && !s.rows.ledger.has(`unlock_debit_${d.id}`));
      const e = entitlements.get(itemKey(receipt.request));
      if (receipt.outcome === "already-owned") check(e && e.version <= receipt.entitlementVersion);
      if (receipt.outcome === "insufficient-balance") check(!e || e.version > receipt.entitlementVersion);
    }
  }
}
function evidenceDigest(s: Session): string {
  const hash = createHash("sha256"); hash.update("nospace:shadow-evidence:v1\n");
  const docs = [...s.points.values(), ...SHADOW_KINDS.flatMap((k) => [...s.rows[k].values()])].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  for (const d of docs) hash.update(canonicalShadow([d.path, d.data === undefined ? ["missing"] : ["present", d.data]]) + "\n");
  hash.update(canonicalShadow(["refund-markers", "absent-for-all-source-purchaseIds"])); return hash.digest("hex");
}
function evaluate(s: Session): ShadowCheckpoint {
  budget(s); const wallet = currentWallet(s.anchor.data, s.scope.uid); check(wallet.status === "active" && wallet.paidBalance >= 0);
  const lots = sources(s); const totals = fundingTotals(lots, wallet.paidBalance); const spends = purchased(s);
  const entitlements = rights(s, spends); const versions = history(s, lots, spends);
  check(wallet.version === s.rows.ledger.size && versions.get(wallet.version)?.[0] === wallet.paidBalance);
  receipts(s, spends, entitlements, versions);
  const trace = [...spends.values()].flatMap((r) => r.funding.map((f) => [f.purchaseId, r.spendId, f.coins]));
  trace.sort((a, b) => String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : String(a[1]) < String(b[1]) ? -1 : 1);
  const content = { format: "nospace:shadow-audit:v1" as const, authority: "none" as const, trustedRoot: false as const,
    uid: s.scope.uid, environment: s.scope.environment, walletVersion: wallet.version, entitlementVersion: spends.size, paidBalance: wallet.paidBalance,
    ...totals, counts: Object.freeze(Object.fromEntries(SHADOW_KINDS.map((k) => [k, s.rows[k].size])) as Record<ShadowKind, number>),
    evidenceDigest: evidenceDigest(s), refundTraceDigest: shadowDigest(trace) };
  budget(s); return Object.freeze({ ...content, checkpointDigest: shadowDigest(content) });
}
async function finish(s: Session): Promise<void> {
  budget(s); s.costs.pointCalls++;
  check(s.costs.documentReads + 2 <= s.limits.maxDocuments, "shadow-resource-limit");
  const docs = await s.reader.points([s.anchor.path, s.state.path]); check(docs.length === 2, "shadow-snapshot-inconsistent");
  for (const [i, d] of docs.entries()) {
    const original = i === 0 ? s.anchor : s.state; account(s, d, original.path);
    check(canonicalShadow(d.data === undefined ? null : d.data) === canonicalShadow(original.data === undefined ? null : original.data), "shadow-snapshot-inconsistent");
  }
}
function firestoreReader(db: Firestore, tx: Transaction, uid: string): ShadowReader {
  const convert = (d: FirebaseFirestore.DocumentSnapshot): ShadowDocument => ({ path: d.ref.path, id: d.id, data: d.data(), readTime: d.readTime });
  return {
    async points(paths) { return (await tx.getAll(...paths.map((p) => db.doc(p)))).map(convert); },
    async page(kind, after, limit) {
      let q: FirebaseFirestore.Query = db.collection(pathFor(uid, kind));
      if (kind === "purchases") q = q.where("uid", "==", uid);
      q = q.orderBy(FieldPath.documentId()).limit(limit); if (after !== null) q = q.startAfter(after);
      const page = await tx.get(q); return { documents: page.docs.map(convert), readTime: page.readTime,
        cursor: page.size === limit ? page.docs.at(-1)!.id : null };
    },
    async refunds(ids) {
      const page = await tx.get(db.collection("refunds").where("purchaseId", "in", [...ids]).limit(1));
      return { documents: page.docs.map(convert), readTime: page.readTime, cursor: null };
    },
  };
}
