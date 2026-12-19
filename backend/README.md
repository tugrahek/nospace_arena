# Wallet foundation

Local-only TypeScript/Firebase foundation, **not a payment service**. No Firebase
project is provisioned or selected, no credentials are included, and nothing is
deployed. A dependency-injected authenticated API and an omitted legacy Functions
declaration are included. The retained callback deliberately returns
`503 service-not-configured`: production Admin/Play/KMS composition is not installed.
The standalone Node entry is the preferred controlled parser boundary. No environment variable
can enable a mock provider or bypass this gate.
`PurchaseService.REAL_PURCHASES_ENABLED=false` remains unchanged in the game.
The authoritative product/recovery/spend/refund contract is
[the IAP architecture](../docs/iap-v1-architecture.md).

## Included boundary

- `src/catalog.ts`: immutable, versioned `coins_500/1500/4000` server grants,
  exact IDs and one numeric unit. This validates catalog input, **not a purchase**.
- `src/auth.ts`: accepts a Bearer Firebase ID token only through injected Firebase
  Admin `Auth.verifyIdToken(token, true)`; current provider must be `google.com`.
  Production wiring must use Admin Auth initialized for the owned project, not a
  custom decoder or test verifier. UID comes exclusively from verified claims.
  Revoked/disabled/invalid sessions return a generic error without token details.
- `src/models.ts`: readonly wallet, purchase, funding, entitlement, ledger and
  consumption-outbox contracts. TypeScript interfaces alone are not validation.
- `src/credit.ts`: internal atomic paid credit from trusted verifier output,
  runtime validation, global purchase deduplication, immutable owner/SKU/environment
  binding, append-only credit ledger and consumption outbox. There is no public
  credit endpoint. The internal coordinator authenticates and verifies before
  invoking this operation. Its authorized read-only reader returns historical
  credit plus current purchase/wallet status, never entitlement validity alone.
- `src/play_client.ts` / `src/play_verifier.ts`: fixed-package authenticated V2
  transport and strict purchased-response validation. Transport is injectable;
  the optional Google adapter lazily uses ADC and has no credentials in source.
- `src/account_binding.ts`: Admin-verified principal provenance, random stable
  account bindings, reverse ownership and exact checkout-intent reservation.
- `src/api.ts`, `api_contracts.ts`, `api_limits.ts`, `wallet_queries.ts`: exact JSON
  contracts, authenticated owner-scoped queries and persistent transactional limits.
- `src/functions.ts`: omitted `walletApi` v2 declaration, private invoker and internal
  ingress; no router or permissive CORS. Existing deployments need separate P2
  removal/quarantine verification. Its callback has no financial composition.
- `src/token_store.ts`: create-only AES-256-GCM envelopes with an injected KMS
  wrapper; authorized player-scoped and server outbox-scoped resolvers.
- `src/consumption_worker.ts`, `src/consumption_outbox.ts`, `src/consumption_integrity.ts`:
  internal leased outbox processing, read-only credit validation and Play reconciliation.
- `src/purchase_credit_service.ts`: internal verify/persist/credit coordination;
  exclusively reused by the HTTP verification boundary; no native integration or deployment.
- `firestore.rules`: deny **every client read/write**, including authenticated
  owners. Future authenticated APIs return sanitized, owner-scoped projections.
  Admin SDK bypasses rules and needs separate IAM, authentication, authorization,
  amount validation and transaction enforcement. Client `admin` claims confer nothing.
- `firebase.json`: localhost Firestore/Functions emulators and Functions source/runtime
  declaration; no real project mapping, `.firebaserc` or service account file.
  The outbox index is declared locally. Configuration is not deployment authorization.
- `.gdignore`: isolates backend dependencies/tests from Godot resource imports.
  No game/export settings are changed; final release packaging must explicitly
  verify that backend sources/dependencies are absent from shipped game assets.

## Funding foundation (34E.2c.1)

New credits atomically create source-bound funding lots. Explicit bounded historical
migration, FIFO ordering and future 32-lot spending constraints are documented in
[funding lots](../docs/funding-lots.md). `src/funding_lots.ts` validates immutable
source identity and conservation; `src/funding_migration.ts` audits complete credit-only
histories without changing financial records. There is no automatic production migration,
spend endpoint or automatic entitlement grant. The separately invoked internal spending
service below now provides atomic allocation and grants; migration remains credit-only. `npm run test:funding` runs
local demo-emulator migration tests; pure validation/FIFO tests are in `test:unit`.

