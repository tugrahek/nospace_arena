import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { resolve, dirname, basename } from "node:path";
import type { TestContext } from "node:test";
import { Pool } from "pg";
import { qualificationBootstrap } from "../src/qualification/bootstrap.js";
import { parseQualificationConfig } from "../src/qualification/config.js";
import { a3Config } from "./qualification_a3_fixtures.js";
import { NeonDatabase } from "../src/neon/connection.js";

/** New loopback-only cluster owned by this A3 run; never reads or connects to a historical/financial fixture. */
export async function qualificationLocalFixture(t: TestContext) {
  const file = process.env.NOSPACE_QUALIFICATION_LOCAL_FIXTURE; assert.ok(file, "Explicit local fixture descriptor required");
  const input = JSON.parse(readFileSync(file, "utf8")); const directory = realpathSync(input.directory);
  assert.equal(input.kind, "owned-qualification-bootstrap-local-v1"); assert.equal(input.host, "127.0.0.1");
  assert.equal(dirname(directory), realpathSync(resolve("..", ".godot/step42-a3-20261228-01")));
  assert.match(basename(directory), /^postgres(?:-run[0-9]{2})?$/u);
  assert.equal(readFileSync(resolve(directory, "fixture-owner.txt"), "utf8"), input.owner);
  assert.ok(Number.isInteger(input.port) && input.port >= 1024 && input.port <= 65535);
  const ca = readFileSync(resolve(directory, "server.crt"));
  const options = { host: "127.0.0.1", port: input.port, max: 1, connectionTimeoutMillis: 1000, query_timeout: 5000,
    ssl: { rejectUnauthorized: true, minVersion: "TLSv1.2" as const, ca, servername: input.tlsHost } };
  const control = new Pool({ ...options, database: "postgres", user: "postgres" }); t.after(() => control.end());
  assert.equal(realpathSync((await control.query("SHOW data_directory")).rows[0].data_directory), realpathSync(resolve(directory, "data")));
  await control.query("CREATE ROLE qual_local_owner LOGIN CREATEDB CREATEROLE");
  const owner = new Pool({ ...options, database: "postgres", user: "qual_local_owner" }); t.after(() => owner.end());
  const version = Number((await control.query("SHOW server_version_num")).rows[0].server_version_num);
  const base = a3Config(); const config = parseQualificationConfig({ ...base, neon: { ...base.neon, postgresVersion: version } });
  const bootstrap = qualificationBootstrap(config); await owner.query(bootstrap.createDatabaseSql);
  const admin = new Pool({ ...options, database: config.neon.database, user: "qual_local_owner" }); t.after(() => admin.end());
  const inspect = new Pool({ ...options, database: config.neon.database, user: "postgres" }); t.after(() => inspect.end());
  const direct = (password: string) => new Pool({ ...options, database: config.neon.database, user: config.neon.user, password });
  const db = new NeonDatabase(config.neon, async () => "SYNTHETIC_LOCAL_FINAL_42!", value => {
    const pool = new Pool({ ...value, host: "127.0.0.1", port: input.port, ssl: { ...(value.ssl as object), ca } });
    pool.on("error", () => {}); return pool;
  });
  t.after(() => db.close()); return { admin, control, owner, inspect, db, direct, config, bootstrap };
}
