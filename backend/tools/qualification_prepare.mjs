import { readFile } from "node:fs/promises";
import { readQualificationConfig } from "../dist/src/qualification/config.js";
import { qualificationInventory, qualificationService } from "../dist/src/qualification/manifest.js";
import { qualificationJob } from "../dist/src/qualification/job_manifest.js";
import { qualificationBootstrap } from "../dist/src/qualification/bootstrap.js";

// Offline stdout renderer only. Output is a review candidate, never deployment/resource authority.
try {
  const [kind, input, ...extra] = process.argv.slice(2);
  if (!input || extra.length || !["service", "inventory", "job", "bootstrap"].includes(kind)) throw new Error();
  const c = readQualificationConfig(await readFile(input, "utf8"));
  const render = { service: qualificationService, inventory: qualificationInventory, job: qualificationJob, bootstrap: qualificationBootstrap };
  process.stdout.write(JSON.stringify(render[kind](c), null, 2) + "\n");
} catch { process.stderr.write("qualification-prepare-failed\n"); process.exitCode = 1; }
