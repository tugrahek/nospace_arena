import { RelationalOutbox } from "../../relational/consumption_outbox.js";
import { RelationalConsumptionWorker } from "../../relational/consumption_worker.js";
import { recover } from "../../relational/recovery.js";
import { metrics, transaction } from "../../relational/connection.js";
import type { Command } from "../../relational/contracts.js";
import type { PlayClient } from "../../play_client.js";
import type { KeyWrapper } from "../../token_store.js";
import { VerificationError } from "../../verification_contracts.js";
import type { LocalFinancialSession } from "./financial_session.js";

/** Even a valid other-owner purchase ID cannot be leased through this local owner's worker. */
class OwnedOutbox extends RelationalOutbox {
  constructor(private readonly session: LocalFinancialSession) { super(session); }
  override async claim(id: string) {
    const owned = await transaction(this.session,metrics(),async c => (await c.query(
      "SELECT 1 FROM finance.purchases WHERE uid=$1 AND id=$2",[this.session.actor.uid,id])).rowCount === 1,true);
    if (!owned) throw new VerificationError("ownership-conflict");
    return super.claim(id);
  }
}

/** Explicit same-owner command recovery only. Missing receipts never release or execute a command. */
export async function recoverLocalCommand(session: LocalFinancialSession, command: Command) {
  session.assertCurrent();
  const snapshot = Object.freeze({ ...command });
  if (snapshot.uid !== session.actor.uid) throw new VerificationError("ownership-conflict");
  const result = await recover(session,snapshot); session.assertCurrent(); return result;
}

/** Server-side outbox worker only; durable credit/evidence precedes every simulated consume call. */
export async function consumeLocalPurchase(session: LocalFinancialSession, purchaseId: string,
  play: Pick<PlayClient,"getPurchase" | "consumePurchase">, keys: KeyWrapper) {
  session.assertCurrent();
  const result = await new RelationalConsumptionWorker(new OwnedOutbox(session),play,keys).process(purchaseId);
  session.assertCurrent(); return result;
}
