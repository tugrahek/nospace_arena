import { pathToFileURL } from "node:url";
import { GoogleAuth } from "google-auth-library";
import { applicationDefault, deleteApp, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { takeApiLimit } from "../api_limits.js";
import { configuredPort } from "../http_main.js";
import { closeStandaloneServer, createStandaloneServer } from "../http_transport.js";
import { assertStagingEnvironment, parseStagingConfig } from "./config.js";
import { composeStaging } from "./composition.js";
import { StagingDatabase } from "./connection.js";
import { stagingReadiness } from "./authority.js";
import { stagingKeys } from "./kms.js";
import { stagingEvent } from "./telemetry.js";

/** Attached identity only; credentials and project auto-discovery never select another staging backend. */
async function dependencies() {
  const raw = process.env.NOSPACE_STAGING_CONFIG;
  if (!raw || raw.length > 16384) throw new Error("staging-config-required");
  const c = parseStagingConfig(JSON.parse(raw));
  assertStagingEnvironment(c, process.env);
  const identity = new GoogleAuth(); const credentials = await identity.getCredentials();
  if (credentials.client_email !== c.runtimeServiceAccount) throw new Error("staging-workload-mismatch");
  const app = initializeApp({ projectId: c.projectId, credential: applicationDefault() }, "isolated-staging");
  const db = new StagingDatabase(c);
  const handler = composeStaging(c, db, getAuth(app), (p, b) => takeApiLimit(getFirestore(app), p, b), stagingKeys(c));
  return { db, handler, async close() { await db.close(); await deleteApp(app); } };
}
/** Separate image entry only. Fail closed at startup and after session expiry; never imports production providers. */
export async function main(): Promise<void> {
  let stop: (() => Promise<void>) | undefined; let stopping = false;
  const terminate = (failed: boolean): void => {
    if (stopping) return; stopping = true;
    const timer = setTimeout(() => process.exit(1), 8500);
    void (stop ? stop() : Promise.resolve()).then(() => {
      clearTimeout(timer); process.stdout.write(stagingEvent(failed ? "unavailable" : "stopped") + "\n");
      process.exit(failed ? 1 : 0);
    }, () => { process.stderr.write(stagingEvent("unavailable") + "\n"); process.exit(1); });
  };
  process.on("uncaughtException", () => terminate(true)); process.on("unhandledRejection", () => terminate(true));
  process.on("SIGTERM", () => terminate(false)); process.on("SIGINT", () => terminate(false));
  try {
    const d = await dependencies();
    const server = createStandaloneServer(async request => {
      const start = performance.now(); const result = await d.handler(request);
      process.stdout.write(stagingEvent("request", result.status, performance.now() - start) + "\n"); return result;
    }, undefined, () => stagingReadiness(d.db));
    stop = async () => { await closeStandaloneServer(server); await d.close(); };
    server.on("error", () => terminate(true));
    server.listen(configuredPort(process.env.PORT), "0.0.0.0", () => process.stdout.write(stagingEvent("startup") + "\n"));
  } catch { terminate(true); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
