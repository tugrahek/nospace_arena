import { test } from "node:test";
import assert from "node:assert/strict";
import { publicationFixture, request } from "./staging_publication_fixtures.js";
import { publishEmptyStaging, renewStagingSession } from "../src/staging/publication.js";
import { stagingReadiness } from "../src/staging/authority.js";

test("actual runtime cannot mutate, enroll, publish, recover, update approval or elevate roles", async () => {
  const f = await publicationFixture(); const c = await f.connect(f.runtime);
  for (const sql of ["INSERT INTO finance.accounts(uid,enrollment) VALUES('rogue',repeat('a',64))", "UPDATE ops.staging_deployment SET synthetic_only=false",
    "SELECT ops.initialize_empty(repeat('a',64)::finance.opaque,repeat('b',64)::finance.opaque)",
    "SELECT finance.enroll('rogue',repeat('a',64)::finance.opaque)", "SET ROLE p1_owner", "SET ROLE p2_staging_publisher",
    "UPDATE ops.publication_approval SET source_evidence='{}'", "CREATE TABLE finance.rogue(id int)",
    "SELECT finance.recover_command('u','spend',repeat('a',64)::finance.opaque,repeat('b',64)::finance.opaque,repeat('c',64)::finance.opaque)"] ) {
    await assert.rejects(c.query(sql));
  }
  await c.end(); const p = await f.issuer(); await assert.rejects(p.query("UPDATE finance.accounts SET balance=1")); await p.end();
});
test("nonempty history rejects initialization and cannot be overwritten or relabeled as empty", async () => {
  const f = await publicationFixture(); await f.withAdmin(async a => { await a.query("INSERT INTO finance.tombstones VALUES(repeat('a',64))"); });
  const c = await f.issuer(); await assert.rejects(publishEmptyStaging(c, f.config, request()), /rejected/u); await c.end();
  await f.withAdmin(async a => {
    assert.equal((await a.query("SELECT count(*)::int n FROM finance.tombstones")).rows[0].n, 1);
    assert.equal((await a.query("SELECT count(*)::int n FROM finance.migration_stage")).rows[0].n, 0);
    assert.equal((await a.query("SELECT count(*)::int n FROM finance.accounts")).rows[0].n, 0);
  });
});
test("unknown source and post-approval schema spoofing stay closed", async () => {
  const f = await publicationFixture(); await f.withAdmin(async a => { await a.query("UPDATE ops.publication_approval SET source_evidence=jsonb_set(source_evidence,'{upstream}','\"unknown\"')"); });
  let c = await f.issuer(); await assert.rejects(publishEmptyStaging(c, f.config, request()), /rejected/u); await c.end();
  await f.withAdmin(async a => { await a.query("UPDATE ops.publication_approval SET source_evidence=jsonb_set(source_evidence,'{upstream}','\"verified-empty\"')"); await a.query("CREATE TABLE finance.hidden_history(id int)"); });
  c = await f.issuer(); await assert.rejects(publishEmptyStaging(c, f.config, request()), /rejected/u); await c.end();
});
test("an active concurrent session blocks the writer exclusion window without killing it", async () => {
  const f = await publicationFixture(); const other = await f.connect(f.runtime); const c = await f.issuer();
  await assert.rejects(publishEmptyStaging(c, f.config, request()), /rejected/u);
  assert.equal((await other.query("SELECT 1 n")).rows[0].n, 1); await c.end(); await other.end();
});
test("auditor failure rolls back actual account/catalog materialization and published receipt", async () => {
  const f = await publicationFixture();
  await f.withAdmin(async a => {
    await a.query("CREATE FUNCTION finance.reject_empty_audit() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN NEW.balance:=1;RETURN NEW;END$$");
    await a.query("REVOKE ALL ON FUNCTION finance.reject_empty_audit() FROM PUBLIC");
    await a.query("CREATE TRIGGER reject_empty_audit BEFORE INSERT ON finance.accounts FOR EACH ROW EXECUTE FUNCTION finance.reject_empty_audit()");
    await a.query("UPDATE ops.publication_approval SET schema_inventory=ops.publication_inventory()");
  });
  const c = await f.issuer(); await assert.rejects(publishEmptyStaging(c, f.config, request()), /rejected/u); await c.end();
  await f.withAdmin(async a => { for (const table of ["accounts", "catalogs", "migration_stage"]) {
    assert.equal((await a.query("SELECT count(*)::int n FROM finance." + table)).rows[0].n, 0);
  } });
});

