import { isProxy } from "node:util/types";

/** Local foundation bounds, not integrated financial or production capacity claims. */
export const FENCE_LIMIT = Object.freeze({ reads: 7, writes: 4, documentBytes: 4096, requestBytes: 32768 });
export const FENCE_CLAIMS = Object.freeze({ authority: "none", authoritative: "v1", trustedRoot: false, cutoverEligible: false } as const);
export type FenceMode = "v1" | "frozen";
export interface FenceControl {
  format: 1; kind: "policy" | "scope"; identity: string; registrationId: string; policyRegistrationId: string;
  mode: FenceMode; epoch: number; eligibilityVersion: number;
}
export interface FencePin { control: Readonly<FenceControl>; revision: string }
export interface FenceObservation { policy: Readonly<FencePin> | null; scope: Readonly<FencePin> | null }
/** Server-owned enrollment expectation; never derive a missing registered identity from stored absence. */
export interface FenceEnrollment { policy: string | null; scope: string | null }
export interface FenceRegistration {
  format: 1; kind: "policy" | "scope"; identity: string; registrationId: string; policyRegistrationId: string;
}
export type FenceCommand =
  { kind: "register-policy" | "register-scope"; requestId: string; registrationId: string } |
  { kind: "policy-mode" | "scope-mode"; requestId: string; mode: FenceMode } |
  { kind: "invalidate"; requestId: string };
export interface FenceReceipt {
  format: 1; identity: string; command: Readonly<FenceCommand>; before: Readonly<FenceObservation>; after: Readonly<FenceControl>;
}
export class FenceError extends Error {
  constructor(readonly code: "invalid" | "corrupt" | "stale" | "frozen" | "budget" | "unavailable" = "corrupt") {
    super(`financial-fence-${code}`); this.name = "FenceError";
  }
}
export function fenceAssert(value: unknown, code: FenceError["code"] = "corrupt"): asserts value {
  if (!value) throw new FenceError(code);
}
export const fenceId = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/u.test(v);
const positive = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const mode = (v: unknown): v is FenceMode => v === "v1" || v === "frozen";