## Paid unlock foundation (34E.2c.2)

`src/paid_unlock_service.ts` exposes an internal verified-principal-only service, with
strict catalog/receipt contracts, whole-wallet source audits and pure exact FIFO allocation.
Wallet debit, funding, append-only ledger, immutable receipts/allocations and paid entitlement
versions commit atomically. The injected API foundation below now wires the internal service; there is NO production
entry composition, client wiring or production catalog activation.
See [paid unlock contracts and release limits](../docs/paid-unlocks.md) for schemas, permanent
business outcomes, refund traceability, and the OPEN 128-record audit-scalability release blocker.
`npm run test:spending` uses the localhost demo emulator only; prices are test fixtures.

## Paid API foundation (34E.2c.3)

The injected handler now adds GET paid-catalog, POST paid-unlocks, GET paid-unlocks/{requestId}
and GET paid-entitlements under /v1. [Exact DTOs, error/reconciliation contracts and release
gates](../docs/paid-api.md) define W/E/H/R, strict duplicate-key/UTF8 parsing, server-owned
catalog, read-only snapshots and the10/minute spend/shared60/minute read budgets.
`src/paid_api_contracts.ts`, `paid_queries.ts`, `strict_json.ts` and the existing paid service
provide projections/lookup WITHOUT financial logic in handlers. The exported Functions
entry still has NO production composition and returns503 service-not-configured. Production
transport/audit blockers remain OPEN, catalog prices unapproved, no activation/client code.

## Persistence layout

Internal credit creates wallet/purchase/ledger/outbox records; attribution and
token modules create bindings/intents/envelopes. The internal paid-unlock service creates
paid entitlements and spending evidence. Refunds/reviews and tombstone creation remain future work; any existing token tombstone blocks credit.

| Path | Authority and invariant |
| --- | --- |
| `wallets/{uid}` | Server: safe-integer paid balance/version, active/review/closed state |
| `wallets/{uid}/fundingLots/{purchaseId}` | Source-bound immutable credit identity; available/allocated conservation |
| `wallets/{uid}/fundingMigration/current` | Bounded credit-only migration snapshot, tied to wallet version, not spend authority |
| `wallets/{uid}/ledger/{eventId}` | Append-only, stable event ID, cause, signed delta, resulting balance/version |
| `wallets/{uid}/entitlements/{itemKey}` | Unique permanent kind/item key; status, spend ID and source-lot funding |
| `wallets/{uid}/spendReceipts/{spendId}` | Create-only historical request/outcome; never current entitlement authority |
| `wallets/{uid}/spendAllocations/{spendId}` | Immutable exact source pairs and purchaseIds reverse lookup; no deletion |
| `wallets/{uid}/entitlementState/current` | Server-owned account entitlement projection version |
| `paidUnlockCatalogVersions/{version}` / `paidUnlockCatalog/active` | Server-only immutable versions and active digest; no production activation |
| `purchases/{purchaseId}` | Global token uniqueness and immutable UID; verified catalog amount/environment |
| `consumptionOutbox/{purchaseId}` | Durable credit-linked server consume work and deadline |
| `checkoutIntents/{intentId}` | Server-issued UID/SKU/environment/opaque attribution binding |
| `refunds/{refundId}` / `reviews/{reviewId}` | Idempotent reversal or audited support resolution |
| `tokenTombstones/{purchaseId}` | Restricted deduplication retained through account deletion |
| `accountBindings/{uid}` | Immutable random account binding, UID/package/environment |
| `bindingOwners/{binding}` | Reverse unique binding ownership; never assigned to another UID |
| `purchaseTokens/{purchaseId}` | Encrypted token envelope, immutable canonical ownership metadata |
| `apiRateLimits/{hash}` | Server-only UID/bucket fixed-window request counter; no token data |

`purchaseId` is SHA-256 of the UTF-8 JSON tuple `[packageName, purchaseToken]`;
the raw token is needed only in future server-only protected storage for Play calls,
never a document ID, client projection, Git artifact or log. Event and request IDs
also need deterministic unambiguous encoding. Entitlement keys encode kind/item
without path injection. Request records under the UID must bind canonical payload
and original result. No client can create any of these records.

Server writes must validate all records at runtime, reject unsafe/fractional
amounts, maintain funding conservation, and transactionally enforce the invariants
in the architecture. Refunds can produce negative paid debt; normal spend cannot.
Paid unlocks never enter earned save data, and no local coin import is supported.
Refund-linked unlocks are reversible/reviewable; retaining them forever is not the
policy. A revoked paid right does not erase independently earned local ownership.

