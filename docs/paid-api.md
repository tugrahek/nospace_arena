# Authenticated paid API foundation (34E.2c.3)

The dependency-injected authenticated handler now supports four additional routes.
**The exported Functions entry remains 503 service-not-configured.** No production
composition, catalog publication/price approval, client implementation or deployment is
included. Production origin stays empty and REAL_PURCHASES_ENABLED=false.

## Exact HTTP contracts

All routes authenticate with the existing Admin verified, revocation-checked Google
Firebase principal. UID/project/environment always come from verified principal and
pinned server deployment. Query strings, encoded aliases, trailing slashes, unexpected
methods and GET bodies are rejected. POST requires JSON content type. Existing actual
32KiB body/8192-byte authorization limits and 16384-character Play token limit remain.
All POST routes, including the existing five-endpoint API, now use fatal UTF8 decoding
and bounded strict JSON validation that rejects duplicate decoded keys (also escaped or
nested duplicates), invalid syntax/BOM/nonfinite numbers and excessive nesting. Exact
schemas reject unknown fields and type coercion. No dependency or router was added.

Four new routes:

| Route | Exact body | Success |
| --- | --- | --- |
| GET /v1/paid-catalog | none | 200 `{catalogVersion,entries:[{itemKind,itemId,paidCoins,enabled}]}` |
| POST /v1/paid-unlocks | `{requestId,itemKind,itemId,catalogVersion}` | 200 R |
| GET /v1/paid-unlocks/{requestId} | none | 200 R or identical404 for missing/foreign |
| GET /v1/paid-entitlements | none | 200 `{currentWallet:W,currentEntitlementVersion,items:E[]}` |

requestId is exactly64 lowercase hex. Eligible pairs remain character/drag, character/halt,
arena/ember, arena/frost. CatalogVersion is a positive safe integer; caller UID, prices,
balances, environment, funding and ownership are never accepted.

Exact W/E/H/R whitelist:

- W: `{paidBalance,version,status,updatedAt}`. paidBalance is a SIGNED safe integer;
  version nonnegative safe integer; status active/review_required/closed. updatedAt is UTC
  ISO milliseconds, null ONLY for a genuinely absent wallet (zero/version0/active).
- E: `{itemKind,itemId,status,version,updatedAt,usable}`. status active/revoked/review_required;
  version positive safe integer bounded by current account entitlement version; updatedAt
  UTC ISO milliseconds. usable is true IFF both wallet and right status are active.
  Negative balance does not silently create a new entitlement/debt policy; spending still
  follows the existing debt-free requirement. Revoked/review rights cannot authorize reuse.
- H: `{spendId,request:{requestId,itemKind,itemId,catalogVersion},outcome,debit,price,
  evaluatedCatalogVersion,balanceAfter,walletVersion,entitlementVersion,createdAt}`.
  outcome purchased/already-owned/insufficient-balance/catalog-changed; debit and historical
  balance/versions are nonnegative safe integers. purchased debit=positive price;
  non-purchased debit=0. price is positive safe integer except null for catalog-changed.
  evaluatedCatalogVersion positive safe integer; createdAt UTC ISO milliseconds.
- R: `{historicalOutcome:H,currentWallet:W,currentEntitlement:E|null,currentEntitlementVersion}`.
  Current account version is nonnegative safe integer and no older than historical/right
  versions. Current wallet version is no older than history; same-version balance must
  match. Historical item and current item identities match, without interpreting historical
  purchased as present active ownership.

Timestamp TYPE/range is checked before ISO conversion. Exact source nanoseconds and FIFO
remain in server financial records; display ISO milliseconds are NOT allocation authority.
SDK objects, raw UID/environment, funding lists, source purchase IDs, catalog digest and
private exception data are not serialized. Runtime response validation is mandatory and
rejects unknown/contradictory fields. Internal currentWalletExists metadata distinguishes
an absent wallet from a persisted zero/version0 record; this flag never crosses HTTP.

## Financial and read-only boundaries

