# Atomic paid unlock foundation (34E.2c.2)

The financial service remains internal; the separately reviewed injected
[paid API foundation](paid-api.md) now exposes its approved DTOs. No production entry
composition, client integration, catalog initializer, migration hook or deployment is enabled. Production prices are NOT approved. The existing
origin stays empty, real purchases disabled, and exported production API fail-closed.
Production transport security and physical acceptance remain OPEN/PENDING respectively.

## Authority and catalog

`PaidUnlockService(db, deployment).purchase(verifiedPrincipal, input)` requires the existing
process-issued Google/Firebase principal and pinned separate-project deployment. UID is
captured from that frozen principal, never an input field. Deployment and closed input are
snapshotted before asynchronous IO. Only `{requestId,itemKind,itemId,catalogVersion}` is
accepted. requestId is exactly 64 lowercase hexadecimal characters. No price, UID, wallet,
funding, environment, ownership or extra field is accepted.

Permanent eligible pairs: character/drag, character/halt, arena/ember, arena/frost. Free
pulse/void, boosts and ad removal are excluded. Local earned prices are test fixtures only;
no approved production price, local balance upload or earned unlock promotion exists.

Server documents:

- `paidUnlockCatalogVersions/{positiveSafeIntegerVersion}`: closed
  `{schemaVersion:1,version,entries:[{itemKind,itemId,paidCoins,enabled}]}`. Positive safe-integer
  prices, boolean enabled, 1..4 distinct supported entries; unknown/duplicate entries fail.
- `paidUnlockCatalog/active`: closed `{schemaVersion:1,version,digest,packageName,environment}`.
  SHA-256 digest binds the canonical version and sorted exact entries. Active pointer,
  immutable version document and deployment are checked inside each new transaction.

This code never creates/updates either catalog document. Future separately approved catalog
publication MUST use create-only version identities, least-privilege IAM and a reviewed
activation process; changing prices/flags means a NEW version. Existing successful receipts
pin the original version and digest; later audits reread that version and reject changes.
An active pointer digest is not a signature against a compromised Admin/IAM operator.
No initializer or default can activate production. Test seeders enforce the localhost demo
project and never ship through `src/functions.ts`.

## Storage and atomicity

`spendId = SHA256(JSON(["nospace:paid-unlock:v1",uid,requestId]))`.
All records remain client deny-all:

- `wallets/{uid}`: existing paid balance/version; earned state is never accessed.
- `wallets/{uid}/fundingLots/{purchaseId}`: original identity and credit fields unchanged;
  update only availableCoins/allocatedCoins.
- `wallets/{uid}/spendReceipts/{spendId}`: create-only historical outcome and request snapshot.
- `wallets/{uid}/spendAllocations/{spendId}`: create-only full purchased receipt evidence,
  including ordered funding pairs and `purchaseIds` for deterministic source reverse lookup.
- `wallets/{uid}/ledger/unlock_debit_{spendId}`: append-only signed delta, cause, resulting
  balance/version and server Timestamp.
- `wallets/{uid}/entitlements/{kind}_{itemId}`: unique paid right, source spend/cost/funding,
  active/revoked/review_required status and account entitlement version at grant.
- `wallets/{uid}/entitlementState/current`: UID/environment/account entitlement version.

A receipt includes schemaVersion, uid, environment, spendId, canonical request, outcome,
debit, price, evaluatedCatalogVersion, catalogDigest, balanceAfter, walletVersion,
entitlementVersion, funding, purchaseIds and createdAt. Only successful receipts have
nonempty funding and positive debit equal to the exact allocation sum and catalog price.
Business failures have zero debit/empty funding; catalog-changed has null price.
Return `{historicalOutcome,currentWallet,currentEntitlement,currentEntitlementVersion}`:
historical evidence never becomes a claim that the current entitlement is still active.
Current wallet/entitlement values are native Firestore domain objects, NOT new HTTP schemas.

All reads precede all writes. New spends read active catalog, wallet, whole bounded source
history, allocations, receipts, entitlements/state, ledgers, outboxes, tombstones and refund
markers. No Play/KMS/Auth network request occurs inside a transaction. Debit, lot updates,
allocation copy, debit ledger, entitlement, entitlement counter and receipt commit together.
Actual emulator commit failure tests verify no partial writes. Transaction retries have no
external effects. Shared wallet and unique entitlement conflicts serialize credit/spend,
same-request and same-item races. create-only receipt/allocation/debit/entitlement writes
prevent overwriting history or charging an owned item twice.

## Complete audit, FIFO and temporary limits

Every new request (including business-result receipts) audits current state, never a prior
migration marker. Wallet must be active and debt-free. Validate original verified purchase,
source credit ledger/outbox, package/environment/owner/amount/timestamps, no tombstone or
refund marker and no review/refunded source. All funding, even exhausted lots, is validated.
Missing legacy lots require explicit pre-spend migration; never infer funding from balance.

Each lot obeys available + allocated = original; amounts/versions are safe integers.
Sum available equals current wallet balance. Allocation evidence sums exactly to each lot's
allocated amount and each original debit. Every allocation must equal its original receipt,
ledger, catalog and entitlement evidence. Account entitlement versions form a complete grant
sequence. The complete credit/debit ledger chain reconstructs current wallet balance/version;
replay each spend against the then-existing sources to verify historical FIFO too.

