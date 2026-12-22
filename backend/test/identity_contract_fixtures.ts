import type { DecodedIdToken } from "firebase-admin/auth";
import { requireVerifiedIdentity } from "../src/identity/verified_principal.js";
import type { EnrollmentBudget, EnrollmentJournal, EnrollmentJournalTransaction,
  EnrollmentReceipt, GameAccountOwnership } from "../src/identity/lazy_enrollment.js";

export const id = (n: number): string => n.toString(16).padStart(64, "0");
export const request = (n = 1) => ({ requestId: id(n), reason: "purchase_preparation" as const });
export function claims(provider = "anonymous", uid = "guest-a"): DecodedIdToken {
  return { aud: "demo-identity-contract", iss: "https://securetoken.google.com/demo-identity-contract", sub: uid, uid,
    iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600, auth_time: 1,
    firebase: { sign_in_provider: provider, identities: {} } };
}
export const principal = (provider = "anonymous", uid = "guest-a") =>
  requireVerifiedIdentity("Bearer synthetic", { verifyIdToken: async () => claims(provider, uid) });
export const ownership = (uid = "guest-a"): GameAccountOwnership => ({ uid, gameAccountId: id(10),
  enrollmentId: id(20), ownershipRevision: id(30), ownership: "verified_game_account", financialState: "eligible_new" });

/** Local reference model only. Durable data can outlive instances; no Firebase/SQL adapter. */
export class JournalModel implements EnrollmentJournal {
  calls = 0;
  writes = 0;
  callbacks = 0;
  failAfterCommit = false;
  beforeRead: () => Promise<void> = async () => {};
  beforeCommit: () => Promise<void> = async () => {};
  private queue: Promise<unknown> = Promise.resolve();
  constructor(readonly owners = new Map<string, GameAccountOwnership>(),
    readonly receipts = new Map<string, EnrollmentReceipt>()) {}
  transaction<T>(uid: string, budget: EnrollmentBudget, body: (tx: EnrollmentJournalTransaction) => Promise<T>): Promise<T> {
    this.calls++;
    if (budget.maxAttempts !== 1) throw new Error("unexpected retry");
    const result = this.queue.then(() => this.run(uid, budget, body));
    this.queue = result.catch(() => {});
    return result;
  }
  private async run<T>(uid: string, budget: EnrollmentBudget,
    body: (tx: EnrollmentJournalTransaction) => Promise<T>): Promise<T> {
    this.callbacks++;
    const initialOwner = JSON.stringify(this.owners.get(uid));
    const pending = new Map<string, EnrollmentReceipt>();
    const key = (requestId: string) => JSON.stringify([uid, requestId]);
    const result = await body({
      readOwnership: async () => { await this.beforeRead(); return this.owners.get(uid) ?? null; },
      readRequest: async requestId => this.receipts.get(key(requestId)) ?? null,
      createRequest: async receipt => {
        if (receipt.uid !== uid || this.receipts.has(key(receipt.requestId))) throw new Error("create conflict");
        pending.set(key(receipt.requestId), { ...receipt });
      },
    });
    await this.beforeCommit();
    if (budget.signal.aborted || Date.now() >= budget.deadlineMs) throw new Error("aborted");
    if (JSON.stringify(this.owners.get(uid)) !== initialOwner) throw new Error("serialization conflict");
    for (const [k, value] of pending) { this.receipts.set(k, value); this.writes++; }
    if (this.failAfterCommit) throw new Error("private commit transport error");
    return result;
  }
}

export function fixture(): JournalModel {
  return new JournalModel(new Map([["guest-a", ownership()]]));
}
