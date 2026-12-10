import assert from "node:assert/strict";
import { test } from "node:test";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import { applyWriterMutation, installWriterEnrollment, inspectWriter, pinWriter, prepareWriterMutation, writerOptions } from "../src/financial_writer_fence.js";
import type { WriterEnrollment, WriterMutation, WriterPin } from "../src/financial_writer_fence.js";
import { FenceError } from "../src/financial_fence_contracts.js";
const db = {} as Firestore; const tx = {} as Transaction;
for (const forged of [{}, { kind: "writer-enrollment" }, Object.freeze({ kind: "writer-enrollment" }), null]) {
  test(`writer enrollment provenance rejects forged ${JSON.stringify(forged)}`, () => {
    assert.throws(() => installWriterEnrollment(db, forged as WriterEnrollment), FenceError);
  });
}
for (const forged of [{}, { kind: "writer-pin" }, Object.freeze({ kind: "writer-pin" }), null]) {
  test(`writer pin provenance rejects forged ${JSON.stringify(forged)}`, async () => {
    assert.throws(() => writerOptions(forged as WriterPin), FenceError);
    await assert.rejects(inspectWriter(tx, forged as WriterPin), FenceError);
    await assert.rejects(prepareWriterMutation(tx, forged as WriterPin, "credit", "synthetic"), FenceError);
  });
}
test("writer unknown DB, missing enrollment and caller legacy fields fail closed without IO", async () => {
  await assert.rejects(pinWriter(db, "owner-a", "test"), FenceError);
  await assert.rejects(pinWriter(db, "owner-a", "test", { kind: "writer-pin", legacy: true } as WriterPin), FenceError);
});
for (const forged of [{}, { kind: "writer-mutation" }, null]) {
  test(`writer mutation provenance rejects forged ${JSON.stringify(forged)}`, () => {
    assert.throws(() => applyWriterMutation(tx, forged as WriterMutation), FenceError);
  });
}
