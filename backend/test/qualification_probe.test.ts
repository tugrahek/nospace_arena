import assert from "node:assert/strict";
import { test } from "node:test";
import { qualificationProbe } from "../src/qualification/probe.js";
import { MARKER_QUERY, SESSION_QUERY } from "../src/neon/session.js";
import { connectedNeon } from "./neon_fixtures.js";
import { qualificationFixture, secretResult } from "./qualification_fixtures.js";

test("explicit operator probe performs only existing session/marker SELECTs and closes one lazy reader pool", async () => {
  const c = qualificationFixture(); const f = connectedNeon(); let pools = 0; let closes = 0; let secrets = 0;
  await qualificationProbe(c, async version => { secrets++; return secretResult(version); }, options => {
    pools++; assert.equal(options.host, c.neon.host); assert.equal(options.max, 8);
    return { connect: async () => {
      await (options.password as () => Promise<string>)(); return f.client;
    }, end: async () => { closes++; } };
  });
  assert.deepEqual(f.calls, [SESSION_QUERY, MARKER_QUERY]); assert.deepEqual(f.releases, [false]);
  assert.equal(pools, 1); assert.equal(closes, 1); assert.equal(secrets, 1); await f.db.close();
});

test("privileged session or wrong lineage rejects without application work and destroys checkout", async () => {
  for (const failure of ["session", "marker"]) {
    const f = connectedNeon(); let closes = 0;
    if (failure === "session") f.state.session = { ...f.session, elevated: true };
    else f.state.marker = { ...f.marker, identity: "c".repeat(64) };
    await assert.rejects(qualificationProbe(qualificationFixture(), async () => ({}), () => ({
      connect: async () => f.client, end: async () => { closes++; },
    })), { message: "qualification-probe-unavailable" });
    assert.deepEqual(f.releases, [true]); assert.equal(closes, 1); await f.db.close();
  }
});

test("secret rejection closes pool once and performs no checkout inspection or fallback", async () => {
  let closes = 0; let attempts = 0; const f = connectedNeon();
  await assert.rejects(qualificationProbe(qualificationFixture(), async () => { throw new Error("PRIVATE_CANARY"); }, options => ({
    connect: async () => { attempts++; await (options.password as () => Promise<string>)(); return f.client; },
    end: async () => { closes++; },
  })), { message: "qualification-probe-unavailable" });
  assert.equal(attempts, 1); assert.equal(closes, 1); assert.deepEqual(f.calls, []); await f.db.close();
});

test("invalid provenance or expiry rejects before pool creation; close failure cannot report success", async () => {
  const c = qualificationFixture(); let pools = 0;
  await assert.rejects(qualificationProbe({ ...c }, async () => ({}), () => { pools++; throw new Error(); }));
  assert.equal(pools, 0);
  const f = connectedNeon();
  await assert.rejects(qualificationProbe(c, async () => ({}), () => ({
    connect: async () => f.client, end: async () => { throw new Error("PRIVATE_CANARY"); },
  })), { message: "qualification-probe-unavailable" });
  await f.db.close();
});