## Focused verification

Prerequisites: Node 24, npm and Java 21+; no Google login or credentials required.
From this directory:

```text
npm ci --ignore-scripts
npm test
```

This compiles strict TypeScript, runs Node's built-in test runner for Auth/catalog,
then uses `firebase emulators:exec --project demo-nospace-wallet --only firestore`
to exercise rules, real Admin SDK credit transactions and verification/token/intent
integration. Emulator test files run sequentially because they clear the same demo
database; never run these destructive test-fixture resets against shared data. The `demo-`
project is non-production; tests refuse a different project/host and do not skip
when the emulator is missing. Install/emulator downloads require network initially.
All generated dependencies, builds, emulator caches and logs are ignored.

Auth unit tests inject a verifier to test delegation, revocation flag, provider
enforcement, malformed input and error redaction. A real Admin SDK negative test
rejects an unsigned forged JWT. These tests do not prove a production Google login,
real project/audience configuration, Play verification, paid spending, refund
execution, or native device behavior.
Rules tests try create/replace/update/delete, nested records, owner/other/guest,
anonymous and fake-admin sessions, private reads, batch/transaction escalation and
unchanged seed state. Rules prevent direct client access, not privileged Admin bugs.

Credit tests cover first delivery, stable original retry results, same/different
purchase concurrency, cross-owner replay, binding conflicts, invalid data, safe
integer limits, wallet state/debt, tombstones and inconsistent/orphan records.
A failure-injection wrapper queues a conflicting create after the credit writes;
the real emulator rejects the commit and leaves both new and existing wallets
unchanged. Transaction atomicity is not replaced by mocks.

## Internal credit boundary

`TrustedPurchaseResult` is an internal TypeScript contract, not authentication or
cryptographic proof. Never deserialize a client body into it. The coordinator's verifier
establishes purchased state, immutable UID/intent attribution, approved package,
SKU/quantity/environment, verification time and the actual acknowledgement deadline.
The writer resolves coins from the catalog, never input amounts. It does not derive
a fresh deadline from request time or extend one on retry.

Credit uses the approved purchase hash and `purchase_credit_{purchaseId}` ledger ID.
One transaction reads purchase, tombstone, wallet, ledger and outbox before writes.
Missing wallets start active at balance/version zero; valid active paid debt is
offset by credit. Closed/review wallets, corrupt records, overflows and any retained
tombstone fail closed. Orphans are not automatically repaired. Exact retries return
the original ledger result, not today's balance, and cannot undo a refund or reset
consumption work. Raw tokens and arbitrary input fields are never stored or logged.

The outbox contains only the approved metadata, not a raw token. Its matching
protected token record is durable before the coordinator invokes credit. The internal
consume worker uses server-owned records without requiring an online player.
No module performs Google/KMS calls inside transactions.

## Play verification and attribution

`PlayClient` uses `purchases.productsv2.getproductpurchasev2` for verification and
`purchases.products.consume` for consumption, both for the catalog's fixed package. Tokens are path-encoded; redirects and transport retries are disabled.
The total wait is bounded (default 10 seconds, maximum 30 seconds), including ADC.
Timeout/network/429/5xx are retryable operational failures; 401/403 require operator
credential/permission repair. Invalid requests/400/404/410 grant nothing. Errors
have safe codes only: never log raw transport errors, request URLs or OAuth headers.
The service does not automatically retry; a future durable scheduler must use
bounded exponential backoff/jitter, respect deadlines and re-query current state.

PENDING returns retryable pending and CANCELLED returns cancelled, without financial
reads/writes or requiring completion fields absent from incomplete payments.
PURCHASED requires exactly one catalog SKU line, quantity/refundableQuantity exactly
one, known consumption/acknowledgement enums, valid RFC3339 completion time and exact
account/intent bindings. Rentals, preorders and unknown security-critical fields
fail closed. Optional descriptive fields are not required. Absence of test context
means production; present context must specify TEST. Deployments pin project IDs
through `createWalletDatabase`; test/production must use distinct projects. There
is no project auto-discovery or request-selected environment. Operator provisioning
must enforce the configured separation; production connections remain untested.

