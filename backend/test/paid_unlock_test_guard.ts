import assert from "node:assert/strict";
/** Fixtures are never usable against real Firebase projects or non-local transports. */
export function spendingFixtureGuard(): void {
  assert.equal(process.env.GCLOUD_PROJECT, "demo-nospace-wallet");
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, "127.0.0.1:8080");
}
