import { check } from "../spending_contracts.js";
import type { Funding, Source } from "./contracts.js";
import { exactTime } from "./contracts.js";
/** Independent exact reference for SQL allocation/replay; no 32-source representation cap. */
export function allocate(sources: readonly Source[], debit: number): readonly Funding[] {
  check(Number.isSafeInteger(debit) && debit > 0);
  const ids = new Set<string>();
  for (const source of sources) {
    exactTime(source); check(!ids.has(source.purchaseId) && /^[0-9a-f]{64}$/u.test(source.purchaseId));
    ids.add(source.purchaseId); check(Number.isSafeInteger(source.available) && source.available >= 0);
  }
  const ordered = [...sources].sort((a, b) => a.seconds - b.seconds || a.nanoseconds - b.nanoseconds ||
    (a.purchaseId < b.purchaseId ? -1 : a.purchaseId > b.purchaseId ? 1 : 0));
  let remaining = BigInt(debit); const funding: Funding[] = [];
  for (const s of ordered) {
    if (!remaining) break;
    const coins = BigInt(s.available) < remaining ? BigInt(s.available) : remaining;
    if (coins > 0n) funding.push(Object.freeze({ purchaseId: s.purchaseId, coins: Number(coins) }));
    remaining -= coins;
  }
  check(remaining === 0n); return Object.freeze(funding);
}