Deadlines are completion time + 3 days (production) / 3 minutes (license tests),
preserving sub-millisecond precision; retries do not extend them. Overdue new claims
are review outcomes, not invented cancellation/refund states. Consumed purchases
cannot create credit. Existing consistent credit is read-only recovery, even after
deadline; cancelled Google state or refunded/review/closed server state never returns
a successful current fulfillment. Historical results are not entitlement projections.

The existing Firebase Admin boundary now marks principal objects in a process-local
WeakSet. Deserialized/cast/copied principals confer no authority; production must
still inject the real owned-project Admin Auth, not a fake verifier. Claims carry no
UID field; UID always comes from verified Auth. Request values are snapshotted before
awaiting verification, preventing token/SKU substitution while Google is in flight.

`createCheckoutIntent` is internal and is reused by the authenticated issuance route. It issues a random
256-bit stable account binding and a separate random 256-bit intent ID; the reverse
record enforces unique immutable ownership. Intent fields: intentId, uid,
accountBinding, packageName, sku, environment, status, createdAt, expiresAt and optional
purchaseId. Status is open/claimed/cancelled. Open intents have no purchaseId; claimed
intents permanently bind one purchase ID and remain recoverable after a crash.
Current issuance uses a 15-minute server policy window; payment completion outside
that window requires review (including delayed payments), not fallback ownership.
There is no cancellation/reassignment API in this foundation.

**Required future native contract:** set `obfuscatedAccountId` to the stable server
account binding AND `obfuscatedProfileId` to the exact intent ID. The Play response
must echo both. A stable account ID alone cannot prove a particular checkout. The
current Billing bridge only sends a per-flow account marker, so it is intentionally
incompatible and yields no credit. Native work and production endpoint activation
require separate scope.

## Protected token persistence and crash recovery

Envelope schema: schemaVersion=1, purchaseId, uid, packageName, sku, environment,
ciphertext, nonce, tag, wrappedDek, keyVersion and createdAt. Each new candidate uses
a fresh 32-byte DEK and 12-byte random nonce; AES-256-GCM tag is 16 bytes. Canonical
AAD is UTF-8 JSON `["nospace.purchase-token",1,purchaseId,uid,packageName,sku,environment]`.
Wrapped key version/reference is explicit. Providers must enforce an approved KMS
key/version allowlist and least-privilege IAM. No production local-key fallback
exists; the only local wrapper is test-only code. Plaintext and unwrapped keys are
transient memory only; DEK buffers are cleared after use. Do not enable HTTP/KMS
debug logging that exposes requests, and never return resolver results to clients.

The intent is first reserved for one purchase; then the envelope is create-only
persisted and decrypted/validated before financial credit. Concurrent candidates
retain the winning ciphertext; retries never overwrite it. Missing, tampered,
unresolvable or ownership-conflicting existing records fail closed. Tombstones
block persistence/resolution/credit. No network/KMS work runs in Firestore callbacks.

Crash before token commit gives no credit. Crash after token commit leaves a
recoverable encrypted orphan and claimed intent; re-query Google and retry the same
owner/intent/purchase. Crash after financial commit returns the original ledger
result. Existing credits with missing envelopes are not silently repaired. Orphans
do not prove fulfillment and must not be consumed. Background resolution requires
consistent credited purchase, deterministic ledger, wallet, committed intent, both
account-binding directions, pending outbox, matching encrypted record and no
tombstone; it derives UID/SKU from server records, not request metadata.

No deletion, TTL or automatic retention policy is installed. Retain unresolved
records through recovery/consumption/refund handling; keep tombstones for the legally
approved period. Terminal-envelope/orphan retention, deletion workflow, backups and
KMS key-version retention must be decided before activation. Never destroy a key
version still needed by retained ciphertext.

## Consumption worker and recovery

`ConsumptionWorker.processConsumption(purchaseId)` and `processDueBatch(limit)` are
internal server capabilities, not HTTP handlers or deployed schedules. They only
write `consumptionOutbox`; purchase, token, ledger, wallet and ownership records
remain immutable to this worker. Claiming a job never proves its credit is valid.
The shared integrity reader validates committed credit, current purchase/wallet
status, deterministic ledger invariants, catalog/environment, unique claimed
intent, stable binding/reverse owner, tombstone absence and envelope context.
Decryption verifies AES-GCM AAD and the approved purchase hash before Play access.
Intent expiry is not compared with today's clock: Play completion must still fall
within the original intent's issuance/completion window and reproduce the original
acknowledgement deadline exactly. Missing or ambiguous attribution requires review.

