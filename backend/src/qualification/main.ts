import { pathToFileURL } from "node:url";
import { main as closedMain } from "../http_main.js";
import { assertQualificationEnvironment, readQualificationConfig } from "./config.js";

/** Separate opt-in entry: liveness only; no ADC, secret, Firebase, DB, readiness or domain adapter at startup. */
export async function main(): Promise<void> {
  try {
    const c = readQualificationConfig(process.env.NOSPACE_QUALIFICATION_CONFIG);
    assertQualificationEnvironment(c, process.env);
    await closedMain();
  } catch { process.stderr.write("qualification-startup-unavailable\n"); process.exitCode = 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
