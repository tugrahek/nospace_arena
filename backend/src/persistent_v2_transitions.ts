import { V2_CLAIMS, V2_LIMIT, commandId, detach, digest, equal, insist, modelCatalogHash, pin, sum, validateCommand, validateHead, validateReceipt } from "./persistent_v2_contracts.js";
import type { Command, Head, Receipt } from "./persistent_v2_contracts.js";
import { Tree } from "./persistent_v2_tree.js";
import { itemKey } from "./spending_contracts.js";
import type { UnlockCatalog } from "./unlock_catalog.js";

/** Empty synthetic origin only. This is not a V1 snapshot bootstrap or a trusted financial root. */
export function emptyHead(scope: string, catalog: UnlockCatalog): Head {
  const h: Head = { format: 2, scope, epoch: 0, sequence: 0, root: null, walletVersion: 0, entitlementVersion: 0,
    receipts: 0, chain: digest(["empty", scope]), catalog: detach(catalog), ...V2_CLAIMS };
  validateHead(h, scope); return h;
}
export function walletMirror(h: Head) {
  return { format: 2, scope: h.scope, sequence: h.sequence, root: pin(h).hash, balance: h.root?.available ?? 0,
    original: h.root?.original ?? 0, allocated: (h.root?.original ?? 0) - (h.root?.available ?? 0), version: h.walletVersion };
}
export function ledgerMirror(r: Receipt) {
  return { format: 2, scope: r.scope, sequence: r.sequence, receipt: digest(r), delta: r.credit - r.debit,
    balanceAfter: r.balanceAfter, walletVersion: r.walletVersion };
}
export function grantMirror(r: Receipt) {
  insist(r.command.kind === "spend" && r.outcome === "purchased");
  return { format: 2, scope: r.scope, sequence: r.sequence, id: r.id, receipt: digest(r),
    item: itemKey(r.command.request), cost: r.debit, version: r.entitlementVersion };
}
export interface Transition { head: Head; receipt: Receipt; owned: string[] }
/** Only bounded head/command/result metadata: Ref contains hashes/summaries, never funding nodes. */
function immutable<T>(value: T): T { return freeze(detach(value)); }
function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
/** Pure deterministic planning: all caller data is detached, all financial effects remain uncommitted. */
export async function transition(tree: Tree, headInput: Head, input: Command, ownedInput: readonly string[]): Promise<Transition> {
  const h = immutable(headInput); const c = immutable(input); validateHead(h, h.scope); validateCommand(c);
  const owned = [...immutable(ownedInput)]; insist(new Set(owned).size === owned.length && owned.length === h.entitlementVersion && owned.length <= 4);
  insist(h.sequence < V2_LIMIT.transitions, "budget"); if (h.root) await tree.load(h.root);
  let root = h.root; let debit = 0; let credit = 0; let walletVersion = h.walletVersion;
  let entitlementVersion = h.entitlementVersion; let epoch = h.epoch;
  let outcome: Receipt["outcome"] = "handed-over";
  if (c.kind === "credit") {
    insist(c.source.creditVersion === sum(walletVersion, 1), "conflict"); credit = c.source.original;
    root = await tree.insert(root, c.source); walletVersion = sum(walletVersion, 1); outcome = "credited";
  } else if (c.kind === "handover") epoch = sum(epoch, 1);
  else {
    const item = itemKey(c.request); const entry = h.catalog.entries.find((e) => itemKey(e) === item);
    if (c.request.catalogVersion !== h.catalog.version || !entry?.enabled) outcome = "catalog-changed";
    else if (owned.includes(item)) outcome = "already-owned";
    else if ((root?.available ?? 0) < entry.paidCoins) outcome = "insufficient-balance";
    else {
      insist(root); debit = entry.paidCoins; root = await tree.spend(root, debit); outcome = "purchased";
      walletVersion = sum(walletVersion, 1); entitlementVersion = sum(entitlementVersion, 1); owned.push(item);
    }
  }
  insist((root?.available ?? 0) === sum(h.root?.available ?? 0, credit) - debit &&
    (root?.original ?? 0) === sum(h.root?.original ?? 0, credit));
  const r: Receipt = { format: 2, scope: h.scope, id: commandId(h.scope, c), command: c, sequence: h.sequence + 1, epoch,
    outcome, debit, credit, balanceAfter: root?.available ?? 0, walletVersion, entitlementVersion,
    beforeRoot: h.root, afterRoot: root, previous: h.chain, before: pin(h), catalog: modelCatalogHash(h), ...V2_CLAIMS };
  const next: Head = { ...h, epoch, sequence: r.sequence, root, walletVersion, entitlementVersion,
    receipts: h.receipts + 1, chain: digest([h.chain, digest(r)]) };
  validateReceipt(r, h.scope); validateHead(next, h.scope); return immutable({ head: next, receipt: r, owned });
}
/** Verify an immutable log entry by deterministic re-execution, including zero-debit semantics and FIFO. */
export async function verifyTransition(tree: Tree, before: Head, after: Head, receipt: Receipt, owned: readonly string[]): Promise<Transition> {
  validateReceipt(receipt, before.scope); const expected = await transition(tree, before, receipt.command, owned);
  insist(equal(expected.head, after) && equal(expected.receipt, receipt)); return expected;
}
