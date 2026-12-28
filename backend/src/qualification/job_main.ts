import { pathToFileURL } from "node:url";
import { readQualificationConfig } from "./config.js";
import { armQualificationJobDeadline, createQualificationJobAttempt } from "./job.js";

/** Explicit Job entry only: one read-only probe, fixed failure, bounded process, no server or automatic retry. */
export async function main(): Promise<void> {
  const stop = () => { process.stderr.write("qualification-job-unavailable\n"); process.exit(1); };
  const cancelDeadline = armQualificationJobDeadline(stop);
  process.once("SIGTERM", stop);
  try {
    const c = readQualificationConfig(process.env.NOSPACE_QUALIFICATION_CONFIG);
    const result = await createQualificationJobAttempt(c, process.env)();
    process.stdout.write(JSON.stringify(result) + "\n");
  } catch { process.stderr.write("qualification-job-unavailable\n"); process.exitCode = 1; }
  finally { cancelDeadline(); process.removeListener("SIGTERM", stop); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
