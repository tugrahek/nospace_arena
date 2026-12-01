# Funding lots and explicit historical credit migration

Step 34E.2c.1 is a disabled backend funding foundation. There is no paid spending,
entitlement mutation, refund execution, new HTTP route or automatic migration.
API production wiring remains closed, production origin empty and real purchases disabled.
The mandatory production HTTP transport blocker and physical acceptance remain open.

## Atomic source and identity

`wallets/{uid}/fundingLots/{purchaseId}` uses the unchanged global purchase identity
SHA-256(JSON([packageName, purchaseToken])). No raw token is stored in a lot or migration input.
The original verified purchase, matching append-only credit ledger, consumption outbox
and wallet remain authoritative. Migration validates stored source linkage, not fresh
Google verification or cryptographic reconstruction from a raw token.

Lot schema v1 is closed: schemaVersion, uid, purchaseId, packageName, environment,
sku, catalogVersion, originalCoins, creditedAt, creditWalletVersion, availableCoins,
allocatedCoins. Identity, original catalog amount, ledger credit timestamp and original
credit wallet version are immutable. All amounts/versions are strict safe integers;
amounts are nonnegative and availableCoins + allocatedCoins = originalCoins. No implicit
conversion, balance-based fabrication, unknown fields or allocation reset is accepted.

New credit creates its lot in the same Firestore transaction as purchase, wallet,
ledger and consumption outbox. A commit failure leaves none of these partially written.
Duplicate credit validates any existing lot against original evidence and returns the
historical credit without touching allocations. Missing legacy lots are NOT created by
credit replay; only the explicit migration can create them. A missing/corrupt lot is not
permission to spend or evidence of an unpaid purchase. Credit preserves existing refund-debt
offset semantics; a resulting wallet/lot coverage mismatch is NOT auto-repaired.

## Explicit bounded pre-spend migration

`migrateHistoricalFunding(db, verifiedPrincipal, deployment)` is an internal function,
not a client UID endpoint, operator CLI or startup task. Existing verified-principal
provenance and pinned deployment are required. No production invocation is automatic.
Use localhost demo emulator fixtures only until separately approved operational tooling.

One transaction audits the complete owner history, with a fixed maximum of 128 purchases,
128 ledger entries and 128 existing lots. Queries read at most 129 entries to detect
exceeding the bound. Any excess fails with migration-limit-exceeded; there is no silent
pagination, partial import or fabricated completion. These owner/equality queries use
existing automatic indexes; this slice adds no composite index or index deployment.

All source reads, outbox/tombstone/refund-marker checks, lot reads and prior audit reads
finish before any write. Missing purchase/ledger/outbox, owner/ID/catalog mismatch,
refund/review/tombstone, orphan/corrupt lot, unknown debit history, debt or unexplained
wallet value requires review. Credit versions must form the complete sequence 1..N,
original ledger balances must equal their cumulative credits, and available lot funding
must match current wallet balance. This migrator is deliberately credit-only/pre-spend;
a future debit/refund history requires a separately reviewed migration, never resetting
existing allocations to make it pass. No wallet field/version/timestamp, purchase, ledger,
outbox or entitlement is written by migration, including on error.

Existing lots are retained byte/revision-identically. New lots derive only from original
purchase/ledger evidence. `wallets/{uid}/fundingMigration/current` records schemaVersion,
UID/environment, walletVersion, sourceDigest, lotCount and availableCoins. It is a version-
bound consistency snapshot, NOT spend authority or a replacement for sources. A repeated
unchanged audit performs no writes. Prior evidence is validated against the historical
credit prefix; missing audited lots or corrupt digest fail closed. New credit can make
this snapshot stale; no reader may treat it as permanent readiness. Shared wallet/source
reads make concurrent credit/migration conflict and retry safely. Infrastructure failure
returns only funding-unavailable, never a raw token, URL, credential or SDK exception.

## Future spending and refunds

FIFO is by creditedAt seconds, then nanoseconds, then purchaseId ascending ordinal.
Never use verification time, device time, locale comparison or query insertion order.
A future spend may allocate from at most 32 available funding lots. If the oldest eligible
funding requires more, reject/review the whole action: no partial debit, skipping older
funds, different allocation order or automatic retry with a different purchase. Query/index
selection belongs to the spending slice and must preserve that exact order.

Each future atomic spend must persist allocations tied to original purchaseId and
immutable receipt/ledger IDs alongside debit/entitlement, preserving conservation. Keep
original spending receipts and allocations; refunds use append-only compensating events,
not deletion or rewriting of the original spend. No TTL/deletion/pruning policy is added;
retention/legal decisions need separate approval. Existing full-unit refund/revocation,
review and residual-debt policy remains the IAP architecture contract. This slice does not
claim reconciled refund balances/lots or provide an allocation/release/revocation API.
Catalog prices and any future schema/index changes require their own approval.

Next slices: 34E.2c.2 spending/entitlements; 34E.2c.3 authenticated API;
34E.2c.4 client contracts; then 34E.3 only after those server contracts are ready.
No earned wallet, gameplay, Android/Billing or 8+3 worker budget change is included.

## Spending extension (34E.2c.2)

The separately invoked [internal paid unlock service](paid-unlocks.md) now allocates these
lots atomically with debit/entitlement/evidence. The historical foundation descriptions
above refer to 34E.2c.1; migration remains explicitly credit-only. Every new spending
transaction revalidates CURRENT sources, wallet/funding conservation, allocation evidence
and ledger chain. A migration marker never authorizes spending. Funding/allocation audit
scalability is an OPEN production blocker (separate 128-record bounds with overflow detection).
There is still no API route, client integration, production price approval or activation.