Outbox states remain `pending -> consumed | review_required`. Optional `leaseToken`,
`leaseGeneration`, `leaseExpiresAt` support old leaseless records. A claim transaction
reads before writing, increments safe integer generation/attempts, issues a random
256-bit lease token and postpones `nextAttemptAt` to its 120-second lease expiry.
Completion/retry requires the matching generation/token and a still-unexpired lease,
checked again after transaction reads. Token/expiry are deleted on completion/retry;
generation is retained as the monotonic fencing counter. Active leases are skipped;
expired leases can be reclaimed. Malformed records/arithmetic route to review.

At most eight normal attempts are permitted. Retry delay is
`min(300000, 5000 * 2^min(attempts-1,6) * (1+jitter))` milliseconds, with injected
jitter in [0,1], capped at the original deadline. The clock is injected for tests;
production must supply a reliable server clock. Reconciliation-only claims are
allowed after exhaustion or deadline: they cannot dispatch another consume.
The optional persistent `reconciliationAttempts` counter defaults to zero for
legacy records and must be a non-negative safe integer. A maximum of three such
claims is allowed, independently of the eight normal attempts. Each claim spends
one reconciliation unit atomically before any Google/KMS call; a crash or restart
cannot restore that unit. After the third lease expires, or if no active lease
remains with an exhausted budget, the next claim atomically enters review without
resolving a token or calling Play. A legitimate active third lease can still finish
successfully; competing claims cannot invalidate it. Terminal records are unchanged.
Unresolved completed final attempts terminate in review; repeated crashes can no
longer renew reconciliation indefinitely.

Every claimed job first performs authoritative V2 verification. Valid purchased,
consumed results establish consumption; acknowledgement alone does not. Pending,
cancelled, refunded/partially refunded, malformed or identity-conflicting results
require review. Invalid-token/auth failures also require review; timeout/network,
429 and 5xx retry within the attempt/deadline policy. Deadline expiry is not evidence
of refund and never changes a balance. Review has no operational requeue yet.

Consume uses the fixed authenticated catalog/package POST, no request body and an
explicit 2xx/empty-body result. The ADC adapter obtains headers then calls the
underlying transport directly: neither Gaxios retries nor AuthClient's possible
401/403 replay can resubmit Play requests. ADC/header completion after timeout is
fenced by AbortSignal before dispatch. Errors never retain URL, headers or causes.
The total per-call wait is at most 30 seconds, including ADC. Before each call the
worker rechecks lease and critical records; POST requires over 30 seconds remaining
before the purchase deadline and over 31 seconds of lease budget. Near-deadline jobs
are deferred to reconciliation, rather than starting an over-budget mutation.

A failed/ambiguous POST triggers fresh V2 reconciliation before any later retry.
A crash after Google accepts but before local commit is recovered by the next
claim's V2 read, without inferring success from an error. Local result writes are
fenced and revalidate the original critical-record revisions. No network operation
runs inside a Firestore transaction. This does not provide exactly-once external
execution: a process pause after its last check, an in-flight request, or a remote
state change can race with expiry/refund. Play and Firestore cannot commit atomically;
refund reconciliation remains mandatory. This worker never credits or reverses coins.

The due query uses `state ASC, nextAttemptAt ASC`, declared in
`firestore.indexes.json` and referenced by `firebase.json`. Batch limits are 1..100;
processing is sequential within a batch and independent workers compete through
claims. Intent `purchaseId` lookup uses an automatic single-field index with limit 2.
Run the focused emulator checks with `npm run build && npm run test:consumption`;
`npm test` also includes existing auth, verifier, rules and atomic-credit regressions.
Emulator tests exercise the query and index declaration, but do not prove production
index enforcement/build readiness. Deny-all client rules remain unchanged.

Tests use real localhost Firestore transactions and mocked Play/KMS only. No live
purchases, credentials, deployment, scheduler, requeue or refund mutation is included.
Logging infrastructure must redact token-bearing URLs and auth/KMS details before
production activation. No token/lease collection TTL or deletion policy is installed.

## Integration requirements

### Authenticated HTTP contracts

`createApi` is dependency injected for local tests only. It validates an explicitly
pinned demo/test database. Production mode rejects construction until real owned-project
Admin/Play/KMS adapters are provided in a separately reviewed composition. The exported
`walletApi` function has **no handler installed** and returns a sanitized, non-cacheable
503 without initializing credentials or making Google/KMS calls. This is not a live
payment endpoint; the production gate and `REAL_PURCHASES_ENABLED=false` are independent.

