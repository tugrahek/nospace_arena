import { assertVerifiedIdentity } from "../identity/verified_principal.js";
import type { VerifiedIdentityPrincipal } from "../identity/verified_principal.js";
import { prepareLazyEnrollment, EnrollmentContractError } from "../identity/lazy_enrollment.js";
import type { EnrollmentRequest } from "../identity/lazy_enrollment.js";
import type { LocalIdentityDatabase } from "../identity/local/connection.js";
import { LocalEnrollmentJournal } from "../identity/local/journal.js";
import { enrollLocalIdentity } from "../identity/local/enrollment.js";
import { LocalRemoveAdsSession } from "./session.js";

/** Explicit local purchase/recovery only. UNKNOWN enrollment cannot issue an entitlement session. */
export async function prepareLocalRemoveAds(principal: VerifiedIdentityPrincipal, request: EnrollmentRequest,
  journal: LocalIdentityDatabase, enroller: LocalIdentityDatabase): Promise<LocalRemoveAdsSession> {
  assertVerifiedIdentity(principal); const a = journal.config,b = enroller.config;
  if (a.purpose !== "journal" || b.purpose !== "enroller" || a.host !== b.host || a.port !== b.port ||
      a.database !== b.database || a.identity !== b.identity || a.projectId !== b.projectId)
    throw new EnrollmentContractError("invalid-request");
  const prepared = await prepareLazyEnrollment(principal,request,new LocalEnrollmentJournal(journal));
  const owner = await enrollLocalIdentity(principal,prepared.receipt.requestId,enroller);
  assertVerifiedIdentity(principal); return new LocalRemoveAdsSession(a,principal,owner);
}
