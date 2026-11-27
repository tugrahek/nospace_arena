# Wallet foundation

Local-only TypeScript/Firebase foundation, **not a payment service**. No Firebase
project is provisioned or selected, no credentials are included, and nothing is
deployed. No Functions handlers are exported or configured for deployment.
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
- `src/token_store.ts`: create-only AES-256-GCM envelopes with an injected KMS
  wrapper; authorized player-scoped and server outbox-scoped resolvers.
- `src/consumption_worker.ts`, `src/consumption_outbox.ts`, `src/consumption_integrity.ts`:
  internal leased outbox processing, read-only credit validation and Play reconciliation.
- `src/purchase_credit_service.ts`: internal verify/persist/credit coordination;
  no HTTP handler, native integration or deployment.
- `firestore.rules`: deny **every client read/write**, including authenticated
  owners. Future authenticated APIs return sanitized, owner-scoped projections.
  Admin SDK bypasses rules and needs separate IAM, authentication, authorization,
  amount validation and transaction enforcement. Client `admin` claims confer nothing.
- `firebase.json`: localhost Firestore emulator only; no Functions deploy config,
  real project mapping, `.firebaserc` or service account file. The outbox index is declared locally.
- `.gdignore`: isolates backend dependencies/tests from Godot resource imports.
  No game/export settings are changed; final release packaging must explicitly
  verify that backend sources/dependencies are absent from shipped game assets.

## Persistence layout

Internal credit creates wallet/purchase/ledger/outbox records; attribution and
token modules create bindings/intents/envelopes. Entitlements, refunds/reviews and
tombstone creation remain future work; any existing token tombstone blocks credit.

| Path | Authority and invariant |
| --- | --- |
| `wallets/{uid}` | Server: safe-integer paid balance/version, active/review/closed state |
| `wallets/{uid}/ledger/{eventId}` | Append-only, stable event ID, cause, signed delta, resulting balance/version |
| `wallets/{uid}/entitlements/{itemKey}` | Unique permanent kind/item key; status, spend ID and source-lot funding |
| `purchases/{purchaseId}` | Global token uniqueness and immutable UID; verified catalog amount/environment |
| `consumptionOutbox/{purchaseId}` | Durable credit-linked server consume work and deadline |
| `checkoutIntents/{intentId}` | Server-issued UID/SKU/environment/opaque attribution binding |
| `refunds/{refundId}` / `reviews/{reviewId}` | Idempotent reversal or audited support resolution |
| `tokenTombstones/{purchaseId}` | Restricted deduplication retained through account deletion |
| `accountBindings/{uid}` | Immutable random account binding, UID/package/environment |
| `bindingOwners/{binding}` | Reverse unique binding ownership; never assigned to another UID |
| `purchaseTokens/{purchaseId}` | Encrypted token envelope, immutable canonical ownership metadata |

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

`createCheckoutIntent` is internal, not a client-callable route. It issues a random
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
incompatible and yields no credit. Native and endpoint work require separate scope.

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
