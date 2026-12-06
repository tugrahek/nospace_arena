import type { Firestore } from "firebase-admin/firestore";
import type { WalletPrincipal } from "./auth.js";
import type { WalletDeployment } from "./verification_contracts.js";
import { assertShadowEmulator } from "./shadow_funding_snapshot.js";
import { Session, PersistentV2, projection, receiptMirrors } from "./persistent_v2_emulator.js";
import { V2Error, V2_LIMIT, detach, digest, equal, insist, opaque, pin, sequenceKey, sourceKey, validateHead, validateReceipt, validateSource } from "./persistent_v2_contracts.js";
import type { Head, Pin, Receipt, Source } from "./persistent_v2_contracts.js";
import { emptyHead, verifyTransition } from "./persistent_v2_transitions.js";

export interface RefundMatch { purchaseId: string; receiptId: string; sequence: number; epoch: number; coins: number; grant: string }
export interface TraceResult { pin: Pin; purchaseId: string; events: number; reads: number; bytes: number; matches: readonly RefundMatch[] }
interface Progress { head: Head; owned: string[]; matches: RefundMatch[]; reads: number; bytes: number }
/** Complete pinned root-log traversal. No partial matches escape, and no reversal/debt operation exists. */
export async function traceRefund(db: Firestore, principal: WalletPrincipal, deployment: WalletDeployment,
  expectedInput: Pin, purchaseId: string, pageSize: number = V2_LIMIT.tracePage): Promise<TraceResult> {
  assertShadowEmulator(db, principal, deployment); insist(opaque(purchaseId) && Number.isSafeInteger(pageSize) && pageSize > 0 && pageSize <= V2_LIMIT.tracePage, "invalid");
  const expected = detach(expectedInput); const service = new PersistentV2(db, principal, deployment);
  let state: Progress | null = null; let source: Source | null = null; let anchor: Head | null = null;
  try {
    do {
      const prior: Progress | null = state;
      const result: { progress: Progress; source: Source; anchor: Head } = await db.runTransaction(async (tx) => {
        assertShadowEmulator(db, principal, deployment); const s = new Session(db, tx, service.path, principal, deployment);
        const current = await projection(s, service.scope); insist(current && equal(pin(current.head), expected), "conflict");
        const identity = await s.get(`shadowV2Purchases/${purchaseId}`) as { scope: string; source: Source };
        insist(identity && identity.scope === service.scope); validateSource(identity.source);
        if (source) insist(equal(identity.source, source)); const src = identity.source;
        const zero = prior?.head ?? await s.get(`${service.path}/roots/${sequenceKey(0)}`) as Head;
        validateHead(zero, service.scope); if (!prior) insist(equal(zero, emptyHead(service.scope, zero.catalog)));
        const p: Progress = prior ? detach(prior) : { head: zero, owned: [], matches: [], reads: 0, bytes: 0 };
        const end = Math.min(current.head.sequence, p.head.sequence + pageSize);
        for (let n = p.head.sequence + 1; n <= end; n++) await traceEvent(s, p, src, n);
        if (p.head.sequence === current.head.sequence) insist(equal([...p.owned].sort(), [...current.owned].sort()));
        p.reads += s.costs.reads; p.bytes += s.costs.readBytes;
        insist(p.head.sequence <= V2_LIMIT.transitions && p.matches.length <= 4, "budget");
        return { progress: p, source: detach(src), anchor: current.head };
      }, { readOnly: true });
      state = result.progress; source = result.source; anchor = result.anchor;
    } while (state.head.sequence < anchor.sequence);
    insist(equal(state.head, anchor));
    return { pin: expected, purchaseId, events: state.head.sequence, reads: state.reads, bytes: state.bytes, matches: Object.freeze(state.matches.map((m) => Object.freeze(m))) };
  } catch (e) { if (e instanceof V2Error) throw e; throw new V2Error("unavailable"); }
}
async function traceEvent(s: Session, p: Progress, source: Source, sequence: number): Promise<void> {
  const r = await s.get(`${s.path}/events/${sequenceKey(sequence)}`) as Receipt;
  validateReceipt(r, p.head.scope); insist(r.sequence === sequence && equal(r.before, pin(p.head)));
  const next = await s.get(`${s.path}/roots/${sequenceKey(sequence)}`) as Head;
  validateHead(next, p.head.scope); insist(equal(await s.get(`${s.path}/receipts/${r.id}`), r));
  await receiptMirrors(s, r); const checked = await verifyTransition(s.tree(), p.head, next, r, p.owned);
  if (r.outcome === "purchased") {
    insist(r.command.kind === "spend"); const key = sourceKey(source);
    const before = await s.tree().source(r.beforeRoot, key); const after = await s.tree().source(r.afterRoot, key);
    const coins = (before?.available ?? 0) - (after?.available ?? 0); insist(coins >= 0);
    if (coins) p.matches.push({ purchaseId: source.purchaseId, receiptId: r.id, sequence, epoch: r.epoch, coins,
      grant: `${r.command.request.itemKind}_${r.command.request.itemId}` });
  }
  insist(next.chain === digest([p.head.chain, digest(r)])); p.head = checked.head; p.owned = checked.owned;
}
