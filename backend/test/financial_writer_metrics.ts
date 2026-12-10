import assert from "node:assert/strict";
import type { Firestore, Transaction, ReadOnlyTransactionOptions, ReadWriteTransactionOptions } from "firebase-admin/firestore";
export interface WriterMetrics {
  attempts: number; retries: number; calls: number; methodCalls: number; pointReads: number; queries: number; returnedDocuments: number;
  missingPoints: number; readJsonBytes: number; readPathBytes: number; writes: number; writeJsonBytes: number; writePathBytes: number;
}
type Runner = (body: (tx: Transaction) => Promise<unknown>, options?: ReadOnlyTransactionOptions | ReadWriteTransactionOptions) => Promise<unknown>;
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? "null");
function documents(value: unknown, m: WriterMetrics): void {
  const snapshot = value as { docs?: unknown[]; exists?: boolean; ref?: { path: string }; data?: () => unknown };
  if (Array.isArray(value)) { for (const v of value) documents(v, m); return; }
  if (Array.isArray(snapshot.docs)) { m.queries++; for (const doc of snapshot.docs) documents(doc, m); return; }
  if (snapshot.exists) { m.returnedDocuments++; m.readJsonBytes += bytes(snapshot.data!()); }
  else m.missingPoints++;
  m.readPathBytes += Buffer.byteLength(snapshot.ref!.path);
}
/** Actual SDK method/result instrumentation; canonical JSON/path estimates, never wire/index/billing measurements. */
export async function measureWriter<T>(db: Firestore, action: () => Promise<T>): Promise<{ result: T; metrics: WriterMetrics }> {
  const m: WriterMetrics = { attempts: 0, retries: 0, calls: 0, methodCalls: 0, pointReads: 0, queries: 0, returnedDocuments: 0,
    missingPoints: 0, readJsonBytes: 0, readPathBytes: 0, writes: 0, writeJsonBytes: 0, writePathBytes: 0 };
  const original = db.runTransaction.bind(db) as Runner;
  db.runTransaction = ((body, options) => original(async (tx) => {
    m.attempts++; m.retries = m.attempts - 1; let staged = false;
    const sdk = tx as unknown as Record<string, (...args: unknown[]) => unknown>;
    const saved = Object.fromEntries(["get", "getAll", "create", "set", "update", "delete"].map((key) => [key, sdk[key]!]));
    for (const key of ["get", "getAll"]) {
      const get = sdk[key]!.bind(tx);
      sdk[key] = async (...args) => {
        assert.equal(staged, false, "all transaction reads must precede writes");
        const count = key === "getAll" ? args.length : 1; m.calls += count; m.methodCalls++;
        if (key === "getAll" || (args[0] as { path?: string }).path !== undefined) m.pointReads += count;
        const value = await get(...args); documents(value, m); return value;
      };
    }
    for (const key of ["create", "set", "update", "delete"]) {
      const write = sdk[key]!.bind(tx);
      sdk[key] = (...args) => { staged = true; m.writes++; m.writePathBytes += Buffer.byteLength((args[0] as { path: string }).path);
        m.writeJsonBytes += bytes(args[1] ?? null); return write(...args); };
    }
    try { return await body(tx); } finally { for (const [key, method] of Object.entries(saved)) sdk[key] = method; }
  }, options)) as typeof db.runTransaction;
  try { return { result: await action(), metrics: m }; } finally { db.runTransaction = original as typeof db.runTransaction; }
}
