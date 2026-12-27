import { NeonDatabase } from "../neon/connection.js";
import type { NeonPoolFactory } from "../neon/connection.js";
import { metrics } from "../relational/connection.js";
import { assertQualificationConfig } from "./config.js";
import type { QualificationConfig } from "./config.js";
import { qualificationPassword } from "./secret.js";
import type { SecretTransport } from "./secret.js";

/** Explicit operator primitive only, never an HTTP route/startup/poll: inspect one checkout and close its pool. */
export async function qualificationProbe(c: QualificationConfig, send: SecretTransport, factory?: NeonPoolFactory): Promise<void> {
  let db: NeonDatabase | undefined;
  try {
    assertQualificationConfig(c);
    db = new NeonDatabase(c.neon, qualificationPassword(c, send), factory);
    const client = await db.connect(metrics());
    client.release(); // Existing session and lineage checks only; no application query or mutation.
  } catch { throw new Error("qualification-probe-unavailable"); }
  finally { try { await db?.close(); } catch { throw new Error("qualification-probe-unavailable"); } }
}
