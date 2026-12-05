import assert from "node:assert/strict";
import { test } from "node:test";
import { CONTRACT_BASELINE, CUTOVER_OBLIGATIONS, FINANCIAL_EQUIVALENCE, FinancialContractError, GUARANTEE_MATRIX,
  OBLIGATION_IDS, THREAT_MATRIX, WRITER_FENCING, assessEquivalence, readEquivalenceDossier } from "../src/financial_transition_contracts.js";

const digest = "a".repeat(64);
function dossier() {
  return { format: "nospace:financial-equivalence-dossier:v1", baseline: CONTRACT_BASELINE,
    scope: { projectId: "demo-nospace-wallet", environment: "test", uid: "contract-owner" }, declarations: [] as unknown[] };
}
const claimed = (obligation: string) => ({ obligation, status: "claim-only", artifactSha256: digest });
const invalid = (value: unknown) => assert.throws(() => assessEquivalence(value), (e: unknown) =>
  e instanceof FinancialContractError && e.message === "financial-contract-invalid");

test("financial contract empty evidence preserves V1 authority and every unresolved obligation", () => {
  const report = assessEquivalence(dossier());
  assert.equal(report.contract.authoritative, "v1"); assert.equal(report.contract.authority, "none");
  assert.equal(report.contract.cutoverEligible, false); assert.equal(report.contract.trustedRoot, false);
  assert.equal(report.contract.equivalence, "unproven"); assert.deepEqual(report.claimedEvidence, []);
  assert.deepEqual(report.missingEvidence, OBLIGATION_IDS); assert.deepEqual(report.unresolved, OBLIGATION_IDS);
});
test("financial contract even every claimed hash and production scope cannot authorize cutover", () => {
  const input = dossier(); input.scope.environment = "production"; input.declarations = OBLIGATION_IDS.map(claimed);
  const report = assessEquivalence(input);
  assert.equal(report.contract.cutoverEligible, false); assert.equal(report.contract.authority, "none");
  assert.deepEqual(report.missingEvidence, []); assert.deepEqual(report.claimedEvidence, OBLIGATION_IDS);
  assert.deepEqual(report.unresolved, OBLIGATION_IDS); assert.equal(report.contract.authoritative, "v1");
});
test("financial contract missing declarations and declared missing claims remain unresolved", () => {
  const input = dossier(); input.declarations = [claimed("historical-fifo"), { obligation: "root-authenticity", status: "missing", artifactSha256: null }];
  const report = assessEquivalence(input); assert.deepEqual(report.claimedEvidence, ["historical-fifo"]);
  assert.ok(report.missingEvidence.includes("root-authenticity")); assert.ok(report.missingEvidence.includes("monotonic-anchor"));
  assert.equal(report.unresolved.length, OBLIGATION_IDS.length);
});
test("financial contract declarations are canonical in obligation order, never caller ordering", () => {
  const input = dossier(); input.declarations = [...OBLIGATION_IDS].reverse().map(claimed);
  assert.deepEqual(assessEquivalence(input).claimedEvidence, OBLIGATION_IDS);
});
test("financial contract detached evidence and assessment cannot be changed by aliases", () => {
  const input = dossier(); const declaration = claimed("source-identity"); input.declarations = [declaration];
  const captured = readEquivalenceDossier(input); const report = assessEquivalence(input);
  input.scope.uid = "changed-owner"; declaration.obligation = "activation-eligibility"; input.declarations.length = 0;
  assert.equal(captured.scope.uid, "contract-owner"); assert.equal(captured.declarations[0]!.obligation, "source-identity");
  assert.equal(report.scope.uid, "contract-owner"); assert.deepEqual(report.claimedEvidence, ["source-identity"]);
  for (const value of [captured, captured.scope, captured.declarations, captured.declarations[0], report, report.claimedEvidence, report.missingEvidence, report.unresolved])
    assert.ok(Object.isFrozen(value));
  assert.throws(() => { (report.contract as unknown as { cutoverEligible: boolean }).cutoverEligible = true; }, TypeError);
});
for (const field of ["trustedRoot", "cutoverEligible", "verified", "equivalence", "authority"]) {
  test(`financial contract rejects caller authority flag: ${field}`, () => invalid({ ...dossier(), [field]: true }));
}
for (const status of ["proven", "verified", "accepted", true, null, "missing"]) {
  test(`financial contract does not turn documentary status ${String(status)} into verification`, () => {
    const input = dossier(); input.declarations = [{ ...claimed("root-authenticity"), status }]; invalid(input);
  });
}
for (const fault of ["unknown", "duplicate", "missing-hash", "bad-hash", "uppercase-hash", "extra-field", "missing-with-hash", "claim-null", "overflow"]) {
  test(`financial contract rejects malformed evidence ${fault}`, () => {
    const input = dossier(); let value: unknown = claimed("root-authenticity");
    if (fault === "unknown") value = claimed("unregistered-guarantee");
    if (fault === "missing-hash") value = { obligation: "root-authenticity", status: "claim-only" };
    if (fault === "bad-hash") value = { ...claimed("root-authenticity"), artifactSha256: "synthetic-private-canary" };
    if (fault === "uppercase-hash") value = { ...claimed("root-authenticity"), artifactSha256: digest.toUpperCase() };
    if (fault === "extra-field") value = { ...claimed("root-authenticity"), verified: true };
    if (fault === "missing-with-hash") value = { ...claimed("root-authenticity"), status: "missing" };
    if (fault === "claim-null") value = { ...claimed("root-authenticity"), artifactSha256: null };
    input.declarations = fault === "duplicate" ? [value, value] : fault === "overflow" ? Array.from({ length: OBLIGATION_IDS.length + 1 }, () => value) : [value];
    invalid(input);
  });
}
for (const fault of ["format", "baseline", "scope", "environment", "uid", "project", "null", "array", "inherited", "symbol", "sparse", "array-property"]) {
  test(`financial contract rejects malformed envelope ${fault}`, () => {
    const input = dossier(); let value: unknown = input;
    if (fault === "format") input.format = "future-format";
    if (fault === "baseline") value = { ...input, baseline: "0".repeat(40) };
    if (fault === "scope") value = { ...input, scope: { ...input.scope, authority: "v2" } };
    if (fault === "environment") input.scope.environment = "staging";
    if (fault === "uid") input.scope.uid = "../synthetic-private-canary";
    if (fault === "project") input.scope.projectId = "https://synthetic-private-canary";
    if (fault === "null") value = null;
    if (fault === "array") value = [];
    if (fault === "inherited") value = Object.assign(Object.create({ extra: true }) as object, input);
    if (fault === "symbol") value = { ...input, [Symbol("private")]: true };
    if (fault === "sparse") input.declarations = new Array(1) as unknown[];
    if (fault === "array-property") Object.defineProperty(input.declarations, "extra", { value: true });
    invalid(value);
  });
}
for (const location of ["envelope", "scope", "declaration", "array-index"]) {
  test(`financial contract rejects ${location} accessors without executing them`, () => {
    const input = dossier(); let calls = 0; const getter = () => { calls++; throw new Error("synthetic-private-canary"); };
    if (location === "envelope") Object.defineProperty(input, "baseline", { enumerable: true, get: getter });
    if (location === "scope") Object.defineProperty(input.scope, "uid", { enumerable: true, get: getter });
    if (location === "declaration") {
      const entry = claimed("root-authenticity"); Object.defineProperty(entry, "status", { enumerable: true, get: getter }); input.declarations = [entry];
    }
    if (location === "array-index") Object.defineProperty(input.declarations, "0", { enumerable: true, get: getter });
    invalid(input); assert.equal(calls, 0);
  });
}
test("financial contract normalizes proxy failures without sensitive reflection", () => {
  invalid(new Proxy(dossier(), { ownKeys() { throw new Error("synthetic-private-canary"); } }));
});
test("financial contract guarantee and threat matrices never claim V2 equivalence or V1 privileged protection", () => {
  assert.ok(GUARANTEE_MATRIX.every((row) => row.v2Equivalence === "unproven" && row.basis && row.gap));
  assert.equal(THREAT_MATRIX.find((row) => row.id === "coherent-privileged-rewrite")?.status, "not-a-v1-guarantee");
  assert.equal(THREAT_MATRIX.find((row) => row.id === "unread-history-corruption")?.status, "cutover-blocker");
  for (const values of [GUARANTEE_MATRIX, THREAT_MATRIX, WRITER_FENCING]) {
    assert.ok(Object.isFrozen(values)); assert.equal(new Set(values.map((row) => row.id)).size, values.length);
    assert.ok(values.every(Object.isFrozen));
  }
});
test("financial contract writer coverage retains worker8+3 and blocks unimplemented operator bypasses", () => {
  assert.ok(WRITER_FENCING.find((row) => row.id === "worker-review")?.requirement.includes("retain8+3"));
  assert.ok(WRITER_FENCING.find((row) => row.id === "future-operator")?.requirement.includes("registered/fenced before enablement"));
  assert.equal(Object.keys(CUTOVER_OBLIGATIONS).length, new Set(OBLIGATION_IDS).size);
  assert.ok(Object.isFrozen(CUTOVER_OBLIGATIONS)); assert.ok(Object.isFrozen(FINANCIAL_EQUIVALENCE));
});
test("financial contract counterexample: unchanged observed hashes cannot reveal an unread historical mutation", () => {
  const original = new Map([["root", "accepted-root"], ["current-path", "accepted-path"], ["old-credit", "credit:500"]]);
  const corrupted = new Map(original); corrupted.set("old-credit", "credit:499");
  const observe = (records: ReadonlyMap<string, string>) => [records.get("root"), records.get("current-path")];
  assert.deepEqual(observe(original), observe(corrupted)); assert.notEqual(original.get("old-credit"), corrupted.get("old-credit"));
  const input = dossier(); input.declarations = [claimed("root-authenticity"), claimed("monotonic-anchor")];
  assert.ok(assessEquivalence(input).unresolved.includes("corruption-equivalence"));
});
test("financial contract all business outcomes and >32-source receipt incompatibility remain obligations", () => {
  const input = dossier(); input.declarations = [claimed("exact-conservation"), claimed("historical-fifo")];
  const report = assessEquivalence(input);
  for (const id of ["receipt-outcomes", "receipt-compatibility", "refund-trace", "cross-generation-lineage", "recovery-eligibility"] as const)
    assert.ok(report.unresolved.includes(id));
  assert.equal(report.contract.cutoverEligible, false);
});
