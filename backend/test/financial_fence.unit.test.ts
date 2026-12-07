import assert from "node:assert/strict";
import { test } from "node:test";
import { checkFenceBudget, FenceError, FENCE_CLAIMS, FENCE_LIMIT, fenceCommand, fenceControl, fenceEnrollment,
  fenceObservation, fenceReceipt, nextFenceControl } from "../src/financial_fence_contracts.js";
import type { FenceCommand, FenceControl } from "../src/financial_fence_contracts.js";

const id = "a".repeat(64); const requestId = "b".repeat(64);
const control = (): FenceControl => ({ format: 1, kind: "scope", identity: id, registrationId: id, policyRegistrationId: id, mode: "v1", epoch: 1, eligibilityVersion: 1 });
const command = (): FenceCommand => ({ kind: "invalidate", requestId });
const observation = () => ({ policy: { control: { ...control(), kind: "policy" }, revision: "1700000000:000000001" },
  scope: { control: control(), revision: "1700000000:000000002" } });

test("fence foundation cannot confer production authority or V2 mode", () => {
  assert.deepEqual(FENCE_CLAIMS, { authority: "none", authoritative: "v1", trustedRoot: false, cutoverEligible: false });
  assert(Object.isFrozen(FENCE_CLAIMS)); assert(Object.isFrozen(FENCE_LIMIT));
});
test("fence snapshots are detached and recursively immutable at every bounded input boundary", () => {
  const input = observation(); const out = fenceObservation(input); input.scope.control.epoch = 99;
  assert.equal(out.scope!.control.epoch, 1); assert(Object.isFrozen(out)); assert(Object.isFrozen(out.scope)); assert(Object.isFrozen(out.scope!.control));
  assert.throws(() => { (out.scope!.control as FenceControl).mode = "frozen"; });
  assert(Object.isFrozen(fenceCommand(command()))); assert(Object.isFrozen(fenceEnrollment({ policy: id, scope: id })));
});
for (const field of ["format", "kind", "identity", "registrationId", "policyRegistrationId", "mode", "epoch", "eligibilityVersion"]) {
  test(`fence rejects missing control field ${field}`, () => {
    const raw: Record<string, unknown> = { ...control() }; delete raw[field]; assert.throws(() => fenceControl(raw), FenceError);
  });
}
for (const [field, values] of Object.entries({ epoch: [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1],
  eligibilityVersion: [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1],
  mode: ["v2", "active", "legacy", null], kind: ["wallet", "", null], identity: ["", "A".repeat(64), "../scope"],
  registrationId: ["", null, "a".repeat(65)] })) {
  for (const [n, value] of values.entries()) test(`fence rejects malformed ${field} variant ${n}`, () => {
    assert.throws(() => fenceControl({ ...control(), [field]: value }), FenceError);
  });
}
test("fence rejects impossible epoch/version ordering and unknown fields", () => {
  assert.throws(() => fenceControl({ ...control(), epoch: 2 }), FenceError);
  assert.throws(() => fenceControl({ ...control(), authority: "production" }), FenceError);
});
test("fence rejects proxies, getters, symbols, prototypes and arrays without invoking hooks", () => {
  let calls = 0; const trap = () => { calls++; throw new Error("private-value"); };
  for (const bad of [new Proxy({}, { get: trap, ownKeys: trap, getPrototypeOf: trap }),
    Object.defineProperty(control(), "mode", { get: trap, enumerable: true }),
    { ...control(), [Symbol("secret")]: 1 }, Object.create(control()), [], null]) {
    assert.throws(() => fenceControl(bad), FenceError);
  }
  assert.equal(calls, 0);
  assert.throws(() => fenceCommand(new Proxy({}, { get: trap, ownKeys: trap })), FenceError); assert.equal(calls, 0);
});
for (const bad of [{}, { policy: null }, { policy: null, scope: id }, { policy: id, scope: "wrong" }, { policy: id, scope: id, extra: true }]) {
  test(`fence rejects enrollment ${JSON.stringify(bad)}`, () => assert.throws(() => fenceEnrollment(bad), FenceError));
}
for (const bad of [{ policy: null, scope: observation().scope }, { ...observation(), extra: true },
  { ...observation(), policy: { ...observation().policy, revision: "stale" } },
  { ...observation(), scope: { ...observation().scope, extra: true } }]) {
  test(`fence rejects malformed observation ${JSON.stringify(bad)}`, () => assert.throws(() => fenceObservation(bad), FenceError));
}
for (const bad of [{ kind: "unregister", requestId }, { kind: "invalidate", requestId, mode: "v1" },
  { kind: "scope-mode", requestId, mode: "v2" }, { kind: "register-policy", requestId, registrationId: "bad" },
  { kind: "invalidate", requestId: "bad" }, Object.defineProperty({}, "kind", { get: () => { throw Error(); } })]) {
  test(`fence rejects command variant ${Object.getOwnPropertyNames(bad).join("-")}-${String(Object.getOwnPropertyDescriptor(bad, "kind")?.value)}`,
    () => assert.throws(() => fenceCommand(bad), FenceError));
}
test("fence monotonically advances eligibility and same-mode epoch rotations", () => {
  const a = nextFenceControl(control(), command(), id); assert.equal(a.epoch, 1); assert.equal(a.eligibilityVersion, 2);
  const b = nextFenceControl(a, { kind: "scope-mode", requestId, mode: "v1" }, id);
  assert.equal(b.epoch, 2); assert.equal(b.eligibilityVersion, 3); assert.equal(control().epoch, 1);
});
for (const field of ["epoch", "eligibilityVersion"] as const) test(`fence safe integer ${field} boundary rejects without wrap`, () => {
  const high = { ...control(), eligibilityVersion: Number.MAX_SAFE_INTEGER, [field]: Number.MAX_SAFE_INTEGER };
  assert.throws(() => nextFenceControl(high, { kind: "scope-mode", requestId, mode: "v1" }, id), FenceError);
  const oneLeft = { ...control(), eligibilityVersion: Number.MAX_SAFE_INTEGER - 1 };
  assert.equal(nextFenceControl(oneLeft, command(), id).eligibilityVersion, Number.MAX_SAFE_INTEGER);
});
test("fence registration is create-only and cannot reset an existing epoch", () => {
  const c: FenceCommand = { kind: "register-scope", requestId, registrationId: id };
  assert.equal(nextFenceControl(null, c, id, id).epoch, 1);
  assert.throws(() => nextFenceControl(control(), c, id), FenceError);
  assert.throws(() => nextFenceControl(null, command(), id), FenceError);
});
test("fence receipt parsing detaches replay body and rejects extra or incomplete durable records", () => {
  const raw = { format: 1, identity: id, command: command(), before: observation(), after: control() };
  const out = fenceReceipt(raw); raw.after.mode = "frozen"; assert.equal(out.after.mode, "v1");
  assert.throws(() => fenceReceipt({ ...raw, authority: true }), FenceError); assert.throws(() => fenceReceipt({}), FenceError);
});
test("fence budgets accept exact local boundary", () => checkFenceBudget(7, 4, 4096, 32768));
for (const [i, name] of ["reads", "writes", "documentBytes", "requestBytes"].entries()) {
  for (const excess of [1, NaN, -1, 0.5, Infinity]) test(`fence budget ${name} rejects ${String(excess)}`, () => {
    const values = [7, 4, 4096, 32768]; values[i] = excess === 1 ? values[i]! + 1 : excess;
    assert.throws(() => checkFenceBudget(values[0]!, values[1]!, values[2]!, values[3]!), FenceError);
  });
}
