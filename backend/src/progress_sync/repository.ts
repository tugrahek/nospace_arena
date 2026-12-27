import { Pool } from "pg";
import type { PoolClient, PoolConfig } from "pg";
import { metrics, transaction } from "../relational/connection.js";
import { ProgressSyncError, projection } from "./contracts.js";
import type { ProgressProjection, Stars } from "./contracts.js";
import { assertProgressPrincipal } from "./identity.js";
import type { ProgressPrincipal } from "./identity.js";

export interface LocalProgressConfig {
  readonly host: "127.0.0.1"; readonly port: number; readonly database: string; readonly identity: string;
}

/** New owned local fixtures only. This is not a Neon/provider writer or production composition. */
export class LocalProgressRepository {
  readonly #pool: Pool;
  readonly #identity: string;
  constructor(config: LocalProgressConfig, factory = (options: PoolConfig) => new Pool(options)) {
    if (config.host !== "127.0.0.1" || !/^p2_staging_c3local_[a-f0-9]+$/u.test(config.database) ||
        !/^[a-f0-9]{64}$/u.test(config.identity) || !Number.isSafeInteger(config.port) || config.port < 1024 || config.port > 65535) {
      throw new ProgressSyncError("unavailable");
    }
    this.#identity = config.identity;
    this.#pool = factory({ host: config.host, port: config.port, database: config.database, user: "p5_progress_app",
      max: 2, connectionTimeoutMillis: 1000, idleTimeoutMillis: 1000, query_timeout: 30000,
      application_name: "nospace-local-progress-only" });
  }
  async close(): Promise<void> { await this.#pool.end(); }

  /** Reuses unchanged bounded SERIALIZABLE/UNKNOWN handling; no automatic callback retry. */
  async exchange(principal: ProgressPrincipal, operation: "preview" | "merge", stars: Stars): Promise<ProgressProjection> {
    assertProgressPrincipal(principal);
    const copied = JSON.stringify(stars);
    try {
      return await transaction({ connect: () => this.connect() }, metrics(), async client => {
        assertProgressPrincipal(principal);
        const r = await client.query("SELECT progress_sync.exchange($1,$2,$3::jsonb,1) value", [principal.uid, operation, copied]);
        assertProgressPrincipal(principal);
        return projection(r.rows[0]?.value, principal.uid);
      }, operation === "preview");
    } catch { throw new ProgressSyncError("unavailable"); }
  }

  private async connect(): Promise<PoolClient> {
    const client = await this.#pool.connect();
    try {
      const result = await client.query("SELECT progress_sync.runtime_guard($1) ok", [this.#identity]);
      if (result.rows[0]?.ok !== true) throw new ProgressSyncError("unavailable");
      return client;
    } catch { client.release(true); throw new ProgressSyncError("unavailable"); }
  }
}
