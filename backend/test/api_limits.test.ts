import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, beforeEach, test } from "node:test";
import type { Firestore } from "firebase-admin/firestore";
import { takeApiLimit } from "../src/api_limits.js";
import { ApiError, LIMITS } from "../src/api_contracts.js";
import type { LimitBucket } from "../src/api_contracts.js";
import { clearEmulator, emulatorDatabase, principal } from "./verification-fixtures.js";

const db = emulatorDatabase();
beforeEach(clearEmulator);
after(() => db.terminate());
const time = 1_800_000_010_000;
const key = (bucket: LimitBucket) => createHash("sha256").update(JSON.stringify(["api-limit", "owner-a", bucket])).digest("hex");

for (const bucket of Object.keys(LIMITS) as LimitBucket[]) {
  test(`persistent ${bucket} limit is enforced atomically under contention`, async () => {
    const owner = await principal();
    // Approach the boundary serially to avoid testing Firestore's unrelated retry ceiling.
    for (let index = 0; index < LIMITS[bucket] - 2; index++) await takeApiLimit(db, owner, bucket, () => time);
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => takeApiLimit(db, owner, bucket, () => time)));
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 2);
    for (const result of results) if (result.status === "rejected") {
      assert.ok(result.reason instanceof ApiError);
      assert.equal(result.reason.status, 429);
      assert.equal(result.reason.retryAfter, 50);
    }
    const record = (await db.doc(`apiRateLimits/${key(bucket)}`).get()).data();
    assert.equal(record?.count, LIMITS[bucket]);
    // Different principal has a separate quota; constructing a fresh process principal cannot reset it.
    await takeApiLimit(db, await principal("good-b"), bucket, () => time);
    await assert.rejects(takeApiLimit(db, await principal(), bucket, () => time), (error: unknown) =>
      error instanceof ApiError && error.status === 429);
  });
}

test("fixed UTC minute resets once, preserves bucket separation, fences backward clocks", async () => {
  const owner = await principal();
  for (let index = 0; index < 5; index++) await takeApiLimit(db, owner, "intent", () => time);
  await takeApiLimit(db, owner, "binding", () => time);
  await assert.rejects(takeApiLimit(db, owner, "intent", () => time + 49_999), (error: unknown) =>
    error instanceof ApiError && error.status === 429 && error.retryAfter === 1);
  await takeApiLimit(db, owner, "intent", () => time + 50_000);
  assert.equal((await db.doc(`apiRateLimits/${key("intent")}`).get()).data()?.count, 1);
  await assert.rejects(takeApiLimit(db, owner, "intent", () => time), (error: unknown) =>
    error instanceof ApiError && error.status === 503);
});

test("malformed/overflow counters fail closed without writes", async () => {
  const owner = await principal();
  const ref = db.doc(`apiRateLimits/${key("binding")}`);
  for (const count of [0, -1, 1.5, "1", [1], null, Number.MAX_SAFE_INTEGER, 11]) {
    await ref.set({ uid: "owner-a", bucket: "binding", window: Math.floor(time / 60_000), count });
    const previous = await ref.get();
    await assert.rejects(takeApiLimit(db, owner, "binding", () => time), (error: unknown) =>
      error instanceof ApiError && error.status === 503);
    assert.ok(previous.updateTime?.isEqual((await ref.get()).updateTime!));
  }
});

test("limiter storage failures redact raw exceptions and grant no capacity", async () => {
  const broken = { async runTransaction() { throw new Error("private-token-url"); } } as unknown as Firestore;
  await assert.rejects(takeApiLimit(broken, await principal(), "verify"), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 503);
    assert.equal(error.message, "temporarily-unavailable");
    assert.equal(JSON.stringify(error).includes("private"), false);
    return true;
  });
});
