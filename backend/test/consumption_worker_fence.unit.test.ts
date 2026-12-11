import assert from "node:assert/strict";
import { test } from "node:test";
import type { DocumentSnapshot, Firestore, Transaction } from "firebase-admin/firestore";
import { checkWriterDispatch, inspectWorkerContinuation, pinWorkerExecution, workerTargetUid } from "../src/financial_writer_fence.js";
import type { WorkerTarget, WriterContinuation, WriterPin } from "../src/financial_writer_fence.js";
import { CALL_BUDGET_MS, LEASE_MS, MAX_ATTEMPTS, MAX_RECONCILIATION_ATTEMPTS } from "../src/consumption_outbox.js";
import { FenceError } from "../src/financial_fence_contracts.js";
const db = {} as Firestore; const tx = {} as Transaction;
for (const forged of [{}, { kind: "worker-target" }, Object.freeze({ kind: "worker-target" }), null]) {
  test(`worker target casts/deserialization grant no authority ${JSON.stringify(forged)}`, async () => {
    assert.throws(() => workerTargetUid(db, "test", "a".repeat(64), forged as WorkerTarget), FenceError);
    await assert.rejects(pinWorkerExecution(db, "test", "a".repeat(64), forged as WorkerTarget,
      { kind: "writer-continuation" } as WriterContinuation), FenceError);
  });
}
for (const forged of [{}, { kind: "writer-pin" }, Object.freeze({ kind: "writer-pin" }), null]) {
  test(`worker dispatch cannot use forged execution pin ${JSON.stringify(forged)}`, async () => {
    await assert.rejects(checkWriterDispatch(tx, forged as WriterPin), FenceError);
    assert.throws(() => inspectWorkerContinuation(forged as WriterPin, {} as DocumentSnapshot), FenceError);
  });
}
test("worker original 8+3 claims, 120-second lease and 30-second provider budget remain exact", () => {
  assert.equal(MAX_ATTEMPTS, 8); assert.equal(MAX_RECONCILIATION_ATTEMPTS, 3); assert.equal(LEASE_MS, 120_000); assert.equal(CALL_BUDGET_MS, 30_000);
});
