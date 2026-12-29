import { readFileSync } from "node:fs";
import { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import type { PoolClient, PoolConfig } from "pg";
import { parseNeonConfig } from "../src/neon/config.js";
import { NeonDatabase } from "../src/neon/connection.js";
import { MARKER_QUERY, SESSION_QUERY, UNSAFE_FLAGS } from "../src/neon/session.js";

/** Synthetic metadata only; no endpoint is resolved and no PostgreSQL process is started. */
export function rawNeonConfig() {
  return { ...JSON.parse(readFileSync("ops/neon-config.example.json", "utf8")),
    deploymentIdentity: "a".repeat(64), sessionExpiresAt: new Date(Date.now() + 3600000).toISOString() };
}

export function neonFixture() {
  const config = parseNeonConfig(rawNeonConfig());
  const session: Record<string, unknown> = { db: config.database, role: config.user, login: config.user,
    postgres_version: config.postgresVersion, tls: true, can_login: true, read_only: true,
    ...Object.fromEntries(UNSAFE_FLAGS.map(flag => [flag, false])) };
  const marker: Record<string, unknown> = { identity: config.deploymentIdentity, project_id: "demo-nospace-wallet",
    environment: "test", mode: "diagnostic", schema_version: 1, lifecycle: 2 };
  return { config, session, marker };
}

export function connectedNeon() {
  const f = neonFixture(); const calls: string[] = []; const releases: boolean[] = [];
  // Trusted unit double only; neon_tls.test uses real loopback TLS handshakes and certificates.
  const transport = new TLSSocket(new Socket());
  Object.defineProperties(transport, { authorized: { value: true, writable: true },
    getProtocol: { value: () => "TLSv1.3", configurable: true },
    getPeerCertificate: { value: () => ({ subjectaltname: "DNS:" + f.config.host }), configurable: true } });
  let options: PoolConfig | undefined; let connects = 0; let closes = 0;
  const state = { session: f.session, marker: f.marker, count: 1 as number | null,
    queryFailure: "", connectionFailure: false, closeFailure: false,
    beforeQuery: (_text: string) => {}, beforeConnect: async () => {} };
  const client = { connection: { stream: transport }, query: async (q: string | { text: string; query_timeout?: number }) => {
    const text = typeof q === "string" ? q : q.text; calls.push(text); state.beforeQuery(text);
    if (text === state.queryFailure) throw Object.assign(new Error("PRIVATE_DRIVER_CANARY"), { code: "ECONNRESET" });
    return text === SESSION_QUERY ? { rows: [state.session], rowCount: state.count } :
      text === MARKER_QUERY ? { rows: [state.marker], rowCount: state.count } : { rows: [{ value: 1 }], rowCount: 1 };
  }, release: (broken = false) => { releases.push(broken); } } as unknown as PoolClient;
  const db = new NeonDatabase(f.config, async () => "synthetic-not-a-provider-secret", value => {
    options = value;
    return { connect: async () => {
      connects++; await state.beforeConnect(); if (state.connectionFailure) throw new Error("PRIVATE_CONNECTION_CANARY"); return client;
    }, end: async () => { closes++; transport.destroy(); if (state.closeFailure) throw new Error("PRIVATE_CLOSE_CANARY"); } };
  });
  return { ...f, db, client, calls, releases, state, options: () => options!, connects: () => connects, closes: () => closes };
}
