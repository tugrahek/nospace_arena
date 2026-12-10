import { Timestamp } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import { FinancialFence } from "../src/financial_fence.js";
import { creditVerifiedPurchase } from "../src/credit.js";
import type { TrustedPurchaseResult } from "../src/credit.js";
import { PaidUnlockService } from "../src/paid_unlock_service.js";
import { createWalletDatabase } from "../src/verification_contracts.js";
import { installWriterEnrollment, issueWriterEnrollment, pinWriter } from "../src/financial_writer_fence.js";
import type { WriterPin } from "../src/financial_writer_fence.js";
import { deployment, principal } from "./verification-fixtures.js";

export const writerId = (n: number): string => n.toString(16).padStart(64, "0");
export function writerCredit(n = 1, overrides: Partial<TrustedPurchaseResult> = {}): TrustedPurchaseResult {
  return { uid: "owner-a", packageName: "com.tugrahek.nospace", purchaseToken: `synthetic-fenced-credit-${n}`,
    sku: "coins_500", quantity: 1, environment: "test", accountBinding: writerId(555), purchaseState: "purchased",
    verifiedAt: Timestamp.now(), acknowledgementDeadlineAt: Timestamp.fromMillis(Date.now() + 3600000), ...overrides };
}
/** Explicit synthetic bootstrap, never an inference-based enrollment provider. Caller terminates this DB. */
export async function registeredWriters(tokens = ["good-a"]) {
  const db = createWalletDatabase(deployment); const owner = await principal(tokens[0]!);
  const policy = new FinancialFence(db, owner, deployment);
  await policy.change({ policy: null, scope: null }, { kind: "register-policy", requestId: writerId(1), registrationId: writerId(101) });
  const fences = new Map<string, FinancialFence>();
  for (const [index, token] of tokens.entries()) {
    const p = await principal(token); const fence = new FinancialFence(db, p, deployment);
    const enrollment = Object.freeze({ policy: writerId(101), scope: writerId(102 + index) });
    await fence.change(await fence.observe({ policy: enrollment.policy, scope: null }), {
      kind: "register-scope", requestId: writerId(2), registrationId: enrollment.scope,
    });
    installWriterEnrollment(db, issueWriterEnrollment(db, p, deployment, enrollment)); fences.set(p.uid, fence);
  }
  return { db, owner, policy, fence: fences.get(owner.uid)!, fences, service: new PaidUnlockService(db, deployment),
    pin: (uid = owner.uid) => pinWriter(db, uid, "test"),
    credit: (n = 1, overrides: Partial<TrustedPurchaseResult> = {}, pin?: Readonly<WriterPin>) => creditVerifiedPurchase(db, writerCredit(n, overrides), pin),
    current: () => policy.observe({ policy: writerId(101), scope: writerId(102) }) };
}
export async function writerState(db: Firestore) {
  const groups = ["shadowFinancialFencePolicy", "shadowFinancialFenceScopes", "shadowFinancialFenceRegistrations",
    "shadowFinancialFenceEnrollments", "shadowFinancialFencePolicyReceipts", "receipts"];
  return Promise.all(groups.map(async (g) => (await db.collectionGroup(g).get()).docs.map((d) => [d.ref.path, d.data(), d.updateTime])));
}