POST calls PaidUnlockService.purchase exclusively. No handler duplicates debit/FIFO,
funding audit, idempotency, ledger, entitlement or receipt writes. Existing32-lot spend
limit,128-record audits, P2 type-preserving comparisons, source provenance and atomicity
remain. The only financial audit extension is nonfinancial wallet-existence metadata.

PaidUnlockService.getReceipt authenticates/scopes a canonical requestId, derives the
existing namespaced owner spendId, then uses a read-only transaction and shared strict
replay validation. It never calls purchase, creates a receipt, repairs state or requires
current active catalog. Foreign/missing lookups are indistinguishable404 responses.
Owned malformed receipt/ledger/allocation evidence fails closed. Original catalog changes
or unavailability do not erase a valid historical result or turn it into a new spend.

Catalog pointer/version/digest/environment are read in one read-only snapshot. The catalog
still has no defaults, publishing/activation method or approved production prices.
Entitlement projection reads wallet, account counter and at most5 items in one read-only
snapshot; more than4 entries, wrong owner/key/type, missing/conflicting counter or duplicate
versions fails closed. Current v1 grant versions must match the complete supported item
set; future refund/revocation version writers require separately approved compatible
schema work. Existing statuses can be projected without inventing refund execution.
Read-only routes NEVER mutate financial/application records; only the authorized persistent
rate-limit counter transaction writes separately. No Google/KMS/worker operation on reads.

## Idempotency, outcomes and errors

All four business outcomes return200 and their immutable historical receipt. A changed
payload under the same identity returns409 request-conflict. Client payload validation
fails400 invalid-request BEFORE service dispatch. Stored-record invalid-request failures
map to409 spending-review-required rather than blaming the client. Other integrity/
capacity conflicts:409 spending-review-required/audit-limit-exceeded/allocation-limit-exceeded.
Catalog or financial infrastructure unavailable:503 catalog-unavailable/spending-unavailable;
unknown infrastructure or projection/serialization errors:503 temporarily-unavailable.
All failures use only `{error:fixedCode}`, JSON/no-store and sanitized bounded retry metadata.
401 unauthenticated and503 authentication-unavailable retain their existing distinction.

An error/timeout/non-JSON/serialization failure can occur AFTER successful commit. It is
AMBIGUOUS, never payment-failed/no-debit. Reconcile with GET using the SAME requestId,
retain original payload and never generate an automatic replacement identity. A missing
receipt404 can race with an in-flight POST and is NOT proof that it failed. Repeating the
original request remains idempotent. Transient/integrity failures before commit do not
persist permanent business receipts. Serialization failure does not roll back a commit.

## Rate limits, security and release gates

New spend bucket10/UID/minute, including accepted duplicate retries and business outcomes.
All new read routes share the existing60/UID/minute bucket with wallet/intent reads.
Existing server-time UTC-aligned fixed windows, atomic contention enforcement, storage-error
fail-closed503, overflow protection, private counters and429 Retry-After remain.503 normally
uses Retry-After5; this does NOT authorize automatic new spending. Bucket retention/cleanup
requirements in backend README remain; no operational cleanup is introduced.

Deny-all Firestore client rules unchanged. No permissive CORS, credentials, raw token/error
logging, financial client writes, cloud resource or automatic deployment changes. Queries
use document keys/unfiltered owner subcollections; no new composite index required.
Production adapters remain unavailable; exported onRequest stays closed for all nine routes.

**Production transport blocker OPEN:** Functions/framework JSON parsing runs BEFORE the
application handler and can generate HTML/error logs without application no-store guarantees.
Strict handler JSON decoding does NOT resolve that platform response/log limitation. Future
clients must treat non-JSON errors as ambiguous, never render/log raw bodies or infer unpaid.
**Audit scalability blocker OPEN:**128 source/allocation limits remain temporary and must be
resolved before production. The128-allocation test uses malformed records, NOT128 valid
reachable histories; catalog remains four eligible permanent items. Production prices
UNAPPROVED, physical acceptance PENDING. All prior Firebase/Play/KMS/IAM, refund/scheduler/
recovery, privacy/retention, callback/key/storage-loss, locale/UI/full-game, device purchase
and Android release blockers remain. Next slice34E.2c.4 client API contracts is separate.

