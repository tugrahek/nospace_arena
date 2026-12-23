import assert from "node:assert/strict";
import { test } from "node:test";
import { localIdentityFixture } from "./local_identity_fixtures.js";
import { id, principal, request } from "./identity_contract_fixtures.js";
import { prepareLazyEnrollment } from "../src/identity/lazy_enrollment.js";
import { LocalEnrollmentJournal } from "../src/identity/local/journal.js";
import { enrollLocalIdentity } from "../src/identity/local/enrollment.js";

test("fresh Node process after actual owned PostgreSQL restart retains enrollment and journal",
  { skip: !process.env.NOSPACE_IDENTITY_LOCAL_FIXTURE }, async t => {
    const f = await localIdentityFixture(t, true);
    const journal = new LocalEnrollmentJournal(f.makeDatabase("journal")), executor = f.makeDatabase("enroller");
    await t.test("anonymous UID exact replay retains original enrollment and execution outcome", async () => {
      const p = await principal("anonymous", "durable-guest");
      const prepared = await prepareLazyEnrollment(p, request(), journal);
      assert.equal(prepared.state, "already_enrolled"); assert.equal(prepared.receipt.enrollmentId, id(101));
      const result = await enrollLocalIdentity(p, id(1), executor);
      assert.equal(result.outcome, "enrolled"); assert.equal(result.enrollmentId, id(101));
      assert.equal((await f.admin.query("SELECT count(*)::text n FROM finance.accounts WHERE uid='durable-guest'")).rows[0].n, "1");
    });
    await t.test("UNKNOWN commit receipt survives process/server restart without another account", async () => {
      const result = await enrollLocalIdentity(await principal("google.com", "enrollment-unknown"), id(1), executor);
      assert.equal(result.outcome, "enrolled"); assert.equal(result.enrollmentId, id(521));
      assert.equal((await f.admin.query("SELECT count(*)::text n FROM identity_local.executions WHERE uid='enrollment-unknown'")).rows[0].n, "1");
    });
    await t.test("blocked ownership and previous guest journal remain blocked and durable", async () => {
      await assert.rejects(prepareLazyEnrollment(await principal("anonymous", "blocked-guest"), request(), journal), /ownership-unverified/u);
      assert.equal((await f.admin.query("SELECT count(*)::text n FROM identity_local.requests WHERE uid='blocked-guest'")).rows[0].n, "1");
      assert.equal((await f.admin.query("SELECT count(*)::text n FROM finance.accounts WHERE uid='blocked-guest'")).rows[0].n, "0");
    });
  });
