// Install fixed process handlers before dynamically loading the transport module.
import { pathToFileURL } from "node:url";

/** Accept only a decimal TCP port; never print environment values or parsing exceptions. */
export function configuredPort(value: string | undefined): number {
  if (value === undefined) return 8080;
  if (!/^[1-9][0-9]{0,4}$/u.test(value) || Number(value) > 65535) throw new Error("invalid-port");
  return Number(value);
}

/** Closed production composition: importing this module never starts a listener or initializes ADC. */
export async function main(): Promise<void> {
  let stop: (() => Promise<void>) | undefined;
  let stopping = false;
  const terminate = (failed: boolean): void => {
    if (stopping) { if (failed) process.exit(1); return; }
    stopping = true;
    if (failed) process.stderr.write("transport-process-failed\n");
    const deadline = setTimeout(() => process.exit(failed ? 1 : 0), 8500);
    void (stop ? stop() : Promise.resolve()).then(() => {
      clearTimeout(deadline); process.exit(failed ? 1 : 0);
    }, () => { process.stderr.write("transport-shutdown-failed\n"); process.exit(1); });
  };
  process.on("uncaughtException", () => terminate(true));
  process.on("unhandledRejection", () => terminate(true));
  process.on("SIGTERM", () => terminate(false));
  process.on("SIGINT", () => terminate(false));
  try {
    const { createStandaloneServer, closeStandaloneServer } = await import("./http_transport.js");
    const server = createStandaloneServer(); // No env switch, dynamic module or production adapter injection.
    stop = () => closeStandaloneServer(server);
    server.on("error", () => terminate(true));
    server.listen(configuredPort(process.env.PORT), "0.0.0.0", () => {
      if (!stopping) process.stdout.write("transport-listening\n");
    });
  } catch { terminate(true); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