test("an empty orphan partition cannot be reinterpreted as a pristine target", async () => {
  const f = await publicationFixture();
  await f.withAdmin(async a => { await a.query("SET ROLE p1_owner; CREATE TABLE finance.orphan_account PARTITION OF finance.accounts FOR VALUES IN ('orphan')"); });
  const c = await f.issuer();
  try { await assert.rejects(publishEmptyStaging(c, f.config, request()), /rejected/u); } finally { await c.end(); }
});

test("publisher direct write grants are denied even with a newly approved inventory", async () => {
  const f = await publicationFixture();
  await f.withAdmin(async a => {
    await a.query('GRANT UPDATE ON finance.accounts TO "' + f.publisher + '"');
    await a.query("UPDATE ops.publication_approval SET schema_inventory=ops.publication_inventory()");
  });
  const c = await f.issuer();
  try { await assert.rejects(publishEmptyStaging(c, f.config, request()), /rejected/u); } finally { await c.end(); }
});

test("an unknown effective writer blocks publication without silently revoking it", async () => {
  const f = await publicationFixture(); const who = "unknown_" + request().id.slice(0, 20);
  await f.withAdmin(async a => { await a.query('CREATE ROLE "' + who + '" LOGIN; GRANT p1_runtime TO "' + who + '"'); });
  const c = await f.issuer();
  try { await assert.rejects(publishEmptyStaging(c, f.config, request()), /rejected/u); }
  finally { await c.end(); await f.withAdmin(async a => { await a.query('ALTER ROLE "' + who + '" NOLOGIN'); }); }
});

type Fixture = Awaited<ReturnType<typeof publicationFixture>>;
async function setWriter(f: Fixture, who: string, depth: number, privilege = "table", set = true) {
  const leaf = "set_leaf_" + request().id.slice(0, 14); let parent = leaf;
  await f.withAdmin(async a => {
    await a.query('CREATE ROLE "' + leaf + '" NOLOGIN');
    const grant = privilege === "function" ? 'GRANT EXECUTE ON FUNCTION finance.enroll(text,finance.opaque)' :
      privilege === "schema" ? 'GRANT CREATE ON SCHEMA finance' :
      privilege === "owner" ? 'ALTER TABLE finance.tombstones OWNER' : 'GRANT UPDATE ON finance.accounts';
    await a.query(grant + ' TO "' + leaf + '"');
    for (let n = 1; n < depth; n++) {
      const middle = "set_mid_" + request().id.slice(0, 14); await a.query('CREATE ROLE "' + middle + '" NOLOGIN');
      await a.query('GRANT "' + parent + '" TO "' + middle + '" WITH INHERIT FALSE, SET TRUE'); parent = middle;
    }
    await a.query('GRANT "' + parent + '" TO "' + who + '" WITH INHERIT FALSE, SET ' + (set ? 'TRUE' : 'FALSE'));
    await a.query("UPDATE ops.publication_approval SET schema_inventory=ops.publication_inventory()");
  });
  return parent;
}
for (const depth of [1, 3]) for (const privilege of ["table", "function", "schema", "owner"]) {
  test(`runtime SET-only depth=${depth} privilege=${privilege} rejects publication and readiness`, async () => {
    const f = await publicationFixture(); await setWriter(f, f.runtime, depth, privilege);
    const p = await f.issuer(); try { await assert.rejects(publishEmptyStaging(p, f.config, request()), /rejected/u); } finally { await p.end(); }
    const reader = f.reader(); try { assert.equal(await stagingReadiness(reader), false); } finally { await reader.close(); }
  });
}
for (const principal of ["publisher", "unknown"]) test(`${principal} transitive SET-only writer rejects publication`, async () => {
  const f = await publicationFixture(); const who = principal === "publisher" ? f.publisher : "unknown_" + request().id.slice(0, 14);
  if (principal === "unknown") await f.withAdmin(async a => { await a.query('CREATE ROLE "' + who + '" LOGIN'); });
  await setWriter(f, who, 3);
  const p = await f.issuer(); try { await assert.rejects(publishEmptyStaging(p, f.config, request()), /rejected/u); }
  finally { await p.end(); if (principal === "unknown") await f.withAdmin(async a => { await a.query('ALTER ROLE "' + who + '" NOLOGIN'); }); }
});
test("SET FALSE membership remains safe; adding SET authority invalidates existing readiness", async () => {
  const f = await publicationFixture(); const parent = await setWriter(f, f.runtime, 3, "table", false);
  const p = await f.issuer(); try { await publishEmptyStaging(p, f.config, request()); } finally { await p.end(); }
  let reader = f.reader(); assert.equal(await stagingReadiness(reader), true); await reader.close();
  await f.withAdmin(async a => { await a.query('GRANT "' + parent + '" TO "' + f.runtime + '" WITH INHERIT FALSE, SET TRUE'); });
  reader = f.reader(); assert.equal(await stagingReadiness(reader), false); await reader.close();
});

