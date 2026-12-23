import { EnrollmentContractError } from "../lazy_enrollment.js";
import type { EnrollmentBudget, EnrollmentJournal, EnrollmentJournalTransaction,
  EnrollmentReceipt, GameAccountOwnership } from "../lazy_enrollment.js";
import type { LocalIdentityDatabase } from "./connection.js";
import { localIdentityTransaction } from "./transaction.js";

/** Durable local implementation of the preparation port; no financial enrollment side effect. */
export class LocalEnrollmentJournal implements EnrollmentJournal {
  constructor(private readonly database: LocalIdentityDatabase) {
    if (database.config.purpose !== "journal") throw new EnrollmentContractError("invalid-request");
  }
  transaction<T>(uid: string, budget: EnrollmentBudget, body: (tx: EnrollmentJournalTransaction) => Promise<T>): Promise<T> {
    return localIdentityTransaction(this.database, budget, query => body({
      readOwnership: async () => (await query("SELECT identity_local.read_ownership($1) value", [uid]))
        .rows[0]?.value as GameAccountOwnership | null,
      readRequest: async requestId => (await query("SELECT identity_local.read_request($1,$2) value", [uid, requestId]))
        .rows[0]?.value as EnrollmentReceipt | null,
      createRequest: async receipt => {
        if (receipt.uid !== uid) throw new EnrollmentContractError("identity-conflict");
        await query("SELECT identity_local.create_request($1,$2,$3,$4,$5,$6)",
          [uid, receipt.requestId, receipt.reason, receipt.gameAccountId, receipt.ownershipRevision, receipt.enrollmentId]);
      },
    }));
  }
}