FIFO sorts full creditedAt seconds, nanoseconds, then ordinal purchaseId. One spend touches
at most 32 source lots. Requiring a 33rd lot rejects the entire request; no partial debit,
old-lot skipping, changed order or automatic alternate purchase.

**OPEN PRODUCTION RELEASE BLOCKER: audit scalability.** Independently cap complete funding
sources/lots at 128 and allocation-evidence documents at 128, querying 129 to detect overflow.
One allocation document represents one spend and contains up to 32 immutable source pairs.
The current four permanent items permit at most four valid grants per owner; the defensive
allocation-document bound is still enforced before processing unknown data. A test with 128
malformed allocations proves integrity rejection rather than truncation, NOT 128 valid
repurchases. Full funding audit with 128 valid sources is emulator-tested. Source purchases
are also bounded at 128; combined ledger bound is 256 (query 257), with exact source/debit
cardinality checks. Entitlements have at most four eligible identities (query 5). There is
no pagination, automatic pruning, synthesized aggregate, or production scalability claim.
Future higher volume/compensating history needs separately reviewed audit/index/summary
architecture and transaction read/latency/size validation before production activation.

## Idempotency and failures

Same `(UID,requestId)` and canonical payload returns immutable historical outcome plus
consistent current projections, without rewriting anything. Different payload is
request-conflict. Valid outcomes are purchased, already-owned, insufficient-balance,
catalog-changed. These outcomes are permanent for that request; changing circumstances
requires a NEW explicit request, not an automatic retry/purchase.

Revoked/review paid rights cannot authorize repurchase. Non-active/debt wallet or source
integrity failures fail closed without a business receipt or financial mutation. Errors
are fixed sanitized codes: invalid-unlock-request, request-conflict, spending-review-required,
spending-unavailable, catalog-unavailable, audit-limit-exceeded, allocation-limit-exceeded.
Infrastructure failures remain transient and never persist a permanent failure receipt.
An uncertain commit/timeout remains ambiguous; future caller reconciliation uses the SAME
request/payload. This service does not implement transport retries or endpoints.

## Refund compatibility and retention

`spendAllocations` can be queried under the verified owner's wallet using
`where("purchaseIds","array-contains",purchaseId)` (automatic single-field array index).
Read exact funding pairs/receipt/ledger to identify affected spends. A future confirmed
full-unit refund reverses each affected permanent paid spend in FULL once, revokes only
that paid right, releases other valid source funding and debits the refunded pack once.
Never restore voided funding as new value, double-reverse a multi-source spend, or change
independent local earned rights. Preserve original receipt/allocation/ledger indefinitely
until a separately approved financial/legal retention policy; no deletion/pruning method.
Future compensation events and reconciliation must extend the audit schema explicitly;
current unknown debit/refund/debt histories fail closed rather than pretending support.
No refund executor, entitlement revocation/regrant API or spending after refund is delivered.

## Validation and next slices

Built-in Node unit tests plus guarded localhost Firestore emulators; no new dependency.
Run `npm run build`, `npm run test:unit`, `npm run test:spending` and affected credit,
verification, migration, worker and rules regressions. Test success is not physical-device
or production acceptance. Existing 8+3 worker budgets and credit semantics are unchanged.
34E.2c.3 authenticated API and 34E.2c.4 client contracts remain separate, then 34E.3.
All prior Firebase/Play/KMS/IAM/transport, refund/scheduler/recovery, privacy/retention,
locale/UI/full-game, device-purchase and Android release blockers remain OPEN.

## P2 type-confusion remediation

Financial equality uses explicit recursive type tags: an SDK Timestamp cannot equal a
matching array, map or string. Both operands are fully checked before comparison, including
unequal branches. Exact seconds/nanoseconds are retained. Only valid SDK Timestamp instances,
plain data objects, dense arrays, strings, booleans, null and safe integers are supported;
cycles, accessors, custom prototypes, unsupported scalars/classes, sparse/augmented arrays
and malformed timestamps fail closed. Depth/node budgets bound this internal comparison.

Debit ledgers independently validate closed cause/record schemas, signed safe-integer delta,
nonnegative balance, positive version and timestamp before authoritative receipt matching.
Audit receipt copies and idempotent replay allocation copies each run strict receipt schema
validation before equality; a comparison does not replace source/owner/ledger validation.
Malformed evidence creates no financial mutation or successful request receipt.

The existing 128-allocation test limitation above is unchanged: 128 malformed documents
exercise integrity rejection; 129 exercises limit rejection. The four-item permanent
catalog does NOT provide 128 valid reachable spend histories, and no such coverage is claimed.
Audit scalability remains an OPEN production blocker; no catalog expansion or activation.

## Authenticated API extension (34E.2c.3)

See [exact paid API contracts](paid-api.md). Receipt lookup reuses strict replay checks in
a read-only transaction; POST alone calls the atomic purchase method. Wallet presence
metadata is internal only, never a fabricated timestamp/ownership claim. Financial writes,
FIFO, P2 validation and all limits/policies above remain unchanged.34E.2c.4 client contracts
remain separate; no production transport/catalog activation or release acceptance claim.
