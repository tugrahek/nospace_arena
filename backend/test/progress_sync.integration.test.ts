import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import type { PoolClient, PoolConfig } from "pg";
import { localIdentityFixture } from "./local_identity_fixtures.js";
import { claims } from "./identity_contract_fixtures.js";
import { LocalProgressRepository } from "../src/progress_sync/repository.js";
import { ProgressSyncService } from "../src/progress_sync/service.js";

test("owned local progress synchronization", async t => {
  const f = await localIdentityFixture(t);
  await f.admin.query(readFileSync("sql/013_local_progress_sync.sql", "utf8"));
  const config = { host: "127.0.0.1" as const, port: f.options.port, database: f.database, identity: f.identity };
  const repositories: LocalProgressRepository[] = [];
  t.after(async () => { for (const r of repositories) await r.close(); });
  const open = (uid: string, factory?: (p: PoolConfig) => Pool) => {
    const repo = new LocalProgressRepository(config, factory); repositories.push(repo);
    return new ProgressSyncService(repo, { verifyIdToken: async () => claims("anonymous", uid) },
      { getUser: async owner => ({ uid: owner, disabled: false, providerData: [{ providerId: "google.com" }] }) });
  };
  await firstCases(t, f, open);
  await secondCases(t, f, open);
});

type Fixture = Awaited<ReturnType<typeof localIdentityFixture>>;
type Open = (uid: string, factory?: (options: PoolConfig) => Pool) => ProgressSyncService;
const merge = (s: ProgressSyncService, stars: Record<string, number>) => s.exchange("Bearer synthetic", "merge", { schema: 1, catalog: 1, stars });
const preview = (s: ProgressSyncService) => s.exchange("Bearer synthetic", "preview", { schema: 1, catalog: 1 });


async function firstCases(t: TestContext, f: Fixture, open: Open): Promise<void> {
  await t.test("preview is read-only and does not enroll or create financial state", async () => {
    const s = open("sync-preview"); assert.deepEqual((await preview(s)).stars, {});
    assert.equal((await f.admin.query("SELECT count(*) n FROM progress_sync.profiles")).rows[0].n, "0");
    assert.equal((await f.admin.query("SELECT count(*) n FROM finance.accounts")).rows[0].n, "0");
    assert.equal((await f.admin.query("SELECT count(*) n FROM identity_local.owners")).rows[0].n, "0");
  });
  await t.test("two concurrent devices converge after bounded explicit retry", async () => {
    const a = open("sync-concurrent"), b = open("sync-concurrent"); await merge(a, { c01: 1 });
    const values = [{ c01: 3, c02: 1 }, { c01: 2, c03: 2 }];
    await Promise.allSettled([merge(a, values[0]!), merge(b, values[1]!)]);
    // The shared SERIALIZABLE core never retries its callback; max snapshots may be explicitly replayed.
    for (const stars of values) await merge(a, stars);
    assert.deepEqual((await preview(b)).stars, { c01: 3, c02: 1, c03: 2 });
    await merge(b, { c01: 1 }); assert.deepEqual((await preview(a)).stars, { c01: 3, c02: 1, c03: 2 });
  });
  await t.test("same snapshot replay keeps revision and a new repository recovers durable aggregate", async () => {
    const first = await merge(open("sync-restart"), { c01: 3, c04: 2 });
    assert.deepEqual(await merge(open("sync-restart"), { c01: 3, c04: 2 }), first);
    assert.deepEqual(await preview(open("sync-restart")), first);
  });
  await t.test("different UID cannot read or overwrite another owner's progress", async () => {
    await merge(open("sync-owner-a"), { c01: 3 });
    const b = open("sync-owner-b"); assert.deepEqual((await preview(b)).stars, {});
    await merge(b, { c02: 2 }); assert.deepEqual((await preview(open("sync-owner-a"))).stars, { c01: 3 });
  });
}

async function secondCases(t: TestContext, f: Fixture, open: Open): Promise<void> {
  await t.test("lost COMMIT reply retains durable result and exact max replay cannot double reward", async () => {
    const s = open("sync-unknown", options => faultPool(options));
    await assert.rejects(merge(s, { c01: 3 }), /unavailable/);
    const recovered = await preview(open("sync-unknown")); assert.deepEqual(recovered.stars, { c01: 3 });
    assert.deepEqual(await merge(open("sync-unknown"), { c01: 3 }), recovered);
    assert.equal((await f.admin.query("SELECT count(*) n FROM finance.accounts")).rows[0].n, "0");
  });
  await t.test("runtime cannot access finance tables or functions or set a financial role", async () => {
    const pool = f.pool("p5_progress_app");
    for (const sql of ["SELECT * FROM finance.accounts", "SELECT * FROM identity_local.owners", "SET ROLE p1_runtime",
      "SELECT * FROM progress_sync.profiles", "UPDATE progress_sync.profiles SET revision=0"]) {
      await assert.rejects(pool.query(sql));
    }
  });
  await t.test("effective grant drift rejects the next checkout without weakening financial guards", async () => {
    await f.admin.query("GRANT USAGE ON SCHEMA finance TO p5_progress_app; GRANT SELECT ON finance.accounts TO p5_progress_app");
    await assert.rejects(preview(open("sync-drift")), /unavailable/);
    await f.admin.query("REVOKE SELECT ON finance.accounts FROM p5_progress_app; REVOKE USAGE ON SCHEMA finance FROM p5_progress_app");
    assert.deepEqual((await preview(open("sync-drift"))).stars, {});
  });
}

/** Commit-ack loss only; do not roll back or change the existing shared transaction implementation. */
function faultPool(options: PoolConfig): Pool {
  const pool = new Pool(options), connect = pool.connect.bind(pool);
  let armed = true;
  Object.defineProperty(pool, "connect", { value: async () => {
    const c: PoolClient = await connect();
    return new Proxy(c, { get(target, key) {
      if (key === "query") return async (...args: unknown[]) => {
        const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text;
        const value = await (target.query as (...x: unknown[]) => Promise<unknown>).apply(target, args);
        if (text === "COMMIT" && armed) { armed = false; throw Error("synthetic-commit-reply-loss"); }
        return value;
      };
      const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
    } });
  } });
  return pool;
}
