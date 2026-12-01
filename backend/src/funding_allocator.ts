import { compareFundingLots, MAX_SPEND_FUNDING_LOTS } from "./funding_lots.js";
import type { FundingLot, PaidFunding } from "./models.js";
import { check, SpendingError } from "./spending_contracts.js";

/** Pure exact FIFO; never skip older lots to fit the 32-lot bound. */
export function allocateFifo(lots: readonly FundingLot[], cost: number): readonly PaidFunding[] {
  check(Number.isSafeInteger(cost) && cost > 0);
  let remaining = cost; const funding: PaidFunding[] = [];
  for (const lot of [...lots].sort(compareFundingLots)) {
    if (!remaining) break;
    if (!lot.availableCoins) continue;
    if (funding.length === MAX_SPEND_FUNDING_LOTS) throw new SpendingError("allocation-limit-exceeded");
    const coins = Math.min(lot.availableCoins, remaining); funding.push(Object.freeze({ purchaseId: lot.purchaseId, coins })); remaining -= coins;
  }
  check(remaining === 0); return Object.freeze(funding);
}
