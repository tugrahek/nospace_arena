import type { PlayClient } from "../../play_client.js";
import type { KeyWrapper } from "../../token_store.js";
import { PurchaseCore } from "../../relational/purchase_core.js";
import { assertVerifiedIdentity } from "../verified_principal.js";
import type { VerifiedIdentityPrincipal } from "../verified_principal.js";
import { prepareLazyEnrollment, EnrollmentContractError } from "../lazy_enrollment.js";
import type { EnrollmentRequest } from "../lazy_enrollment.js";
import { LocalEnrollmentJournal } from "./journal.js";
import { enrollLocalIdentity } from "./enrollment.js";
import type { LocalIdentityDatabase } from "./connection.js";
import { LocalFinancialSession } from "./financial_session.js";

/** Explicit local financial need. Enrollment UNKNOWN returns no session and cannot start checkout. */
export async function prepareLocalPurchase(principal: VerifiedIdentityPrincipal, request: EnrollmentRequest,
  journal: LocalIdentityDatabase, enroller: LocalIdentityDatabase): Promise<LocalFinancialSession> {
  assertVerifiedIdentity(principal);
  const a = journal.config, b = enroller.config;
  if (a.purpose !== "journal" || b.purpose !== "enroller" || a.host !== b.host || a.port !== b.port ||
      a.database !== b.database || a.identity !== b.identity || a.projectId !== b.projectId) throw new EnrollmentContractError("invalid-request");
  const prepared = await prepareLazyEnrollment(principal,request,new LocalEnrollmentJournal(journal));
  const owner = await enrollLocalIdentity(principal,prepared.receipt.requestId,enroller);
  assertVerifiedIdentity(principal); return new LocalFinancialSession(a,principal,owner);
}

/** Synthetic provider/key ports are supplied only by local trusted composition; never an HTTP factory. */
export class LocalPurchaseFlow {
  private readonly core: PurchaseCore;
  constructor(private readonly session: LocalFinancialSession, play: Pick<PlayClient,"getPurchase">, keys: KeyWrapper) {
    session.assertCurrent(); this.core = new PurchaseCore(session,play,keys);
  }
  /** Creates no account; an already confirmed explicit enrollment is required. */
  async checkout(sku: string) {
    this.session.assertCurrent(); const result = await this.core.intent(this.session.actor,sku);
    this.session.assertCurrent(); return result;
  }
  /** Exact intent/token replay reuses the original financial result, never a new request. */
  async deliver(intentId: string, token: string) {
    this.session.assertCurrent(); const result = await this.core.verifyAndCredit(this.session.actor,intentId,token);
    this.session.assertCurrent(); return result;
  }
}
