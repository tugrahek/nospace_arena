import { FieldPath } from "firebase-admin/firestore";
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Firestore, Timestamp, Transaction } from "firebase-admin/firestore";
import { assertGooglePrincipal } from "./auth.js";
import type { WalletPrincipal } from "./auth.js";
import { assertDeployment } from "./verification_contracts.js";
import type { WalletDeployment } from "./verification_contracts.js";
import { auditFinancialSnapshot } from "./financial_audit.js";
import { captureShadowDocument, ShadowAuditError } from "./financial_audit_contracts.js";
import type { ShadowDocument, ShadowReader, ShadowKind, ShadowPage } from "./financial_audit_contracts.js";
import { FundingIndexError, INDEX_BUDGET, encodedBytes, indexCheck, sourceLots } from "./funding_index_contracts.js";
import type { IndexSnapshot, InputSettlement } from "./funding_index_contracts.js";

export interface SnapshotCharges {
  reserve(reads: number, bytes: number, token?: string, previous?: InputSettlement): Promise<void>;
  pin(time: Timestamp): Promise<void>;
  check?(tx: Transaction): Promise<void>;
}
/** Fail closed on both environment and the installed SDK's resolved transport settings. */
export function assertShadowEmulator(db: Firestore, principal: WalletPrincipal, deployment: WalletDeployment): void {
  assertGooglePrincipal(principal); assertDeployment(db, deployment);
  const settings = (db as unknown as { _settings: { servicePath?: string; port?: number; ssl?: boolean } })._settings;
  indexCheck(deployment.environment === "test" && deployment.projectId === "demo-nospace-wallet" &&
    process.env.GCLOUD_PROJECT === deployment.projectId && process.env.FIRESTORE_EMULATOR_HOST === "127.0.0.1:8080" &&
    settings?.servicePath === "127.0.0.1" && settings.port === 8080 && settings.ssl === false && db.databaseId === "(default)", "shadow-index-emulator-only");
}
/** Conservative local window; expiry never silently selects a newer snapshot. SDK IO is not cancelled. */
export function checkSnapshotAge(time: Timestamp, now = Date.now()): void {
  const age = now - time.toMillis();
  indexCheck(Number.isFinite(age) && age >= -5000 && age <= INDEX_BUDGET.captureMs, "shadow-index-expired");
}
/** Check again after every awaited boundary; issued SDK calls themselves cannot be cancelled. */
export interface CaptureClock { wall: number; monotonic: number }
export const startCaptureClock = (): CaptureClock => ({ wall: Date.now(), monotonic: performance.now() });
export function checkCaptureWindow(started: CaptureClock, time: Timestamp | null): void {
  const now = Date.now();
  const elapsed = performance.now() - started.monotonic;
  indexCheck(Number.isSafeInteger(started.wall) && now >= started.wall && now - started.wall <= INDEX_BUDGET.captureMs &&
    Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= INDEX_BUDGET.captureMs, "shadow-index-expired");
  if (time) checkSnapshotAge(time, now);
}
function convert(d: FirebaseFirestore.DocumentSnapshot): ShadowDocument {
  return captureShadowDocument({ path: d.ref.path, id: d.id, data: d.data(), readTime: d.readTime });
}
interface CaptureSession {
  db: Firestore; principal: WalletPrincipal; deployment: WalletDeployment; time: Timestamp | null;
  charges: SnapshotCharges; anchored: boolean; metadata: number; lots: ShadowDocument[]; started: CaptureClock;
  pending: { token: string; bytes: number } | null; settled: InputSettlement | undefined;
}
async function readAt<T>(s: CaptureSession, reads: number, action: (tx: Transaction) => Promise<T>): Promise<T> {
  assertShadowEmulator(s.db, s.principal, s.deployment);
  indexCheck(reads > 0 && reads <= INDEX_BUDGET.page, "shadow-index-budget");
  checkCaptureWindow(s.started, s.time);
  const anchor = !s.anchored && s.charges.check !== undefined;
  const metadataReads = anchor ? 6 : 0; reads += metadataReads;
  indexCheck(reads <= INDEX_BUDGET.page, "shadow-index-budget");
  const token = randomBytes(32).toString("hex"); const bytes = reads * INDEX_BUDGET.documentBytes;
  await s.charges.reserve(reads, bytes, token, s.settled); s.pending = { token, bytes }; s.settled = undefined;
  checkCaptureWindow(s.started, s.time);
  const options = s.time ? { readOnly: true as const, readTime: s.time } : { readOnly: true as const };
  const result = await s.db.runTransaction(async (tx) => {
    if (anchor) await s.charges.check!(tx);
    return action(tx);
  }, options);
  s.anchored = true; s.metadata = metadataReads * INDEX_BUDGET.documentBytes;
  checkCaptureWindow(s.started, s.time); return result;
}
async function account(s: CaptureSession, documents: readonly ShadowDocument[]): Promise<void> {
  let bytes = s.metadata;
  for (const d of documents) {
    const size = encodedBytes(d.data === undefined ? ["missing"] : ["present", d.data]);
    indexCheck(size <= INDEX_BUDGET.documentBytes, "shadow-index-budget"); bytes += size;
  }
  indexCheck(s.pending && bytes <= s.pending.bytes);
  s.settled = { token: s.pending.token, refund: s.pending.bytes - bytes }; s.pending = null;
}
function reader(s: CaptureSession): ShadowReader {
  return {
    async points(paths) {
      const docs = await readAt(s, paths.length, async (tx) => (await tx.getAll(...paths.map((p) => s.db.doc(p)))).map(convert));
      if (!s.time) { s.time = docs[0]!.readTime; await s.charges.pin(s.time); checkCaptureWindow(s.started, s.time); }
      await account(s, docs); return docs;
    },
    async page(kind, after, limit) { return page(s, kind, after, limit); },
    async refunds(ids) {
      const result = await readAt(s, 1, async (tx) => {
        const q = await tx.get(s.db.collection("refunds").where("purchaseId", "in", [...ids]).limit(1));
        return { documents: q.docs.map(convert), cursor: null, readTime: q.readTime };
      });
      await account(s, result.documents); return result;
    },
  };
}
async function page(s: CaptureSession, kind: ShadowKind, after: string | null, limit: number): Promise<ShadowPage> {
  const path = kind === "purchases" ? kind : `wallets/${s.principal.uid}/${kind}`;
  let q: FirebaseFirestore.Query = s.db.collection(path);
  if (kind === "purchases") q = q.where("uid", "==", s.principal.uid);
  q = q.orderBy(FieldPath.documentId()).limit(limit); if (after !== null) q = q.startAfter(after);
  const result = await readAt(s, limit, async (tx) => {
    const rows = await tx.get(q); return { documents: rows.docs.map(convert), readTime: rows.readTime,
      cursor: rows.size === limit ? rows.docs.at(-1)!.id : null };
  });
  await account(s, result.documents);
  if (kind === "fundingLots") {
    indexCheck(s.lots.length + result.documents.length <= INDEX_BUDGET.sources, "shadow-index-budget"); s.lots.push(...result.documents);
  }
  return result;
}
/** Capture and audit exactly one pinned observation. This capability never writes financial documents. */
export async function captureFundingSnapshot(db: Firestore, principal: WalletPrincipal, deployment: WalletDeployment,
  time: Timestamp | null, charges: SnapshotCharges): Promise<IndexSnapshot> {
  assertShadowEmulator(db, principal, deployment);
  const s: CaptureSession = { db, principal, deployment, time, charges, anchored: false, metadata: 0, lots: [], started: startCaptureClock(), pending: null, settled: undefined };
  const inner = reader(s); let readerFailure: unknown;
  const observe = async <T>(action: () => Promise<T>): Promise<T> => {
    try { return await action(); } catch (error) { readerFailure = error; throw error; }
  };
  const tracked: ShadowReader = { points: (paths) => observe(() => inner.points(paths)),
    page: (kind, after, limit) => observe(() => inner.page(kind, after, limit)), refunds: (ids) => observe(() => inner.refunds(ids)) };
  try {
    const report = await auditFinancialSnapshot(tracked, { uid: principal.uid, environment: "test" },
      { pageSize: INDEX_BUDGET.page, maxElapsedMs: INDEX_BUDGET.captureMs });
    checkCaptureWindow(s.started, report.observedReadTime);
    await charges.reserve(0, 0, undefined, s.settled);
    const lots = sourceLots(s.lots); checkCaptureWindow(s.started, report.observedReadTime);
    return { checkpoint: report.checkpoint, readTime: report.observedReadTime, lots };
  } catch (error) {
    if (readerFailure instanceof FundingIndexError) throw readerFailure;
    if (error instanceof FundingIndexError) throw error;
    if (error instanceof ShadowAuditError) throw new FundingIndexError(error.code === "shadow-resource-limit" ? "shadow-index-budget" : "shadow-index-invalid");
    throw new FundingIndexError("shadow-index-unavailable");
  }
}