/** Closed flat records: reject proxies/accessors without invoking caller code. */
export function fenceRecord(value: unknown, keys: string): Record<string, unknown> {
  try {
    fenceAssert(value !== null && typeof value === "object" && !isProxy(value) && Object.getPrototypeOf(value) === Object.prototype);
    const fields = Object.getOwnPropertyDescriptors(value); const names = keys.split(" ");
    fenceAssert(Reflect.ownKeys(fields).length === names.length);
    for (const key of names) fenceAssert(fields[key]?.enumerable && Object.hasOwn(fields[key]!, "value"));
    return Object.fromEntries(names.map((key) => [key, fields[key]!.value]));
  } catch { throw new FenceError("invalid"); }
}
/** Validate and detach one bounded control. Identity and registration checks are contextual. */
export function fenceControl(value: unknown): Readonly<FenceControl> {
  const v = fenceRecord(value, "format kind identity registrationId policyRegistrationId mode epoch eligibilityVersion");
  fenceAssert(v.format === 1 && ["policy", "scope"].includes(v.kind as string) && fenceId(v.identity) &&
    fenceId(v.registrationId) && fenceId(v.policyRegistrationId) && (v.kind !== "policy" || v.policyRegistrationId === v.registrationId) &&
    mode(v.mode) && positive(v.epoch) && positive(v.eligibilityVersion) &&
    v.eligibilityVersion >= v.epoch, "invalid");
  return Object.freeze(v as unknown as FenceControl);
}
/** Permanent enrollment sentinel, created once and never updated/deleted by this foundation. */
export function fenceRegistration(value: unknown): Readonly<FenceRegistration> {
  const v = fenceRecord(value, "format kind identity registrationId policyRegistrationId");
  fenceAssert(v.format === 1 && (v.kind === "policy" || v.kind === "scope") && fenceId(v.identity) &&
    fenceId(v.registrationId) && fenceId(v.policyRegistrationId) &&
    (v.kind !== "policy" || v.registrationId === v.policyRegistrationId), "invalid");
  return Object.freeze(v as unknown as FenceRegistration);
}
/** Pins include the SDK commit revision, so restoring identical field values cannot revive a token. */
export function fencePin(value: unknown): Readonly<FencePin> | null {
  if (value === null) return null;
  const v = fenceRecord(value, "control revision");
  fenceAssert(typeof v.revision === "string" && /^\d{1,12}:\d{9}$/u.test(v.revision), "invalid");
  return Object.freeze({ control: fenceControl(v.control), revision: v.revision });
}
/** Snapshot every caller-owned field before the first asynchronous boundary. */
export function fenceObservation(value: unknown): Readonly<FenceObservation> {
  const v = fenceRecord(value, "policy scope"); const policy = fencePin(v.policy); const scope = fencePin(v.scope);
  fenceAssert(!scope || policy, "invalid"); return Object.freeze({ policy, scope });
}
/** An explicit null means never enrolled; it is not permission to forget prior enrollment. */
export function fenceEnrollment(value: unknown): Readonly<FenceEnrollment> {
  const v = fenceRecord(value, "policy scope");
  fenceAssert((v.policy === null || fenceId(v.policy)) && (v.scope === null || fenceId(v.scope)) &&
    (v.scope === null || v.policy !== null), "invalid");
  return Object.freeze(v as unknown as FenceEnrollment);
}
/** No unregister, counter reset, V2 mode, authority change or financial operation exists. */
export function fenceCommand(value: unknown): Readonly<FenceCommand> {
  fenceAssert(value !== null && typeof value === "object" && !isProxy(value), "invalid");
  const d = Object.getOwnPropertyDescriptor(value, "kind"); const kind: unknown = d?.value;
  const keys = kind === "register-policy" || kind === "register-scope" ? "kind requestId registrationId" :
    kind === "policy-mode" || kind === "scope-mode" ? "kind requestId mode" : "kind requestId";
  const v = fenceRecord(value, keys); fenceAssert(fenceId(v.requestId), "invalid");
  if (kind === "register-policy" || kind === "register-scope") fenceAssert(fenceId(v.registrationId), "invalid");
  else if (kind === "policy-mode" || kind === "scope-mode") fenceAssert(mode(v.mode), "invalid");
  else fenceAssert(kind === "invalidate", "invalid");
  return Object.freeze(v as unknown as FenceCommand);
}
export function fenceEqual(a: unknown, b: unknown): boolean { return JSON.stringify(a) === JSON.stringify(b); }
/** Counters never wrap or reset, including a same-mode epoch rotation. */
export function nextFenceControl(previous: Readonly<FenceControl> | null, command: Readonly<FenceCommand>,
  identity: string, policyRegistrationId?: string): Readonly<FenceControl> {
  const registration = command.kind === "register-policy" || command.kind === "register-scope";
  fenceAssert(registration ? previous === null : previous !== null, "stale");
  if (registration) return fenceControl({ format: 1, kind: command.kind === "register-policy" ? "policy" : "scope",
    identity, registrationId: command.registrationId,
    policyRegistrationId: command.kind === "register-policy" ? command.registrationId : policyRegistrationId,
    mode: "v1", epoch: 1, eligibilityVersion: 1 });
  fenceAssert(previous);
  const epoch = previous.epoch + (command.kind === "invalidate" ? 0 : 1);
  const eligibilityVersion = previous.eligibilityVersion + 1;
  fenceAssert(positive(epoch) && positive(eligibilityVersion), "budget");
  return fenceControl({ ...previous, mode: "mode" in command ? command.mode : previous.mode, epoch, eligibilityVersion });
}
/** Fixed local limits; byte totals are canonical JSON estimates, not Firestore wire billing. */
export function checkFenceBudget(reads: number, writes: number, documentBytes: number, requestBytes: number): void {
  const values = [reads, writes, documentBytes, requestBytes];
  const limits = [FENCE_LIMIT.reads, FENCE_LIMIT.writes, FENCE_LIMIT.documentBytes, FENCE_LIMIT.requestBytes];
  fenceAssert(values.every((v, i) => Number.isSafeInteger(v) && v >= 0 && v <= limits[i]!), "budget");
}
/** Validate durable replay contents using the same closed immutable boundary. */
export function fenceReceipt(value: unknown): Readonly<FenceReceipt> {
  const v = fenceRecord(value, "format identity command before after");
  fenceAssert(v.format === 1 && fenceId(v.identity), "corrupt");
  return Object.freeze({ format: 1, identity: v.identity, command: fenceCommand(v.command),
    before: fenceObservation(v.before), after: fenceControl(v.after) });
}
