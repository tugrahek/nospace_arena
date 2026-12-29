import { performance } from "node:perf_hooks";
import { Pool } from "pg";
import type { PoolClient, PoolConfig } from "pg";
import type { FinancialSession } from "../relational/connection.js";
import { TransactionFault } from "../relational/contracts.js";
import type { Metrics } from "../relational/contracts.js";
import { assertNeonConfig, NEON_LIMITS } from "./config.js";
import type { NeonConfig } from "./config.js";
import { MARKER_QUERY, SESSION_QUERY, validateNeonMarker, validateNeonSession } from "./session.js";
import { validateNeonTransport } from "./transport.js";

export interface NeonPool { connect(): Promise<PoolClient>; end(): Promise<void> }
export type NeonPoolFactory = (options: PoolConfig) => NeonPool;
export type NeonPassword = () => Promise<string>;
const createPool: NeonPoolFactory = options => {
  const pool = new Pool(options);
  pool.on("error", () => { /* Driver data and credentials never cross the boundary. */ });
  pool.on("connect", client => client.on("error", () => { /* Pending operations classify loss; no retry. */ }));
  return pool;
};

/** Direct TLS qualification only. No FinancialSession deployment identity, API composition or activation entry. */
export class NeonDatabase implements Pick<FinancialSession, "connect" | "close"> {
  readonly #pool: NeonPool;
  #closed = false;
  #closing: Promise<void> | undefined;

  constructor(readonly config: Readonly<NeonConfig>, password: NeonPassword, factory: NeonPoolFactory = createPool) {
    try {
      assertNeonConfig(config);
      if (typeof password !== "function") throw new Error("password-provider-required");
      this.#pool = factory({ host: config.host, port: NEON_LIMITS.port, database: config.database, user: config.user,
        password: async () => { const value = await password(); if (typeof value !== "string" || !value.trim()) throw new Error("credential-unavailable"); return value; },
        ssl: { rejectUnauthorized: true, minVersion: "TLSv1.2", servername: config.host }, sslnegotiation: "postgres", enableChannelBinding: true,
        options: "-c default_transaction_read_only=on -c search_path=pg_catalog -c statement_timeout=5000",
        application_name: "nospace-neon-isolated-qualification",
        max: NEON_LIMITS.poolSize, connectionTimeoutMillis: NEON_LIMITS.poolMs, idleTimeoutMillis: NEON_LIMITS.idleMs,
        query_timeout: NEON_LIMITS.queryMs });
    } catch { throw new TransactionFault("aborted", "unavailable"); }
  }

  /** Revalidate the exact checkout before every shared transaction; reject expired, closed or privileged sessions. */
  async connect(m: Metrics): Promise<PoolClient> {
    let client: PoolClient | undefined;
    const start = performance.now();
    try {
      this.assertOpen();
      try { client = await this.#pool.connect(); } finally { m.poolWaitMs += performance.now() - start; }
      this.assertOpen();
      const socket = validateNeonTransport(this.config.host, client);
      const end = start + NEON_LIMITS.inspectionMs;
      const query = async (text: string) => {
        this.assertOpen(); const left = Math.ceil(end - performance.now());
        if (left <= 0) throw new Error("inspection-timeout");
        const options = { text, query_timeout: left };
        const result = await client!.query(options); this.assertOpen();
        validateNeonTransport(this.config.host, client!, socket); return result;
      };
      const session = await query(SESSION_QUERY); validateNeonSession(this.config, session.rows, session.rowCount);
      const marker = await query(MARKER_QUERY); validateNeonMarker(this.config, marker.rows, marker.rowCount);
      return client;
    } catch {
      try { client?.release(true); } catch { /* Disposal failure grants neither reuse nor retry. */ }
      throw new TransactionFault("aborted", "unavailable");
    }
  }

  /** Drain once; pending checkouts are rejected and destroyed, while in-flight transactions retain normal disposal. */
  close(): Promise<void> {
    this.#closed = true;
    this.#closing ??= Promise.resolve().then(() => this.#pool.end()).catch(() => { throw new TransactionFault("aborted", "unavailable"); });
    return this.#closing;
  }

  private assertOpen(): void {
    assertNeonConfig(this.config); if (this.#closed) throw new Error("neon-session-unavailable");
  }
}
