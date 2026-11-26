import { createHash } from "node:crypto";

/** Approved canonical identity, unchanged from the atomic credit contract. */
export function purchaseIdentity(packageName: string, purchaseToken: string): string {
  return createHash("sha256").update(JSON.stringify([packageName, purchaseToken]), "utf8").digest("hex");
}
