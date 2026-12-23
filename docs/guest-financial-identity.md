# Guest financial identity and lazy enrollment contract

This is an isolated, locally exercised contract. It is not a production issuer,
financial authorization route, enrollment worker or provider acceptance. Real
purchases remain disabled. No production client, HTTP handler, Function or
scheduler imports this package. The isolated local PostgreSQL adapter described
below is explicitly invoked by owned-fixture tests. Existing Google-only
authorization is unchanged.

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
history and unverified recovery fail closed. Local registry assertions are
synthetic independent-registrar fixtures, not a production ownership verifier.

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
`enrollment_required` result is an execution capability. The separate local-only
executor below is never invoked automatically by preparation.
An executor must freshly revalidate principal, authoritative ownership,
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
There is no production client journal or production adapter in this package.

## Isolated durable PostgreSQL implementation

Forward-only `010_local_identity_registry.sql` and
`011_local_identity_enrollment.sql` extend a NEW empty owned loopback fixture
after unchanged SQL001–009. The database must have the dedicated
`p2_staging_c3local_<hex>` name, diagnostic test lineage and no prior accounts or
publication approval. Role collisions reject rather than adopting existing
privileges. The fixture verifies its independent owner nonce and actual server
data directory before any DDL; a marker or name alone is not ownership proof.
No migration populates ownership or activates a provider.

The `identity_local` schema holds immutable UID/game-account/enrollment bindings,
registrar evidence identity, ownership revision, positive qualification and a
monotone `ever_enrolled` sentinel. Only the separate trusted registrar can assert
`new_guest` eligibility or `existing_verified` ownership. The latter also needs
an exact active existing financial account. The registrar must independently
qualify the actual game owner/history; Firebase claims alone are insufficient.
New eligibility is an explicit privileged assertion, never a default created
when an account lookup is empty. Missing previously enrolled history, mismatched
enrollment, blocked ownership and inactive wallets fail closed. Revocation
retains the original records; no UID reassignment or automatic recovery exists.

Preparation persists a create-only `(uid, requestId)` row. Execution stores its
own immutable result row, atomically with financial account creation and the
enrollment sentinel. Exact replay revalidates current ownership/history and
returns the original execution outcome. Distinct requests target the same
enrollment. A revoked owner or missing historical account cannot use an old
execution receipt as authority. UPDATE/DELETE of immutable payloads is rejected;
untrusted roles also lack TRUNCATE, direct reads/writes and schema privileges.
Trusted schema/database administrators remain outside that protection and must
be separately qualified for production restore/repair.

| Role | Local authority |
| --- | --- |
| Registrar | Register independently verified ownership; permanently block ownership. Cannot enroll or write tables directly. |
| Journal | Call ownership/request readers and create-only preparation function. Cannot enroll, register or directly read/write tables. |
| Enroller | Call only `enroll_prepared` and admission guard. Cannot prepare, register, access tables or directly call diagnostic enrollment. |
| Executor owner | NOLOGIN function owner with narrowly granted internal reads, sentinel-column update, execution insertion and exact diagnostic `finance.enroll` execution. No runtime role membership. |

`backend/src/identity/local/` supplies separate bounded journal/enroller pool
profiles and an explicit `enrollLocalIdentity` entry. These are disconnected from
production composition. They reuse the existing financial transaction core
unchanged: SERIALIZABLE, one callback attempt, rollback/release and COMMIT UNKNOWN
semantics. Each operation is capped at one second, including acquisition and
admission. Late acquisitions are destroyed; late outcomes never become success.
Admission checks actual diagnostic lineage, pinned identity/OID and every
SET-reachable role, direct/column/table/sequence/default grants, schema/database
creation, unexpected functions and parameter authority. SQL errors are sanitized.

The local SECURITY DEFINER wrapper checks a prepared request and current exact
owner before calling the unchanged diagnostic `finance.enroll`. It creates only
a zero account and its partitions; it never credits, spends, transfers or issues
financial authorization. Existing Google-only routes and diagnostic enrollment
restrictions remain. Serialization/deadlock/timeout/transport uncertainty has no
internal retry; explicit same-ID reconciliation is required. PostgreSQL can abort
SERIALIZABLE transactions under contention; this preserves the established
single-attempt policy rather than treating a uniqueness error as success.
See [PostgreSQL isolation](https://www.postgresql.org/docs/18/transaction-iso.html)
and [SECURITY DEFINER guidance](https://www.postgresql.org/docs/18/sql-createfunction.html).

No wallet merging, purchase transfer, original-owner rewrite, local progress
overwrite or previous-guest access recovery is implemented. Preserving access to
previous guest-owned purchases and pending records after identity switching,
credential loss, reinstall and new-device recovery remains a production gate.
The native pending-record and session ownership implementations are unchanged.

## Separate acceptance before any integration

### Isolated local purchase rehearsal

`identity/local/purchase_flow.ts` connects explicit preparation/enrollment to the
shared relational purchase core. Authentication or normal gameplay does not call
it. An uncertain enrollment issues no checkout session; reconciliation retains
the original request ID. The preparation receipt supplies the snapshotted ID,
so caller mutation during an await cannot select another enrollment request.

The existing `RelationalPurchases` and `credit` entries still require the
process-issued Google principal. Shared internal bodies accept a separate local
capability only with its exact `LocalFinancialSession`. A Google principal cannot
substitute for that session's capability. Copies, another session, expiry and
explicit session closure fail closed. No HTTP route, production composition,
native bridge, scheduler or guest wallet authorization is activated.

The new session pins loopback, the dedicated database, demo project and marker.
Every checkout checks the actual role graph and fixed function signatures,
table/column/default privileges, schema/database creation and parameter grants.
Every financial transaction revalidates the exact owner, enrollment and revision.
Write transactions retain a shared owner-row lock until commit, serializing
revocation with financial work. Read transactions validate the same snapshot.

The extra `purchase_guard` function and `p3_purchase_app` grant exist **only in
the fresh owned test fixture**, after its physical data-directory/owner checks.
They are not migrations or provider-ready credentials. Journal, registrar and
enroller roles retain their previous privileges. A production forward migration,
effective grant inventory and ownership verifier require separate acceptance.

Delivery reuses the existing verifier, encrypted token context, durable command
reservation and credit/ledger/source/outbox transaction. Consumption reuses the
server outbox worker only after committed credit, with owner-scoped claiming.
Explicit command recovery preserves the original UID, ID and token. Commit
acknowledgement loss remains UNKNOWN; receipt absence never releases a command.
Refunds retain original credit results without restoring refunded balance, and
unsupported negative history is rejected rather than repaired with new credit.

Local tests use synthetic Firebase/Play/key ports and actual owned PostgreSQL
transactions and process restart. Synthetic key persistence is test-only, with
no production key fallback. This is a backend end-to-end rehearsal; it does not
establish native/Godot, device, provider, crash/power-loss or backup acceptance.

Historical SQL migrations are immutable. The two new migrations are LOCAL-only;
no production/provider application is authorized or qualified.
The diagnostic `finance.enroll` is deliberately non-idempotent, diagnostic-only,
DDL-producing and restricted to trusted enrollment roles. Runtime credentials must
not acquire that role or start invoking it. The following require a separately
reviewed production migration/privileged qualification, not an edit to history:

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
   tests establish none of these provider/database properties. The owned
   local integration tests qualify only their explicit local PostgreSQL target.

Physical Firebase/device, recovered game-account ownership, previous guest
purchase access, Neon/provider/cloud, P1/dense and financial activation remain
open. No provisioning, deployment, live enrollment, new dependency or production
authorization is part of this contract.
