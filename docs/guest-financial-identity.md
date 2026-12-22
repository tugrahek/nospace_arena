# Guest financial identity and lazy enrollment contract

This is an isolated, locally exercised contract. It is not a production issuer,
financial authorization route, enrollment worker or provider acceptance. Real
purchases remain disabled. No client, HTTP handler, Function, scheduler or SQL
adapter imports this package. Existing Google-only authorization is unchanged.

## Authentication and ownership

`backend/src/identity/verified_principal.ts` requires project-pinned Firebase
Admin token verification with revocation checking. Only anonymous and Google
sign-in tokens are accepted, with an exact safe UID, matching subject and live
expiry. Verification has a five-second ceiling and no retry. Errors omit tokens,
UIDs and provider responses. Frozen process-local evidence expires; copied or
deserialized objects are not evidence. It cannot pass the existing Google-only
`WalletPrincipal` boundary, even for a Google token.

The token's verified sign-in provider describes this session. Linked-provider
metadata is not interpreted as account ownership or as a reason to switch UID.
An anonymous token remains anonymous in this boundary; a subsequent verified
Google token with the same UID uses the same enrollment identity. No email,
provider identifier, device metadata, local save or client-selected UID is used
to locate a wallet. Firebase verification is not actual game-account ownership.

The trusted server composition must supply a separately qualified
`EnrollmentJournal`. Its ownership lookup must positively establish the actual
game account, rightful Firebase UID, immutable enrollment identity and current
ownership revision against authoritative game-account/history records. All
identities, including recovered Google accounts, require that evidence. A
Firebase existing-user result, `isNewUser=false`, a same-UID assertion or absence
of a financial row does not establish eligibility. Unknown, conflict, lost
history and unverified recovery fail closed. The local model's ownership records
are synthetic fixtures, not a production ownership verifier.

## Explicit preparation only

`backend/src/identity/lazy_enrollment.ts` accepts only an exact request containing
a 64-character lowercase hexadecimal `requestId` and one reason:

| Reason | Contract behavior |
| --- | --- |
| `purchase_preparation` | A positively eligible game account may journal a preparation; an existing enrolled account returns its existing identity. |
| `pending_purchase_recovery` | Requires an already enrolled, verified original owner. Never creates a replacement account for missing history. |

Gameplay, startup, anonymous sign-in, Settings linking and identity recovery do
not call this contract. A preparation only records an immutable journal receipt;
it does not create a financial account, bind checkout, issue authorization,
deliver a purchase, read a wallet or grant coins. Neither the receipt nor the
`enrollment_required` result is an execution capability. There is no executor.
Any future executor must freshly revalidate principal, authoritative ownership,
revision and enrollment history inside the existing transaction guarantees;
a preparation must never become a long-lived ownership or authorization lease.

The total budget is at most one second, one transaction and one callback attempt.
The injected store must bound acquisition, locking, statements and commit inside
that deadline. It must provide SERIALIZABLE atomicity, UID-scoped reads,
create-only receipts and an abort/deadline check before commit. The outer timeout
also rejects late success, but cannot undo an already committed write or stop an
uncooperative adapter. Adapter failures and uncertain commit are
`outcome-unknown`, never proof that nothing happened. There is no automatic
retry, new request ID, account switch or fallback enrollment.

The durable receipt key is `(uid, requestId)`; reason, game account, ownership
revision and enrollment identity cannot be replaced. Exact retry/restart reads
the receipt and revalidates ownership. Changed fields conflict. Distinct requests
for the same game owner must target the registry's same immutable enrollment
identity. Linking Google to the same UID does not change it. Current enrollment
state can advance from eligible to enrolled without replacing the receipt.
Clients must retain the exact request ID after UNKNOWN and explicitly reconcile;
request records must survive restart, backup/restore and retention policies.
There is no production client journal or durable adapter in this package.

No wallet merging, purchase transfer, original-owner rewrite, local progress
overwrite or previous-guest access recovery is implemented. Preserving access to
previous guest-owned purchases and pending records after identity switching,
credential loss, reinstall and new-device recovery remains a production gate.
The native pending-record and session ownership implementations are unchanged.

## Separate acceptance before any integration

Historical SQL migrations are immutable. No new SQL is delivered or applied here.
The diagnostic `finance.enroll` is deliberately non-idempotent, diagnostic-only,
DDL-producing and restricted to the enrollment role. Runtime credentials must
not acquire that role or start invoking it. The following require a separately
reviewed forward migration and privileged implementation, not an edit to history:

1. An authoritative game-account ownership registry and durable ownership
   revisions, with a real recovered-account ownership verification policy. Define
   immutable guest registration/eligibility and historical enrollment sentinels;
   absence must never mean a new or never-enrolled account.
2. A durable UID-scoped create-only request journal with unique `(uid, requestId)`
   and immutable request/owner/enrollment bindings. Enforce a unique enrollment
   identity for each original game owner and prevent cross-UID reassignment.
   Qualify concurrent distinct requests, crash/commit UNKNOWN and restore rollback.
3. A narrowly privileged idempotent enrollment primitive which reconciles the
   existing account and exact enrollment identity before creating anything. Use
   the existing financial transaction core and ownership/compatibility guards;
   do not catch an arbitrary uniqueness error and call it success. No balance,
   purchase, ledger, wallet ownership or pending-record mutations belong here.
4. Separate owner/migration/enroller/runtime/read-only privileges, constrained
   SECURITY DEFINER search paths, PUBLIC/default grants and effective inherited
   permissions. Preserve the diagnostic role restrictions. Per-account partition
   DDL/locking, bounded acquire/commit behavior, publication/schema inventory and
   PostgreSQL/Neon roles must be qualified before selecting a production design.
5. Review schema digests, API compatibility/publication and all financial fences
   under that future migration. Perform independent transaction, concurrent
   enrollment, role denial, recovery and backup/restore acceptance. Local model
   tests establish none of these provider/database properties.

Physical Firebase/device, recovered game-account ownership, previous guest
purchase access, Neon/provider/cloud, P1/dense and financial activation remain
open. No provisioning, deployment, live enrollment, new dependency or production
authorization is part of this contract.