All operational routes require one Bearer Firebase ID token, bounded to 8192 UTF-8
bytes including the scheme, verified with Admin `verifyIdToken(token, true)` and
`google.com` as the current provider. Forged structural principals confer no authority.
Known transient Auth/credential infrastructure errors return 503, distinct from
invalid/expired/revoked/disabled or wrong-provider authentication (401). No request
can supply UID, amount, package, environment, verification result or KMS configuration.

| Method/path | Exact request | Response (200) |
| --- | --- | --- |
| POST `/v1/account-binding` | `{}` | `{accountBinding}`; stable initialization without a wallet or intent |
| POST `/v1/checkout-intents` | `{sku}` | `{intentId,sku,obfuscatedAccountId,obfuscatedProfileId,expiresAt}` |
| POST `/v1/purchases/verify` | `{intentId,sku,purchaseToken}` | `{outcome}` for pending/cancelled/review, or `{outcome,credit}` for credited/already_credited |
| GET `/v1/paid-wallet` | No body/query | `{paidBalance,version,status,updatedAt}` |
| GET `/v1/checkout-intents/{intentId}/status` | No body/query | `{intentId,intentStatus,expiresAt,wallet,historicalCredit,purchaseStatus,consumptionStatus}` |

Intents retain their existing 15-minute payment-completion window. Each issuance
creates a new intent; a lost issuance response can leave an unused open intent.
Never substitute a new intent for an already-started payment. Future native Billing
must pass **both** the stable `obfuscatedAccountId` and exact `obfuscatedProfileId`.
Timestamps are UTC ISO strings; a missing wallet projects active zero/version=0 and
updatedAt=null without writing a wallet. Malformed records return unavailable,
never a fabricated zero balance. Negative paid debt remains possible under the model.

Status is a single read-only Firestore snapshot. It validates owner, binding,
deployment, catalog, purchase, original ledger, outbox and wallet consistency using
shared validators. Historical credit is the original result, distinct from the current
wallet, purchase status and consumption status. Nullable credit/status fields mean
**no committed credit observed**, never "unpaid", "cancelled" or "safe to repurchase".
Open/claimed/cancelled intents are observable by their owner; malformed states fail
closed. Status does not query Google, decrypt tokens, create credit, claim a job,
invoke a worker or requeue anything. Google payment state can have changed since
the last server observation; this is not a fresh entitlement/refund verification.

Only `PurchaseCreditService` verifies and credits; no new financial writer exists.
Parallel successful submissions may all say `credited` with the same stable result,
or return `already_credited`; the ledger/wallet mutation still happens once. Preserve
the same owner/intent/SKU/token on retry. An HTTP timeout/503 is **ambiguous** about
payment and credit, including a lost response after commit. Query status, then retry
the same claim with bounded backoff; do not create another purchase. Pending/cancelled
outcomes are not persisted as authoritative payment states by this API.

Requests use exact paths/methods, application/json (optional UTF-8 charset), strict
primitive types and exact schemas. Unknown keys, unsafe IDs, unsupported SKUs,
compressed input and malformed UTF-8/JSON are rejected. GET bodies and all query
strings are rejected. Actual raw body bytes, not Content-Length or parsed objects,
are capped at 32768; tokens remain capped at 16384 characters. Every application
response has Cache-Control: no-store. CORS is disabled; CORS is not authentication.
No tokens, credentials, external URLs, causes or raw errors enter application logs,
errors or projections. Keep framework/platform body parsing and access/error logging
under a separate production redaction review: they run outside this application.
The localhost Functions smoke test confirms that truncated JSON is handled by the
framework before this callback and produces a framework parser stack in its logs.
The tested truncated sample does not reflect its secret, but that does not establish
redaction for arbitrary malformed payloads. A separate localhost probe, after first
confirming the configured closed entry returns 503, received framework-generated
400 HTML without Cache-Control: no-store for non-JSON input labelled application/json.
Thus the application's JSON/no-store envelope does not cover pre-handler failures.
This transport acceptance gap remains open; do not describe
all ingress errors as sanitized or activate the endpoint until it is resolved.

### Mandatory production-release blocker: HTTP transport security (OPEN)

The installed firebase-tools 15.34.2 emulator runtime installs its own
`bodyParser.json` middleware before the route calling `runHTTPS`. The SDK's
firebase-functions 7.4.0 public `HttpsOptions` has no parser-disable, pre-parser or
raw-body middleware hook. An Express error handler inside onRequest therefore cannot
catch parser failures above it. Changing content types, patching node_modules or
relying on an undocumented runtime hook is not an accepted remedy. No such patch,
new infrastructure or dependency is included.