test("ADMIN membership cannot be used to regrant a denied SET path", async () => {
  const f = await publicationFixture(); const parent = await setWriter(f, f.runtime, 2, "table", false);
  await f.withAdmin(async a => { await a.query('GRANT "' + parent + '" TO "' + f.runtime + '" WITH ADMIN TRUE, INHERIT FALSE, SET FALSE'); });
  const p = await f.issuer();
  try { await assert.rejects(publishEmptyStaging(p, f.config, request()), /rejected/u); }
  finally {
    await p.end();
    await f.withAdmin(async a => {
      await a.query('REVOKE "' + parent + '" FROM "' + f.runtime + '"');
      assert.equal((await a.query("SELECT ops.reader_isolated($1::name) ok", [f.runtime])).rows[0].ok, true);
    });
  }
});

type GrantPath = "direct" | "inherit" | "inherit-chain" | "set" | "set-chain" | "set-inherit" | "public";
const grantPaths: GrantPath[] = ["direct", "inherit", "inherit-chain", "set", "set-chain", "set-inherit", "public"];
/** Exercise PostgreSQL's effective privilege queries, without changing owner-assigned grants. */
async function grantPath(f: Fixture, who: string, path: GrantPath, privilege: string, target: string) {
  let grantee = path === "public" ? "PUBLIC" : '"' + who + '"';
  await f.withAdmin(async a => {
    if (path !== "direct" && path !== "public") {
      const leaf = "acl_leaf_" + request().id.slice(0, 14); let parent = leaf;
      await a.query('CREATE ROLE "' + leaf + '" NOLOGIN'); grantee = '"' + leaf + '"';
      const depth = path.endsWith("chain") ? 3 : path === "set-inherit" ? 2 : 1;
      for (let n = 1; n < depth; n++) {
        const middle = "acl_mid_" + request().id.slice(0, 14); await a.query('CREATE ROLE "' + middle + '" NOLOGIN');
        await a.query('GRANT "' + parent + '" TO "' + middle + '" WITH ' +
          (path.startsWith("inherit") || path === "set-inherit" ? "INHERIT TRUE, SET FALSE" : "INHERIT FALSE, SET TRUE"));
        parent = middle;
      }
      await a.query('GRANT "' + parent + '" TO "' + who + '" WITH ' +
        (path.startsWith("inherit") ? "INHERIT TRUE, SET FALSE" : "INHERIT FALSE, SET TRUE"));
    }
    await a.query(`GRANT USAGE ON SCHEMA finance TO ${grantee}`);
    await a.query(`GRANT ${privilege} ON ${target} TO ${grantee}`);
    await a.query("UPDATE ops.publication_approval SET schema_inventory=ops.publication_inventory()");
  });
  return grantee;
}
async function expectNotReady(f: Fixture) {
  const reader = f.reader(); try { assert.equal(await stagingReadiness(reader), false); } finally { await reader.close(); }
}
async function verifyColumnAuthority(f: Fixture, who: string, privilege: string, target: string) {
  if (target !== "finance.accounts" || !/^(INSERT|UPDATE)\(/u.test(privilege)) return;
  const kind = privilege.split("(")[0]!;
  const relation = await f.withAdmin(async a => (await a.query("SELECT 'finance.accounts'::regclass::oid rel")).rows[0].rel);
  const c = await f.connect(who);
  try {
    const roles = await c.query("SELECT rolname FROM pg_roles WHERE (rolname=current_user OR pg_has_role(current_user,oid,'SET')) AND has_any_column_privilege(oid,$1::oid,$2) ORDER BY oid DESC", [relation, kind]);
    assert.ok(roles.rows[0]); await c.query('SET ROLE "' + roles.rows[0].rolname + '"');
    const acl = await c.query("SELECT has_table_privilege(current_user,'finance.accounts',$1) whole,has_any_column_privilege(current_user,'finance.accounts',$1) col", [kind]);
    assert.equal(acl.rows[0].whole, false); assert.equal(acl.rows[0].col, true);
    // PostgreSQL checks actual DML authority; WHERE false preserves the pristine fixture.
    await c.query(kind === "INSERT" ? "INSERT INTO finance.accounts(uid,enrollment) SELECT 'probe',repeat('a',64)::finance.opaque WHERE false" :
      "UPDATE finance.accounts SET balance=0 WHERE false");
  } finally { await c.end(); }
}
/** A closed client can briefly remain in pg_stat_activity; drain only before the one publication attempt. */
async function cleanPublisher(f: Fixture) {
  const p = await f.issuer(); const deadline = Date.now() + 5000;
  try {
    while ((await p.query("SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()")).rows[0].n !== 0) {
      assert.ok(Date.now() < deadline, "fixture-session-close-timeout");
      await new Promise<void>(done => setTimeout(done, 10));
    }
    return p;
  } catch (error) { await p.end(); throw error; }
}
/** Test admission on a pristine target, then test drift against a genuinely published target. */
async function rejectMutation(f: Fixture, who: string, path: GrantPath, privilege: string, target: string) {
  const grantee = await grantPath(f, who, path, privilege, target);
  await verifyColumnAuthority(f, who, privilege, target);
  await f.withAdmin(async a => {
    const check = who === f.runtime ? "ops.reader_isolated($1::name)" : who === f.publisher ?
      "ops.publisher_isolated($1::name)" : "ops.role_isolated($1::name,ARRAY[]::regprocedure[])";
    assert.equal((await a.query("SELECT " + check + " ok", [who])).rows[0].ok, false);
  });
  let p = await f.issuer();
  try { await assert.rejects(publishEmptyStaging(p, f.config, request()), /rejected/u); } finally { await p.end(); }
  await f.withAdmin(async a => {
    assert.equal((await a.query("SELECT count(*)::int n FROM finance.accounts")).rows[0].n, 0);
    assert.equal((await a.query("SELECT count(*)::int n FROM finance.migration_stage")).rows[0].n, 0);
    await a.query(`REVOKE ${privilege} ON ${target} FROM ${grantee}`);
    await a.query("UPDATE ops.publication_approval SET schema_inventory=ops.publication_inventory()");
  });
  const r = request(); p = await cleanPublisher(f); try { await publishEmptyStaging(p, f.config, r); } finally { await p.end(); }
  const clean = f.reader(); try { assert.equal(await stagingReadiness(clean), true); } finally { await clean.close(); }
  await f.withAdmin(async a => { await a.query(`GRANT ${privilege} ON ${target} TO ${grantee}`); });
  await expectNotReady(f);
  p = await f.issuer();
  try { await assert.rejects(renewStagingSession(p, f.config, f.config, { id: request().id, token: r.token }), /rejected/u); }
  finally { await p.end(); }
  await f.withAdmin(async a => {
    assert.equal((await a.query("SELECT count(*)::int n FROM finance.migration_stage")).rows[0].n, 1);
    assert.equal((await a.query("SELECT count(*)::int n FROM ops.publication_sessions")).rows[0].n, 1);
    // PUBLIC grants must not poison later databases in this shared, newly owned cluster.
    if (path === "public") await a.query(`REVOKE ${privilege} ON ${target} FROM PUBLIC`);
  });
}
for (const privilege of ["INSERT(uid,enrollment)", "UPDATE(balance)"]) for (const path of grantPaths) {
  for (const principal of ["runtime", "publisher", "unknown"] as const) {
    test(`column ${privilege} ${path} ${principal} rejects pristine publication and published readiness`, async () => {
      const f = await publicationFixture(); const who = principal === "unknown" ? "acl_login_" + request().id.slice(0, 14) : f[principal];
      if (principal === "unknown") await f.withAdmin(async a => { await a.query('CREATE ROLE "' + who + '" LOGIN'); });
      try { await rejectMutation(f, who, path, privilege, "finance.accounts"); }
      finally { if (principal === "unknown") await f.withAdmin(async a => { await a.query('ALTER ROLE "' + who + '" NOLOGIN'); }); }
    });
  }
}
for (const privilege of ["INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", "MAINTAIN", "REFERENCES(uid)"]) {
  for (const path of grantPaths) test(`relation ${privilege} ${path} rejects publication and readiness`, async () => {
    const f = await publicationFixture(); await rejectMutation(f, f.runtime, path, privilege, "finance.accounts");
  });
}

for (const path of grantPaths) test(`legitimate table and column SELECT via ${path} preserves publication and readiness`, async () => {
  const f = await publicationFixture(); const who = "read_login_" + request().id.slice(0, 14);
  await f.withAdmin(async a => { await a.query('CREATE ROLE "' + who + '" LOGIN; GRANT USAGE ON SCHEMA finance TO "' + who + '"'); });
  try {
    await grantPath(f, who, path, "SELECT(uid,balance)", "finance.accounts");
    await grantPath(f, who, path, "SELECT", "finance.catalogs");
    await f.withAdmin(async a => {
      assert.equal((await a.query("SELECT ops.role_isolated($1::name,ARRAY[]::regprocedure[]) ok", [who])).rows[0].ok, true);
    });
    const p = await cleanPublisher(f); try { await publishEmptyStaging(p, f.config, request()); } finally { await p.end(); }
    const reader = f.reader(); try { assert.equal(await stagingReadiness(reader), true); } finally { await reader.close(); }
    const c = await f.connect(who);
    try {
      if (path.startsWith("set")) {
        const roles = await c.query("SELECT rolname FROM pg_roles WHERE rolname LIKE 'acl_%' AND pg_has_role(current_user,oid,'SET') AND has_any_column_privilege(oid,'finance.accounts','SELECT') ORDER BY oid DESC");
        assert.ok(roles.rows[0]); await c.query('SET ROLE "' + roles.rows[0].rolname + '"');
      }
      assert.equal((await c.query("SELECT uid,balance FROM finance.accounts")).rowCount, 1);
    } finally { await c.end(); }
  } finally { await f.withAdmin(async a => { await a.query('ALTER ROLE "' + who + '" NOLOGIN'); }); }
});

for (const privilege of ["USAGE", "UPDATE"]) for (const path of ["direct", "inherit-chain", "set-chain", "public"] as const) {
  test(`sequence ${privilege} ${path} rejects publication and readiness`, async () => {
    const f = await publicationFixture(); await f.withAdmin(async a => { await a.query("CREATE SEQUENCE public.writer_probe"); });
    await rejectMutation(f, f.runtime, path, privilege, "SEQUENCE public.writer_probe");
  });
}
for (const [privilege, target, create] of [
  ["UPDATE(synthetic_only)", "ops.staging_deployment", "SELECT 1"],
  ["INSERT(id)", "public.writer_probe", "CREATE TABLE public.writer_probe(id int)"],
  ["UPDATE(balance)", "public.writer_probe", "CREATE VIEW public.writer_probe AS SELECT uid,balance FROM finance.accounts"],
]) test(`column authority on ${target} ${privilege} is rejected across the full schema surface`, async () => {
  const f = await publicationFixture(); await f.withAdmin(async a => { await a.query(create!); });
  await rejectMutation(f, f.runtime, "set-inherit", privilege!, target!);
});

test("partition column ACL drift closes readiness even though partition creation is expected", async () => {
  const f = await publicationFixture(); const p = await cleanPublisher(f);
  try { await publishEmptyStaging(p, f.config, request()); } finally { await p.end(); }
  const clean = f.reader(); try { assert.equal(await stagingReadiness(clean), true); } finally { await clean.close(); }
  let partition = "";
  await f.withAdmin(async a => {
    partition = (await a.query("SELECT inhrelid::regclass::text rel FROM pg_inherits WHERE inhparent='finance.accounts'::regclass")).rows[0].rel;
    assert.ok(partition);
  });
  await grantPath(f, f.runtime, "set-chain", "UPDATE(balance)", partition); await expectNotReady(f);
});

for (const role of ["pg_write_server_files", "pg_execute_server_program", "pg_read_server_files", "pg_signal_backend", "pg_checkpoint"]) {
  test(`inherited-only ${role} authority fails closed without SET authority`, async () => {
    const f = await publicationFixture();
    await f.withAdmin(async a => { await a.query('GRANT ' + role + ' TO "' + f.runtime + '" WITH INHERIT TRUE, SET FALSE'); });
    try {
      const p = await f.issuer(); try { await assert.rejects(publishEmptyStaging(p, f.config, request()), /rejected/u); } finally { await p.end(); }
    } finally { await f.withAdmin(async a => { await a.query('REVOKE ' + role + ' FROM "' + f.runtime + '"'); }); }
  });
}
for (const kind of ["TABLES", "SEQUENCES", "FUNCTIONS"]) test(`unsafe ${kind} default ACLs are rejected before materialization`, async () => {
  const f = await publicationFixture(); const privilege = kind === "TABLES" ? "INSERT" : kind === "SEQUENCES" ? "USAGE" : "EXECUTE";
  await f.withAdmin(async a => {
    await a.query(`ALTER DEFAULT PRIVILEGES FOR ROLE p1_owner IN SCHEMA finance GRANT ${privilege} ON ${kind} TO "${f.runtime}"`);
    await a.query("UPDATE ops.publication_approval SET schema_inventory=ops.publication_inventory()");
  });
  const p = await f.issuer(); try { await assert.rejects(publishEmptyStaging(p, f.config, request()), /rejected/u); } finally { await p.end(); }
});

test("revoked owner privileges cannot hide implicit regrant authority", async () => {
  const f = await publicationFixture();
  await f.withAdmin(async a => {
    await a.query('ALTER TABLE finance.tombstones OWNER TO "' + f.runtime + '"');
    await a.query('REVOKE ALL ON finance.tombstones FROM "' + f.runtime + '"');
    assert.equal((await a.query("SELECT has_table_privilege($1,'finance.tombstones','INSERT,UPDATE,DELETE,TRUNCATE') ok", [f.runtime])).rows[0].ok, false);
    await a.query("UPDATE ops.publication_approval SET schema_inventory=ops.publication_inventory()");
  });
  const p = await f.issuer(); try { await assert.rejects(publishEmptyStaging(p, f.config, request()), /rejected/u); } finally { await p.end(); }
});

test("parameter ALTER SYSTEM grant is elevated authority despite read-only relation ACLs", async () => {
  const f = await publicationFixture();
  await f.withAdmin(async a => { await a.query('GRANT ALTER SYSTEM ON PARAMETER session_replication_role TO "' + f.runtime + '"'); });
  try {
    const p = await f.issuer(); try { await assert.rejects(publishEmptyStaging(p, f.config, request()), /rejected/u); } finally { await p.end(); }
  } finally { await f.withAdmin(async a => { await a.query('REVOKE ALTER SYSTEM ON PARAMETER session_replication_role FROM "' + f.runtime + '"'); }); }
});

test("read-only sequence and default SELECT grants preserve legitimate readiness", async () => {
  const f = await publicationFixture();
  await f.withAdmin(async a => {
    await a.query('CREATE SEQUENCE public.reader_probe; GRANT SELECT ON SEQUENCE public.reader_probe TO "' + f.runtime + '"');
    await a.query('ALTER DEFAULT PRIVILEGES FOR ROLE p1_owner IN SCHEMA finance GRANT SELECT ON TABLES TO "' + f.runtime + '"');
    await a.query("UPDATE ops.publication_approval SET schema_inventory=ops.publication_inventory()");
  });
  const p = await cleanPublisher(f); try { await publishEmptyStaging(p, f.config, request()); } finally { await p.end(); }
  const reader = f.reader(); try { assert.equal(await stagingReadiness(reader), true); } finally { await reader.close(); }
  const c = await f.connect(f.runtime);
  try {
    await c.query("SELECT last_value FROM public.reader_probe");
    await assert.rejects(c.query("SELECT nextval('public.reader_probe')"));
    await assert.rejects(c.query("SELECT ops.role_isolated(current_user::name,ARRAY[]::regprocedure[])"));
    await assert.rejects(c.query("SELECT ops.publisher_isolated(current_user::name)"));
  } finally { await c.end(); }
});

test("mutation grant options are rejected and column ACLs participate in the approved inventory", async () => {
  const f = await publicationFixture();
  await f.withAdmin(async a => {
    const before = (await a.query("SELECT ops.publication_inventory() i")).rows[0].i;
    await a.query('GRANT UPDATE(wallet_version) ON finance.accounts TO "' + f.runtime + '" WITH GRANT OPTION');
    assert.notDeepEqual((await a.query("SELECT ops.publication_inventory() i")).rows[0].i, before);
    assert.equal((await a.query("SELECT ops.reader_isolated($1::name) ok", [f.runtime])).rows[0].ok, false);
    await a.query("UPDATE ops.publication_approval SET schema_inventory=ops.publication_inventory()");
  });
  const p = await f.issuer(); try { await assert.rejects(publishEmptyStaging(p, f.config, request()), /rejected/u); } finally { await p.end(); }
});

for (const published of [false, true]) test(`missing allowlist signature never hides mutation authority published=${published}`, async () => {
  const f = await publicationFixture();
  if (published) {
    const p = await cleanPublisher(f); try { await publishEmptyStaging(p, f.config, request()); } finally { await p.end(); }
    const reader = f.reader(); try { assert.equal(await stagingReadiness(reader), true); } finally { await reader.close(); }
  }
  await f.withAdmin(async a => {
    await a.query("DROP FUNCTION ops.publication_outcome(finance.opaque,finance.opaque)");
    await a.query('GRANT EXECUTE ON FUNCTION finance.enroll(text,finance.opaque) TO "' + f.publisher + '"');
    assert.equal((await a.query("SELECT ops.publisher_isolated($1::name) ok", [f.publisher])).rows[0].ok, false);
    await a.query("UPDATE ops.publication_approval SET schema_inventory=ops.publication_inventory()");
  });
  if (published) await expectNotReady(f);
  else {
    const p = await f.issuer(); try { await assert.rejects(publishEmptyStaging(p, f.config, request()), /rejected/u); } finally { await p.end(); }
  }
});
