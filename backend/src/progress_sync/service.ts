import type { TokenVerifier } from "../auth.js";
import { parseRequest } from "./contracts.js";
import type { ProgressProjection } from "./contracts.js";
import { requireProgressPrincipal } from "./identity.js";
import type { ProgressUsers } from "./identity.js";
import type { LocalProgressRepository } from "./repository.js";

/** Internal test composition only. Shipped HTTP/financial routes and production origin stay closed. */
export class ProgressSyncService {
  constructor(private readonly repository: Pick<LocalProgressRepository, "exchange">,
    private readonly auth: TokenVerifier, private readonly users: ProgressUsers) {}

  async exchange(authorization: unknown, operation: "preview" | "merge", input: unknown): Promise<ProgressProjection> {
    const stars = parseRequest(operation, input); // Snapshot before any authentication await.
    const principal = await requireProgressPrincipal(authorization, this.auth, this.users);
    return this.repository.exchange(principal, operation, stars);
  }
}
