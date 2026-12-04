# Shadow financial audit — 34F.1b.1

Status: implemented local observer, pending independent security review. No production authority,
migration, cutover, financial writes, new schema/index, dependency, endpoint or background hook.

## Capability and snapshot boundary

auditFinancialHistory(db, principal, deployment, options) requires the existing process-issued
Google principal and pinned environment/project. It snapshots UID/environment/options before IO,
and runs only get/getAll/query operations in one SDK read-only transaction. It does not call any
financial service or external Auth/Play/KMS provider.

The adapter enumerates all owner lots, purchases, allocation copies, ledger, entitlements and
receipts, in document-ID order with bounded pages. It reads entitlement state, referenced immutable
catalog versions, source outboxes/tombstones, and refund absence for every source purchase.
Every page and document must have the initial snapshot readTime. Cursor/ID/path ordering,
duplicate records and invalid termination are rejected. A final read of wallet/state must exactly
match the captured initial values. Captured data is detached/frozen; mutable reader aliases cannot
rewrite prior observations.

A valid old pinned snapshot is not inconsistent simply because a concurrent transaction commits
later. observedReadTime is returned separately; the report is not a freshness guarantee. Comparing
a previously saved checkpoint explicitly rejects different wallet versions or conflicting content.
Custom ShadowReader implementations are offline/test capabilities, not authentication or cryptographic
proof that a reader returned every record. The real adapter relies on Firestore snapshot semantics.

## Financial validation

This is a complete bounded cold audit, not a faster financial authorization path. It:
- validates original purchase/credit identity, package/environment/owner/amount and exact lot fields;
- checks all sources including exhausted lots, source outbox/lease validity, no review/tombstone/refund;
- preserves safe-integer arithmetic, original=available+allocated and sum(available)=wallet balance;
- reconstructs every ledger version/balance and the then-existing source pool;
- verifies historical FIFO using full seconds/nanoseconds and ordinal purchaseId;
- binds allocation copies to original receipt/debit/catalog/unique active right;
- validates all business receipts, historical balance/entitlement versions and eligible catalog results;
- reconstructs source-to-spend/amount links and commits them in refundTraceDigest.

No balance-derived repair, pruning, aggregate lot synthesis or cancellation/rollback/retry behavior
is introduced. Existing receipts, allocations and source IDs remain at their original paths.
Refund/compensation/debt/review histories are rejected rather than pretending to implement a
refund/reversal/regrant executor. The four permanent eligible rights remain the only valid grants.

The audit's ledger/FIFO reconstruction has no lifetime128-source/256-ledger scan bound. It retains
the actual V1 receipt schema and maximum32 source pairs per successful spend. A33-pair receipt
remains invalid; lifting that bound requires a separately approved representation and authority.
Likewise128/129 malformed allocation records exercise integrity rejection, not128 valid grants.

## Canonical checkpoint and trust

The in-memory checkpoint format is nospace:shadow-audit:v1, with authority=none and trustedRoot=false.
No checkpoint is persisted to Firestore. V1 fundingMigration/current is never spending authority.

Canonical encoding tags null/string/boolean/safe-integer/object/array/Timestamp separately, sorts
object keys, preserves array order, negative zero and timestamp nanoseconds, and rejects cycles,
accessors, sparse/extra-property arrays, symbols, exotic prototypes and unsupported data.
Evidence is domain-separated, path-bound and sorted independently of page size. Missing point
records are explicit. Refund absence is included for the enumerated source identities.
Canonical checkpoint content includes scope, observed financial versions/totals/counts and evidence/
reverse-trace digests; checkpointDigest commits that closed content. Costs/readTime are excluded.
Verification validates both checkpoint shapes, conservation/cardinality constraints and self-digests
before exact comparison or stale-version detection.

These SHA256 digests are integrity comparisons, NOT signatures, trusted roots, complete-tamper
attestations or permission to spend. Coherent malicious rewriting/omission by a privileged operator
or custom reader is outside this observer's trust. A later cutover must separately establish
immutability/writer fencing and prove equivalence to the full audit; periodic scans cannot silently
replace synchronous corruption detection. Keep checkpoint payloads private; they contain UID.
No historical contents, tokens, UID or SDK causes are logged by this module.

## Bounded resource costs

Defaults: pageSize64, maxDocuments20000, maxPages4000, maxBytes32MiB, maxElapsedMs60000.
Hard option ceilings: page256, documents100000, queries10000, bytes128MiB, elapsed60000ms.
All budgets must be positive finite safe integers; unknown/accessor options are rejected.
Document budgets are checked before point IO; page limits shrink to remaining document capacity.
Refund checks batch10 source IDs with limit1 (any result rejects). There is no unbounded queue.

documentReads counts returned point/page documents, including missing requested points and repeated
closing reads. queryCalls includes empty page/refund queries; pointCalls counts bounded getAll calls.
These are logical application counters, not Firestore billing, wire bytes or storage index costs.
canonicalBytes counts type-tagged DATA encodings charged during reads, not paths/protocol overhead.
peakHeapBytes is absolute sampled Node heapUsed, not isolated incremental memory, native RSS or an
OS high-water mark. elapsedMs is monotonic observer time, includes waits and may include OS suspension.

Budget checks surround IO and validation. They do not cancel an already issued SDK call or guarantee
a hard wall-clock interruption of synchronous work. One document can require encoding before its
byte budget is rejected; SDK documents have Firestore size limits. The full working set remains in
memory: O(N) documents/bytes, O(N log N) sorting, and per-grant FIFO replay. This is not production
latency, contention, throughput or long-lived wallet usability acceptance.

Final measurements and exact source/dependency fingerprints: local step34f1b1 validation manifest.
Final shadow-unit diagnostics:2048 synthetic valid credit lots,10244 document reads,
307 queries,66 point calls,3803350 canonical bytes,500.65ms,72.86MB absolute sampled heap.
The actual emulator129/257-credit runs also record counters/time/heap in their local log. No fixture
fabricates extra eligible rights. These machine-local measurements are not service-level objectives.

## Verification and reuse

Run with installed dependencies, guarded localhost demo-nospace-wallet Firestore only:
- node node_modules/typescript/bin/tsc -p tsconfig.json
- node --test dist/test/financial_audit.unit.test.js
- firebase emulators:exec --project demo-nospace-wallet --only firestore --config firebase.json
  "node --test --test-concurrency=1 dist/test/financial_audit.test.js"

New tests compare valid small histories against the actual V1 audit and large histories against an
independent BigInt conservation/sequence oracle. A balanced wrong-FIFO history, exhausted-source
corruption, missing/conflicting catalogs/receipts, nanos conflicts, refund markers, pagination/readTime/
closing-version faults, finite budgets, stale/forged checkpoints and sanitized errors are covered.
No-write assertions compare financial snapshots including updateTime; only guarded test fixtures
write. Existing funding/spending/credit/API/outbox regressions are selected as relevant; unaffected
evidence may be retained only with verified dependency fingerprints and unique identity accounting.
npm scripts are deliberately unchanged under this five-file scope; new tests require explicit commands.

All existing production gates and acceptance blockers remain OPEN. Production origin EMPTY,
financial POST mock-only, REAL_PURCHASES_ENABLED=false, legacy entry disabled and worker8+3 unchanged.
No Android/Godot/UI/Auth changes, deployment, Docker build, cleanup or Git integration.

## Primary references

- https://firebase.google.com/docs/firestore/manage-data/transactions
- https://firebase.google.com/docs/firestore/transaction-data-contention
- https://firebase.google.com/docs/firestore/quotas
- https://firebase.google.com/docs/firestore/query-data/queries