Targeted local tests use only synthetic body/Authorization canaries. With the
development runtime, two of five malformed bodies reflected their short body canary
in framework-generated HTML 400 responses. The earlier truncated-only check was
insufficient to establish body redaction. No Authorization canary was observed in
the tested responses or captured logs; no body canary was observed in the completed
development log, which did contain parser stacks. These observations are bounded
to the tested shapes and local framework, not a universal redaction guarantee.
Repeating the five samples with NODE_ENV=production suppressed body-canary reflection
in all five responses; no Authorization/body canary was found in captured completed
stdout/stderr logs. However, all five still returned HTML 400 without no-store.
This supported environment setting is a partial detail-suppression measure, not a
complete transport fix; no runtime configuration was changed in the application.

Malformed external requests run before the callback; the exported callback also
has no production adapters and can only return the closed-entry response. Emulator
document snapshots/revisions were unchanged across malformed requests. Direct
handler tests independently assert zero credit/Play/KMS invocations for malformed
input. Every tested application-generated error family (400/401/404/405/413/415/429/503)
uses sanitized JSON and no-store, including Auth outages and unexpected exceptions.
These application guarantees do not extend to framework-generated errors.

**Release gate:** do not enable real purchases, connect real production adapters,
or publish a production payment endpoint until pre-handler response/log redaction,
JSON/error handling, cache prevention and ingress limits are explicitly resolved
and accepted against the actual deployment runtime. NODE_ENV=production is not a
complete remedy for JSON/no-store requirements. Managed-cloud behavior has not been
tested or assumed equivalent to the local emulator. The transport issue remains OPEN.

The disabled API foundation may be reviewed/merged with this release blocker retained:
production-mode handler construction rejects, the sole exported entry is closed,
and the repository contains no automatic deployment workflow or deploy npm script.
The Functions source declaration is deployable configuration, not a deployment trigger
or authorization. No .firebaserc project mapping is present. Real purchases remain
disabled. This distinction does not mark transport security resolved or authorize Git.

`test/http_transport_review.test.ts` retains parser-order, canary characterization,
unchanged-document/revision, zero-service-call and application-error-envelope checks.
It also runs through `test:api:run`. A focused run can execute it with
`dist/test/functions.test.js` under localhost Firestore/Functions emulators; repeat
with NODE_ENV=production to evaluate that partial mitigation. Canary findings are
ignored `.cache/step34d2-transport-findings*.json` artifacts. If setting
NOSPACE_TRANSPORT_REVIEW_LOG, point it at the captured `.cache/` emulator stdout/stderr
file, then scan the **completed** log after emulator exit; a live parent log may be
buffered. Without this setting, log findings are null, not claims of no exposure.
Do not enable CLI DEBUG environment dumps or introduce real credentials/tokens for
these tests. The previous full regression remains a runtime baseline; these are
focused transport checks, not a new managed-production certification.

Future native/HTTPS clients must check HTTP status and Content-Type before decoding
JSON, bound response bytes, and map HTML/non-JSON/malformed responses to a generic
localized transport/unknown outcome. Never render, persist or log an external error
body, HTML preview, Authorization header or purchase token. Do not clear a purchase
queue, create a replacement checkout, infer unpaid/no-credit, or sign out solely
because a platform error was non-JSON. Keep the original account/intent/SKU/token
identity; after reconnect, query authenticated status and retry the same claim with
bounded backoff and validated/bounded Retry-After. Missing credit and network errors
remain ambiguous about payment. No client/native implementation is included here.

Owned lookup failures for foreign/missing intents are identical `404 not-found`.
Other public errors are fixed codes: 400 invalid-request, 401 unauthenticated,
405 method-not-allowed, 413 request-too-large, 415 unsupported-media-type,
429 rate-limited, and 503 temporarily-unavailable/authentication-unavailable.
Unconfigured entry returns 503 service-not-configured. 429 includes Retry-After
seconds to the next window; 503 includes a conservative 5-second Retry-After.
Review is a safe domain outcome, not a durable support queue or financial success.

### Persistent request limits and operations

The server clock defines UTC-aligned fixed minutes (`floor(epochMs/60000)`). Limits
per verified UID are binding=10, intent creation=5, verification=10, and **combined**
wallet/status reads=60. Boundary bursts can reach twice the per-minute allowance
across adjacent windows; this is not a sliding window. Accepted requests spend a
slot before endpoint work, including later 404/provider/storage failures. Malformed
requests rejected before the limiter do not spend a slot. Retries also spend slots.

