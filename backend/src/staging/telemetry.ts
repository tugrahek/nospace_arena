export type StagingEvent = "startup" | "stopped" | "unavailable" | "request";
/** Fixed fields only: caller objects, paths, identifiers and exception messages are never serialized. */
export function stagingEvent(event: StagingEvent, status = 0, elapsedMs = 0): string {
  if (!["startup", "stopped", "unavailable", "request"].includes(event)) throw new Error("invalid-staging-event");
  const statusClass = Number.isInteger(status) && status >= 100 && status <= 599 ? Math.floor(status / 100) : 0;
  const durationBucket = !Number.isFinite(elapsedMs) || elapsedMs < 0 ? "unknown" :
    elapsedMs < 100 ? "lt100" : elapsedMs < 1000 ? "lt1000" : elapsedMs < 5000 ? "lt5000" : "gte5000";
  return JSON.stringify({ severity: event === "unavailable" ? "ERROR" : "INFO", component: "isolated-staging", event, statusClass, durationBucket });
}