## Verification

New strict JSON/DTO unit and paid API emulator tests, original five API endpoint regressions,
rate limits, real Functions closed-entry/transport tests and affected spending/P2 suite.
Deterministic barriers cover consistent read snapshots during a committed concurrent unlock;
serialization fault after actual commit is reconciled by original requestId without debit
repetition. Test-only Firebase projects/transports/fixtures remain guarded and synthetic.
No Android/GUT/build export, live Firebase/Google/KMS request or purchase acceptance claim.

Native transport note: the SDK omits rawBody for an unframed empty GET. The native adapter
normalizes ONLY native HTTP/1.0 or HTTP/1.1 undefined-body GET requests (verified from
the server request protocol, never a client config field) with absent/zero Content-Length and no
Transfer-Encoding to an empty Buffer. Existing buffers are never discarded; nonzero or
chunked or unknown/HTTP2 missing-body requests still fail closed. Real Functions emulator tests exercise all
four disabled routes. This valid-empty-GET fix does NOT resolve malformed JSON HTML/log
behavior before the handler; production transport security remains an OPEN release blocker.


## Diagnostic relational lifecycle contract

The isolated relational implementation has an explicit internal
`nospace:paid-projection:v2` format. It preserves the immutable historical outcome,
separates the current wallet/right from the original acquisition, and includes
`currentEligibilityVersion` (the monotonic account writer revision). Entitlement
versions count acquisition/revocation events, not current item count. Version-one
DTO/storage validators remain exact; version two is never truncated or presented
as a version-one funding receipt. Current items remain limited to the approved
four item identities. Signed current balances never authorize spending while in debt.

Confirmed full-unit refunds reference the global original purchase. Every affected
original spend is reversed at most once, with exact original grant identity;
a later acquisition is not revoked merely because its item ID matches. Whole-spend
restoration and the one pack debit commit atomically. Debt offsets belong to the
incoming credit/reversal event and do not add a second debit. Ambiguous, partial,
missing-key or conflicting evidence can only decrease eligibility to review; there
is no monetary prorating, automatic repair, earned-fund mutation or support unfreeze.

The refund provider port requires a fresh authoritative re-query. Its live Google/
Voided Purchases adapter, notification polling, support issuer and production
composition are not enabled. The local tests inject a bounded provider and an
explicit trusted diagnostic issuer; a digest is not provider authority.

Reservation recovery holds account and command locks and atomically replaces the
old executor token while recording the durable disposition. Receipt absence or
expiry alone grants no release authority. Only commands born after the lifecycle
extension are eligible. The historical fenced commands are outside recovery scope.

Native retention is contract/test-only: existing encrypted journals retain identity,
owner, payload, counters and observations across restart. A consumed/refund/review
observation cannot authorize deletion, reset a retry budget or grant an entitlement.
No native relational runtime bridge or version-two production route is installed.
All production, real-purchase, worker activation and migration gates remain closed.

## Isolated relational API rehearsal

The shared dispatcher retains Firebase Google principal verification, exact request
schemas, rate-limit injection and the nine existing V1 routes. The legacy factory
continues to use Firestore. A separate explicit factory accepts only a fresh local
`p1_lifecycle_integration_*` deployment and a process-local publication capability.
The production Functions entry remains unconfigured; no deployment or purchase
activation is supplied by this composition.

Relational API transactions check publication and V1 compatibility before business
work. Write checks lock the account before reservation or execution, using the same
account lock as lifecycle writers. A lifecycle event count cannot be renumbered into
the V1 item-count contract. Such incompatibility returns the existing sanitized 503
envelope before new debit, grant, credit or provider work. Internal metrics, format
fields, migration evidence and eligibility revisions are never appended to V1 DTOs.
Credit responses expose the original four credit fields only.

A lost response remains ambiguous. The client reconciles the same operation ID;
there is no automatic second execution, backend fallback or dual financial write.
The local injected limiter is a server-owned admission dependency, not a financial
authority or a new production rate-limit implementation.
