import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import type { Pool, PoolClient, PoolConfig } from "pg";
import { AuthenticationError } from "../src/auth.js";
import { LocalIdentityDatabase } from "../src/identity/local/connection.js";
import { parseLocalIdentityConfig } from "../src/identity/local/config.js";
import { boundedIdentityOperation } from "../src/identity/local/budget.js";
import { LocalEnrollmentJournal } from "../src/identity/local/journal.js";
import { enrollLocalIdentity } from "../src/identity/local/enrollment.js";
import type { VerifiedIdentityPrincipal } from "../src/identity/verified_principal.js";
import { metrics } from "../src/relational/connection.js";
import { id, principal } from "./identity_contract_fixtures.js";

const config = () => ({ host: "127.0.0.1", port: 54321, database: "p2_staging_c3local_abcdef", identity: id(1),
  projectId: "demo-nospace-wallet", purpose: "journal" });

test("local identity configuration rejects provider/production/role overrides before pool creation", () => {
  let calls = 0;
  for (const change of [{ host: "localhost" }, { host: "provider.example" }, { database: "production" }, { database: "p2_staging_existing" },
    { projectId: "nospace-prod" }, { identity: "" }, { purpose: "registrar" }, { port: 1 }, { port: 1.5 },
    { user: "postgres" }, { connectionString: "private" }, { ssl: false }]) {
    assert.throws(() => new LocalIdentityDatabase({ ...config(), ...change }, () => { calls++; throw new Error("unexpected IO"); }), /invalid-request/u);
  }
  assert.equal(calls, 0); assert.ok(Object.isFrozen(parseLocalIdentityConfig(config())));
});

function fakePool(connect: () => Promise<PoolClient> = async () => { throw new Error("private-driver"); }) {
  let ends = 0, options: PoolConfig | undefined;
  const pool = Object.assign(new EventEmitter(), { connect, end: async () => { ends++; } }) as unknown as Pool;
  return { pool, ends: () => ends, options: () => options,
    factory: (value: PoolConfig) => { options = value; return pool; } };
}

test("local pool limits and derived login are fixed; close is idempotent and denies reopen", async () => {
  const f = fakePool(), db = new LocalIdentityDatabase(config(), f.factory);
  assert.equal(f.options()?.user, "p3_identity_journal_app"); assert.equal(f.options()?.max, 4);
  assert.equal(f.options()?.connectionTimeoutMillis, 1000); assert.equal(f.options()?.query_timeout, 1000);
  const closed = db.close(); assert.equal(db.close(), closed); await closed; assert.equal(f.ends(), 1);
  await assert.rejects(boundedIdentityOperation(1000, b => db.connect(metrics(1000), b)), /outcome-unknown/u);
});

test("journal and enroller profiles cannot substitute for each other", async () => {
  const a = fakePool(), b = fakePool(), journal = new LocalIdentityDatabase(config(), a.factory);
  const enroller = new LocalIdentityDatabase({ ...config(), purpose: "enroller" }, b.factory);
  assert.throws(() => new LocalEnrollmentJournal(enroller), /invalid-request/u);
  await assert.rejects(enrollLocalIdentity(await principal(), id(1), journal), /invalid-request/u);
  await journal.close(); await enroller.close();
});

test("copied principal cannot invoke local enrollment and errors do not disclose driver data", async () => {
  const f = fakePool(), db = new LocalIdentityDatabase({ ...config(), purpose: "enroller" }, f.factory);
  const p = await principal();
  await assert.rejects(enrollLocalIdentity({ ...p } as VerifiedIdentityPrincipal, id(1), db), AuthenticationError);
  await assert.rejects(enrollLocalIdentity(p, id(1), db), error => {
    assert.equal((error as Error).message, "outcome-unknown"); assert.equal(JSON.stringify(error).includes("private"), false); return true;
  });
  await db.close();
});

test("late pool acquisition after deadline is destroyed without any SQL or callback", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  let finish!: (client: PoolClient) => void, queries = 0; const released: boolean[] = [];
  const f = fakePool(() => new Promise(resolve => { finish = resolve; })), db = new LocalIdentityDatabase(config(), f.factory);
  const pending = boundedIdentityOperation(10, b => db.connect(metrics(10), b));
  const rejected = assert.rejects(pending, /outcome-unknown/u); await setImmediate();
  t.mock.timers.tick(11); await rejected;
  finish({ query: async () => { queries++; }, release: (broken: boolean) => released.push(broken) } as unknown as PoolClient);
  await setImmediate(); assert.deepEqual(released, [true]); assert.equal(queries, 0); await db.close();
});

test("invalid local execution budget or request rejects before database IO", async () => {
  let calls = 0; const f = fakePool(async () => { calls++; throw new Error("unexpected"); });
  const db = new LocalIdentityDatabase({ ...config(), purpose: "enroller" }, f.factory), p = await principal();
  for (const ms of [0, -1, 1001, Infinity, 1.5]) await assert.rejects(enrollLocalIdentity(p, id(1), db, ms), /invalid-request/u);
  await assert.rejects(enrollLocalIdentity(p, "foreign/owner", db), /invalid-request/u);
  assert.equal(calls, 0); await db.close();
});
