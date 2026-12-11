import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp } from "firebase-admin/firestore";
import { migrationFinancial, migrationCandidate, publicationIdentity, MIGRATION_FENCE_READS, MIGRATION_FENCE_BYTES, INDEX_BUDGET } from "../src/funding_index_contracts.js";
import type { MigrationJob } from "../src/funding_index_contracts.js";
import { registeredWriterObservation } from "../src/financial_writer_fence.js";
import type { WriterPin } from "../src/financial_writer_fence.js";
import { FENCE_LIMIT } from "../src/financial_fence_contracts.js";
const id = (n = 1) => n.toString(16).padStart(64, "0");
const financial = () => ({ policy: { control: { format: 1 as const, kind: "policy" as const, identity: id(), registrationId: id(2),
  policyRegistrationId: id(2), mode: "v1" as const, epoch: 1, eligibilityVersion: 1 }, revision: "1800000000:000000001" },
scope: { control: { format: 1 as const, kind: "scope" as const, identity: id(3), registrationId: id(4),
  policyRegistrationId: id(2), mode: "v1" as const, epoch: 1, eligibilityVersion: 1 }, revision: "1800000000:000000002" } });
const job = (): MigrationJob => ({ format: 2, financial: financial(), parent: null, scope: id(), id: id(), sequence: 1,
  epoch: 1, owner: id(5), started: 1800000000000, phase: "CAPTURING", reads: 0, writes: 0, bytes: 0, documents: 2,
  readTime: Timestamp.fromMillis(1800000000000), head: null, plan: [], sources: null, active: null,
  authority: "none", trustedRoot: false, freshness: "unclaimed", reservation: null, capture: null });
for (const value of [null, {}, { kind: "writer-pin" }, Object.freeze({ kind: "writer-pin" })]) {
  test(`migration JSON evidence cannot manufacture an opaque pin ${JSON.stringify(value)}`, () => {
    assert.throws(() => registeredWriterObservation(value as WriterPin));
  });
}
test("migration financial evidence is detached, bounded and immutable", () => {
  const j = job(); const c = migrationFinancial(j); Object.assign(j.financial!.scope!.control, { epoch: 7 });
  assert.equal(c.scope!.control.epoch, 1); assert(Object.isFrozen(c)); assert(Object.isFrozen(c.scope!.control));
  assert.equal(MIGRATION_FENCE_READS, 6); assert.equal(MIGRATION_FENCE_BYTES, 6 * FENCE_LIMIT.documentBytes);
});
for (const fault of ["legacy", "missing", "null scope", "frozen policy", "frozen scope", "bad revision", "counter", "parent"] as const) {
  test(`migration evidence rejects ${fault}`, () => {
    const j = job();
    if (fault === "legacy") j.format = 1;
    if (fault === "missing") delete j.financial;
    if (fault === "null scope") j.financial = { policy: j.financial!.policy, scope: null };
    if (fault === "frozen policy" || fault === "frozen scope") Object.assign(j.financial![fault.endsWith("policy") ? "policy" : "scope"]!.control, { mode: "frozen" });
    if (fault === "bad revision") Object.assign(j.financial!.scope!, { revision: "untrusted" });
    if (fault === "counter") Object.assign(j.financial!.scope!.control, { eligibilityVersion: 0 });
    if (fault === "parent") j.parent = "unbounded";
    assert.throws(() => migrationFinancial(j));
  });
}
for (const field of ["scope", "id", "sequence", "readTime", "head", "sources", "active", "plan", "capture", "financial", "parent"] as const) {
  test(`migration candidate commits exact ${field}`, () => {
    const j = job(); const before = migrationCandidate(j);
    if (field === "financial") Object.assign(j.financial!.scope!.control, { eligibilityVersion: j.financial!.scope!.control.eligibilityVersion + 1 });
    else if (field === "sequence") j.sequence++;
    else if (field === "readTime") j.readTime = Timestamp.fromMillis(1800000000001);
    else Object.assign(j, { [field]: field === "plan" ? [{ id: "source_0", hash: id() }] : id(9) });
    assert.notEqual(migrationCandidate(j), before);
  });
}
test("migration work counters and migration epoch do not replace financial C", () => {
  const j = job(); const before = migrationCandidate(j);
  j.epoch++; j.owner = id(6); j.reads++; j.writes++; j.bytes++; j.documents++; j.phase = "SEALED";
  assert.equal(migrationCandidate(j), before); assert.deepEqual(migrationFinancial(j), financial());
});
test("parent commitment retains legacy history without declaring authority", () => {
  assert.equal(publicationIdentity(null), null);
  const p = { id: id(), sequence: 1, readTime: Timestamp.fromMillis(1800000000000), root: id(2),
    authority: "none" as const, trustedRoot: false as const, freshness: "unclaimed" as const };
  assert.match(publicationIdentity(p)!, /^[a-f0-9]{64}$/u);
  assert.notEqual(publicationIdentity(p), publicationIdentity({ ...p, sequence: 2 }));
  assert.equal(INDEX_BUDGET.captureMs, 45000); assert.equal(INDEX_BUDGET.transactionReads, 64); assert.equal(INDEX_BUDGET.transactionWrites, 4);
});