`apiRateLimits/{SHA256(JSON(["api-limit",uid,bucket]))}` stores only uid, bucket,
window and count. A real transaction checks shape/range/ownership and increments
within the bucket limit; new processes and concurrent requests cannot reset it.
Backward-window clocks, corrupt/unsafe counters and storage failures fail closed
with 503. The limiter creates no wallet/ledger/outbox state. Deny-all client rules
also cover these records. No TTL/cleanup is enabled: retention and deletion require
an approved operational policy. Never delete an active/future-window counter;
deleting an active record restores capacity. Retain expired windows until the
approved clock-skew margin has passed. One document per UID/bucket is overwritten
on the next window, without an ever-growing per-minute collection.

Unauthenticated/invalid-payload traffic still needs platform abuse protection;
UID limits alone do not cap ingress or identity-verification cost. The closed function
declares maxInstances=2, concurrency=10 and timeoutSeconds=120. Production requires
capacity/load decisions, App Check/edge abuse policy and logging/credential redaction;
these options are not a bill cap or a complete anti-abuse system.

`npm run build && npm run test:api` runs real localhost Firestore/Functions emulators,
injected Auth/Play/KMS transport tests and an HTTP/closed-entry smoke check. There is
no Auth emulator bypass accepted by production. `npm test` includes this suite after
the existing sequential regression suites. Disable CLI debug verbosity when running
tests in an environment carrying credentials; generated logs are ignored/private.

Production integration requires least-privilege server IAM, Google sign-in,
native checkout attribution, production verifier/KMS wiring and transactional spend,
durable retry scheduling, deployed consumption execution, RTDN/polling, refund/review processing,
account deletion/export and explicit wallet selection. The foundation includes no
Android Auth dependencies. Real purchases remain disabled.

Future Functions need Blaze billing; monitor usage, quotas, consume deadlines,
unfulfilled charges and refund polling. Budget alerts do not cap bills. Establish
backups, retention, published privacy/deletion notices and incident/support ownership
before activation. Owner-controlled Firebase/Play accounts and signed Play-device
acceptance remain external prerequisites, not evidence supplied by these tests.

Official references: [Admin ID tokens](https://firebase.google.com/docs/auth/admin/verify-id-tokens),
[rules testing](https://firebase.google.com/docs/rules/unit-tests),
[emulator setup](https://firebase.google.com/docs/emulator-suite/install_and_configure),
[Play V2 schema](https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.productsv2),
[consume API](https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.products/consume),
[pending/acknowledgement rules](https://developer.android.com/google/play/billing/integrate),
[license-test timing](https://developer.android.com/google/play/billing/test).

## Standalone container transport (disabled, local-only)

A standalone Node HTTP entry now targets Cloud Run containers;
see [transport boundaries and acceptance gates](../docs/standalone-http-transport.md).
It reuses existing strictJson/createApi contracts, caps raw streamed bytes and checks
raw duplicate/framing headers before dispatch. The shipped entry has no production
adapters and returns503. This is the preferred controlled parser boundary and does
not proxy financial requests to Functions. The legacy declaration is omitted from
emulation/future deployment, with private invoker and internal-only ingress settings.
Source omission does not delete or secure an existing endpoint. The linked P2 gate
requires an owned legacy URL inventory, removal/quarantine, effective IAM review and
direct-origin bypass probes before activation. Local raw-wire and SDK/CLI discovery
evidence supports limited development acceptance only; deployed transport/IAM and
IA-SEC-01 production remediation remain unproven.
Do not activate real purchases or treat the prepared, unbuilt Dockerfile as a
deployed/verified container. All existing financial and production blockers remain.

## Local staging infrastructure candidate

The separate staging entry, offline resource renderer and recovery preparations are
documented in [staging operations](../docs/backend-staging-operations.md).
Status: local empty-only publication implemented; human acceptance pending.
SQL009 verifies approved empty provenance, writer isolation and atomic full-audited
publication. The existing financial guard and SQL001-008 remain unchanged; an
isolated marker cannot replace publication. Unknown/nonempty history rejects.
Default production entry/readiness remain503. Explicit publisher renewal retains
the publication; uncertain COMMIT requires exact lookup, never automatic retry.
No cloud provisioning or deployed acceptance is implied.
