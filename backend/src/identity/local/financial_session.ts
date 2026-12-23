import { Pool } from "pg";
import type { PoolClient, PoolConfig } from "pg";
import type { FinancialSession } from "../../relational/connection.js";
import type { Metrics } from "../../relational/contracts.js";
import { TransactionFault } from "../../relational/contracts.js";
import { AuthenticationError } from "../../auth.js";
import { assertVerifiedIdentity } from "../verified_principal.js";
import type { VerifiedIdentityPrincipal } from "../verified_principal.js";
import type { LocalEnrollmentResult } from "./enrollment.js";
import { parseLocalIdentityConfig } from "./config.js";
import { admitPurchaseSession } from "./purchase_admission.js";

export interface LocalPurchaseActor { readonly uid: string; readonly scope: "isolated-local-purchase" }
const issued = new WeakMap<object, LocalFinancialSession>();

/** Checks object provenance, original Firebase evidence and exact guarded database binding. */
export function assertLocalPurchaseActor(db: FinancialSession, actor: LocalPurchaseActor): void {
  if (!actor || issued.get(actor) !== db) throw new AuthenticationError();
  (db as LocalFinancialSession).assertCurrent();
}

/** Owned-local profile only. Not accepted by Google-only routes or the production composition. */
export class LocalFinancialSession implements FinancialSession {
  readonly deployment;
  readonly actor: Readonly<LocalPurchaseActor>;
  readonly #pool: Pool;
  readonly #owner: Readonly<LocalEnrollmentResult>;
  #closed = false;
  #closing: Promise<void> | undefined;
  constructor(input: unknown, private readonly identity: VerifiedIdentityPrincipal, owner: LocalEnrollmentResult,
    factory: (options: PoolConfig) => Pool = options => new Pool(options)) {
    const c = parseLocalIdentityConfig(input); assertVerifiedIdentity(identity);
    if (owner.uid !== identity.uid || ![owner.gameAccountId,owner.enrollmentId,owner.ownershipRevision].every(x => /^[a-f0-9]{64}$/u.test(x)))
      throw new AuthenticationError();
    this.#owner = Object.freeze({ ...owner });
    this.deployment = Object.freeze({ host: c.host, port: c.port, database: c.database, identity: c.identity,
      projectId: c.projectId, lifecycle: 2 as const, user: "p3_purchase_app" });
    this.actor = Object.freeze({ uid: identity.uid, scope: "isolated-local-purchase" }); issued.set(this.actor,this);
    this.#pool = factory({ host: c.host, port: c.port, database: c.database, user: "p3_purchase_app", max: 4,
      connectionTimeoutMillis: 1000, idleTimeoutMillis: 1000, query_timeout: 1000,
      application_name: "nospace-isolated-guest-purchases" });
    this.#pool.on("error", () => {}); this.#pool.on("connect", c => c.on("error", () => {}));
  }
  /** Closing or expired evidence prevents late callbacks and reuse after identity changes. */
  assertCurrent(): void {
    assertVerifiedIdentity(this.identity); if (this.#closed) throw new AuthenticationError();
  }
  async connect(m: Metrics): Promise<PoolClient> {
    this.assertCurrent(); const start = performance.now(), c = await this.#pool.connect();
    m.poolWaitMs += performance.now() - start;
    try { this.assertCurrent(); await admitPurchaseSession(c,this.deployment.database,this.deployment.identity); return this.guarded(c); }
    catch { c.release(true); throw new TransactionFault("aborted","unavailable"); }
  }
  private guarded(c: PoolClient): PoolClient {
    let readOnly = false;
    return new Proxy(c,{ get: (target,key) => {
      if (key !== "query") { const v = Reflect.get(target,key); return typeof v === "function" ? v.bind(target) : v; }
      return async (query: string | { text: string }, values?: unknown[]) => {
        const text = typeof query === "string" ? query : query.text;
        if (text !== "ROLLBACK") this.assertCurrent();
        if (text.startsWith("BEGIN ")) readOnly = text.includes("READ ONLY");
        const result = await target.query(query as string,values);
        if (text.startsWith("SET LOCAL statement_timeout")) {
          const o = this.#owner;
          const guard = { text: "SELECT identity_local.purchase_guard($1,$2,$3,$4,$5,$6)",
            values: [o.uid,o.gameAccountId,o.enrollmentId,o.ownershipRevision,this.deployment.identity,!readOnly], query_timeout: 1000 };
          await target.query(guard);
          this.assertCurrent();
        }
        return result;
      };
    } });
  }
  /** Explicit session invalidation; no automatic identity switching or resurrection. */
  close(): Promise<void> { this.#closed = true; return this.#closing ??= this.#pool.end(); }
}
