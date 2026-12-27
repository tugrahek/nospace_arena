import assert from "node:assert/strict";
import test from "node:test";
import { localIdentityFixture } from "./local_identity_fixtures.js";
import { claims } from "./identity_contract_fixtures.js";
import { LocalProgressRepository } from "../src/progress_sync/repository.js";
import { ProgressSyncService } from "../src/progress_sync/service.js";

test("progress survives actual PostgreSQL stop/start and a fresh Node process", async t => {
  const f = await localIdentityFixture(t, true);
  const repo = new LocalProgressRepository({ host: "127.0.0.1", port: f.options.port, database: f.database, identity: f.identity });
  t.after(() => repo.close());
  const service = (uid: string) => new ProgressSyncService(repo,
    { verifyIdToken: async () => claims("anonymous", uid) },
    { getUser: async owner => ({ uid: owner, disabled: false, providerData: [{ providerId: "google.com" }] }) });
  await t.test("committed maxima and revision survive server and application restart", async () => {
    const s = service("sync-restart");
    const read = await s.exchange("Bearer synthetic", "preview", { schema: 1, catalog: 1 });
    assert.deepEqual(read.stars, { c01: 3, c04: 2 });
    assert.equal(read.revision, 1);
    assert.deepEqual(await s.exchange("Bearer synthetic", "merge", { schema: 1, catalog: 1, stars: read.stars }), read);
  });
  await t.test("UNKNOWN commit retains result without another grant after real restart", async () => {
    const s = service("sync-unknown");
    const read = await s.exchange("Bearer synthetic", "preview", { schema: 1, catalog: 1 });
    assert.deepEqual(read.stars, { c01: 3 });
    assert.deepEqual(await s.exchange("Bearer synthetic", "merge", { schema: 1, catalog: 1, stars: { c01: 3 } }), read);
    assert.equal((await f.admin.query("SELECT count(*) n FROM finance.accounts")).rows[0].n, "0");
    assert.equal((await f.admin.query("SELECT count(*) n FROM identity_local.owners")).rows[0].n, "0");
  });
});
