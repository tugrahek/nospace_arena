# Shadow financial audit — 34F.1b.1

Status:34F.1b.1 accepted observer;34F.1b.2 emulator-only shadow index with durable capture confirmation.
No production authority, financial migration/cutover/writes, V1 schema changes, dependency, endpoint or background hook.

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

## Shadow funding index and migration — 34F.1b.2

This emulator-only foundation has no endpoint, startup hook, scheduler, financial write or V2
authorization path. V1 services, audit/spend limits, receipt schemas and worker8+3 are unchanged.
All production/migration/cutover acceptance gates remain OPEN. No new dependency or deployed index.

The format1 index has two immutable, deterministic fanout32 trees: all original funding sources,
including exhausted sources, and exactly the sources with positive available coins. FIFO uses full
seconds/nanoseconds and ordinal purchase ID. Nodes bind kind/level/position, ordered bounds,
counts and conservation totals. Membership paths contain at most one leaf and two ancestors.
Membership is relative to a supplied observed root; it does NOT prove historical completeness.
Completeness is checked by exact reconstruction from the same fully audited source snapshot:
one source per original purchase ID, and a bijection between positive sources and active leaves.
No source identity, receipt/allocation or refund reverse reference is synthesized or rewritten.

captureFundingSnapshot uses the accepted auditFinancialSnapshot validator with an actual SDK reader.
Every financial page/point group is a separate read-only transaction of at most32 documents, pinned
to the first readTime. The observer itself verifies every returned page/document time. A durable
readTime is written before proceeding beyond the first group; resumed capture can never select a
new time. Its canonical checkpoint and streamed full-source digest bind the stored source leaves.
The actual adapter is authenticated and deployment-pinned, and checks both environment variables
and the installed SDK's resolved servicePath=127.0.0.1,port8080,ssl=false,default database before IO.
Only the registered demo-nospace-wallet/test database is accepted. The internal SDK setting check
is version-sensitive and must be reverified before dependency upgrades.

All writes are beneath shadowFunding/{scopeHash}/generations/{opaqueJobId}, plus the scope control
document. The scope hash binds UID, environment and project. The service object is frozen. Fixed
errors have no SDK causes, tokens, UID or historical contents. Callers cannot select arbitrary paths.
begin allocates a monotonic sequence/epoch or reclaims an expired lease. Every subsequent write
reads control+job, verifies owner/epoch/expiry, checks cumulative budgets and rechecks the original
lease deadline before committing. Chunk IDs/content are deterministic within a generation;
identical replay is a no-op on node documents, conflicting content quarantines the candidate.
The job plan stores only bounded chunk IDs/hashes; detailed summaries stay in the tree nodes.
No automatic deletion, overwrite of conflicting nodes, financial retry/cancellation/rollback or GC.

States: CAPTURING -> SEALED -> VERIFIED -> PUBLISHED; integrity conflicts -> QUARANTINED.
SEALED alone is ineligible: build, publication, replay and epoch reclamation require a durable
capture confirmation. The sealing transaction stores an owner/epoch-bound random nonce. Only the
original invocation, after observing that seal's successful SDK acknowledgement inside45s, can create
its confirmation. The confirmation binds scope, generation, nonce, sealing owner/epoch, pinned time,
index root, wall observation and conservative monotonic elapsed time with a domain-separated digest.
Closed shape, timing and digest checks are enforced again at build and atomic publication. This digest
detects integrity conflicts; it is not a signature, trusted root, financial authority or freshness claim.
The confirmation write itself is fenced, single-attempt and separately accounted. It may persist after
the observation window; it records an already-observed timely capture, never extends its deadline.
Failed/uncertain confirmation returns no success. Recovery may use a confirmation only if a subsequent
read actually finds valid durable evidence. A crash before it persists leaves an ineligible generation.
No replay, restart or new epoch can manufacture confirmation from SEALED metadata. Unconfirmed or
legacy shadow metadata is retained and rejected; an explicit new generation is required, not repair.
Incomplete capture must resume at its old readTime within the allowed window or remain unpublished;
an explicit new job can start a new observation. After sealing, all original source leaves are durable
and building/verification can resume without accessing financial state. Full reconstruction checks
their source digest and the auditor's totals/counts; stored trees are enumerated to reject missing,
extra or changed nodes. Publication revalidates stored content, then changes pointer+job status in
one fenced transaction. Sequence and readTime cannot move backwards; stale leases cannot publish.
Published node documents and previous generations are retained. Independent privileged rewriting
of coherent metadata/content is outside this emulator observer's trust, just as in34F.1b.1.
inspect provides authenticated metadata-only recovery when a successful publication response was lost;
these diagnostic metadata reads are outside the migration work counters and access no financial data.

Published records always say authority=none,trustedRoot=false,freshness=unclaimed. Credit/spend,
business receipts and worker review after the pinned observation do not invalidate that historical
observation or make it current. Wallet.version alone cannot fence review/receipt changes. No V1
writer is changed here: a future authoritative cutover requires separate IAM, trusted-root and fencing
design covering every relevant financial/catalog/outbox/review/refund/tombstone writer.

Hard local budgets: page32; sources2048; logical reads50000; shadow write operations4096; per-job
shadow documents512; canonical shadow document32KiB; conservative write request1MiB; combined
charged bytes32MiB; capture45s; whole job15min; renewable lease30s. Each write transaction reads
at most3 documents and writes at most3, below the approved64-read/4-write envelope. Financial
getAll/query groups are at most32. Charged reads reserve full query limits (including empty pages),
requested missing points and control/job/node reads. Bytes include input encodings and shadow
writes plus1024 bytes per write request for accounting margin. Charges are durable before financial
or bulk shadow reads; resume reuses the original counters, start time and all fixed caps.
Financial input also has a32KiB canonical per-document cap. Before each read, a token-bound worst-case
input reservation is durable. Only unused capacity settles once, together with the next reservation.
Observed bytes stay charged. Financial and bulk shadow-node inputs both reserve their conservative
32KiB-per-requested-document maximum before SDK dispatch. Shadow enumeration reserves the full page
limit, including an empty page. A crash/reclaim abandons the settlement token without refund, retaining
the full prepaid charge; it cannot manufacture budget. Settlement refunds only known unused bytes,
once and under the same owner/epoch/token. An unsettled reservation blocks another read; an explicit
begin/epoch reclaim is required after uncertain delivery or accounting failure. A lost settlement
response never authorizes a second refund. Competing calls cannot share an input reservation.
Four reads, two writes and128KiB are reserved within those caps for a terminal quarantine record.
A refused charge terminates the candidate rather than allowing repeated resume attempts to reread
the same over-budget group. Input bytes are measured after SDK delivery/encoding; one rejected group
can arrive before that check, is not a published result, and is never retried within that generation.

Counters bound logical reserved application work, not Firestore billing/wire/index costs. Failed
reservation transactions cannot persist charges; SDK/gRPC retry/failed-call costs are not a billed-cost
guarantee. Read/write transactions disable application transaction retries (maxAttempts1). Under
contention both contenders may abort; retry requires a new explicit call, never an unbounded queue.
The45s conservative capture window is stricter than the service's documented historical-read window;
the installed SDK's readTime comment still describes60s. Real emulator tests must prove pinned-read
behavior. Expiry errors never fall back to latest data. Budgets do not interrupt an issued SDK call or
synchronous encoding. Capture checks elapsed monotonic time and wall/snapshot age again after
SDK/accounting/pin waits, after final settlement and source encoding, and around source-chunk writes.
The fenced SEALED transaction checks the same45s window after metadata IO and immediately before
staging writes; a late acknowledgement fails the caller's next check and cannot create confirmation.
Expired/unconfirmed captures remain ineligible even when the seal applies late, the response is lost,
the process crashes, quarantine RPC fails or another epoch takes over. Quarantine is diagnostic
isolation; successful cleanup is never the eligibility gate. Issued SDK calls cannot be force-cancelled,
and failed quarantine cannot promise a terminal record, but absent confirmation still blocks build
and publication. Epoch/lease fencing prevents a stale writer from confirming another owner's seal
or replacing a newer root. These are local writer-observation guarantees, not a server-clock SLO.
Full audit/index reconstruction remains O(N) memory, not production scalability acceptance.

Focused tests must cover 0/1/31/32/33/128/129/256/257/1024/2048 sources,2049 rejection, exact
budgets and boundary+1, membership tampering, independently expected source sets/BigInt totals,
same-snapshot resume, crash/replay, owner/epoch/expiry fences, contention, stale publication,
previous-generation preservation, quarantine without deletion, namespace/transport isolation and
real V1 spend/credit/outbox-review interleavings. Local ignored manifests hold measured resource
costs, final source/compiled/dependency fingerprints and reconciled unique passing identities.

Historical pre-P2 measurement, superseded for changed paths:2048-source emulator migration had
12633 reserved/logical reads,1544 shadow write operations,
136 shadow documents,17292555 charged bytes,52892.477ms from begin completion through publication;
91409304 heapUsed bytes sampled at completion. This is the whole migration, not the45s financial
capture phase and does not establish capture45s compliance; sealed work uses the15min job budget. Initial
per-read accounting exceeded45s and failed closed; limits were not relaxed. Token-bound prepaid
input accounting removed redundant transactions. Timings/heap are machine-local observations,
not billing, isolated peak RSS, production throughput or a long-lived-wallet usability acceptance.

P2 regressions use a registered SDK identity with detached in-memory transaction snapshots,
explicit IO fault points and controlled clocks. They reproduce pre-reservation dispatch, lost/failed
settlement, repeated epoch reclaims, concurrent readers,46s final accounting/source acknowledgement,
and44999/45000/45001ms sealing boundaries. A separate monotonic check prevents a wall-clock adjustment
from extending the local invocation budget. Real129/2048 emulator tests now report captureMs and
snapshotAgeMs separately from full migration time; final local manifests hold the current results.

Earlier P2 emulator measurements:2048 sources captured in35513.727ms (snapshot age35447ms),
whole migration43026.9503ms,12633 logical reads,1544 writes,136 documents,17294249 charged bytes,
155329488 sampled completion heap bytes.129 sources captured in2545.7864ms (snapshot age2474ms),
whole migration3470.7322ms,1081 reads,156 writes,14 documents,1040523 bytes. These are local observations,
not production capacity, billing or peak-memory guarantees. No limit was raised.

The final deadline regression additionally injects the exact late SEALED commit plus failed quarantine,
then independently tries build, publication, capture replay and restart/epoch takeover. Separate cases
lose the seal response, fail confirmation before commit, lose its response after a successful commit,
and corrupt each confirmation binding. Only a valid persisted timely confirmation permits recovery.
Earlier measurements above remain historical; final validation evidence contains the confirmed flow.
Latest confirmed flow:2048 capture32739.5807ms (snapshot age32648ms),whole38940.8926ms,
12635 reads,1546 writes,136 documents,17384991 charged bytes,151582952 sampled completion heap.
129 capture2590.2435ms (age2515ms),whole3386.3412ms,1083 reads,158 writes,14 documents,1058440 bytes.
Confirmation adds exactly one fenced metadata transaction; all original caps and production gates remain.

## Shadow FIFO segments (non-authoritative experiment)

The emulator-only segment mirror uses a separate `shadowSegments` namespace, never V1 wallet,
lot, ledger, receipt or entitlement writes. It exposes no endpoint/scheduler/provider integration.
Every result retains `authority:none`, `trustedRoot:false`, `freshness:unclaimed`. No financial
cancellation, rollback, automatic retry or reconciliation contract changes. SDK commit failure
can remain ambiguous: explicit replay of the same request resolves its original shadow receipt.

The accepted full historical auditor first validates a coherent read-only transaction snapshot.
The exact same captured lots, checkpoint and readTime reconstruct both accepted funding trees;
an optional candidate must match every node, not merely its Merkle root. Only a process-local
opaque capability carries that detached immutable verified generation. This proves consistency
with supplied evidence, not authenticity, live freshness or protection from coherent privileged
rewrites. SDK cancellation, clock/capture latency and snapshot retention remain limitations.

The active tree represents available coins as one ordered prefix space. A debit consumes exactly
`[cursor,cursor+price)`, decomposed into maximal complete subtrees and boundary source fragments.
Ordering retains seconds, nanoseconds and ordinal purchase IDs; source identities and exhausted
sources survive in the all-source tree. Proofs bind root/generation, version, start/end and exact
canonical decomposition. Verification uses the previously complete generation, not proof hashes
alone. Receipt proof digests can be reconstructed from immutable evidence; no >32-lot V1 receipt
is fabricated. Initialization is O(N) time/memory and full historical reads, separate from the
bounded transaction. This is not a constant-cost financial audit or a production capacity claim.

A scope's first committed generation is permanent in this foundation. Every different generation
is rejected for new allocations, even an apparently equivalent refresh: no cursor reset, automatic
handover or credit synchronization. Request IDs are keyed by scope, without generation in the key.
Same-ID/same-body replay returns the original receipt before a candidate-generation check;
changed bodies conflict. A stale proof cannot spend a different cursor/version. Catalog evidence
is immutable per scope; receipts retain its full four-entry contents and digest/price binding.
Historical V1 entitlements seed the shadow ownership set and cannot be granted again.

The SDK transaction atomically writes exactly four documents: state/debit/receipt/grant. Creation
preconditions and the common state version fence concurrent writers; maxAttempts=1 means contention
may reject either caller. No waiting queue or automatic retry exists. Before a new allocation,
all earlier shadow receipts/debits/grants and their complete chain/proofs are checked. With at most
four distinct eligible items, at most three earlier triples exist: 2+3*3=11 reads, below the approved
12-read ceiling. Replay uses four reads and zero writes. Refund inspection is a separate read-only
snapshot: pinned generation/version/count/end chain, contiguous sequences and intervals, complete
receipt/debit/grant mirrors, exact catalog prices and reconstructed proof digests. Missing, duplicated,
reordered, stale or early-terminal pages return no partial matches. Known exhausted baseline sources
return no new shadow matches; original historical refund allocation links remain V1 evidence.

Hard local budgets: 2048 sources; 128 canonical descriptors; five unique opened nodes (two boundary
paths, height <=2); proof 192KiB; each encoded document 32KiB; request 1MiB; transaction <=12 reads/
4 writes. Trace page <=32, <=128 receipts, <=1MiB encoded output, although the real four-item catalog
permits at most four positive shadow receipts. Overflow rejects the entire operation before staging
writes; never skip old lots, split a debit/grant or silently raise a cap. Read-only SDK calls may
outlive a logical timeout; logical bounds are not SDK billing/wire retry bounds. O(N) initialization
uses the auditor's existing 20000-document/32MiB/45s limits. Failed initialization creates no shadow
state; there is no durable capture/resume claim or cumulative migration accounting in this allocator.
After process restart, the same complete historical evidence must be verified again; unavailable
or expired evidence fails closed, never silently selects a newer generation. Migration confirmation,
trusted writer fencing, safe generation handover, production authority and cutover remain OPEN.

Independent tests use a flat BigInt oracle, reachable catalog-credit histories and no more than four
distinct entitlements. V1 comparisons occur only inside its valid <=32-lot allocation boundary.
Larger pure allocation intervals model proposed shadow prices, not impossible persisted V1 grants.
Emulator tests cover >32-lot debit, contention, replay, crash-response recovery, poisoned create
preconditions, historical entitlement protection, missing mirrors and generation rejection. Resource
measurements are local observations, not production SLOs or isolated peak-memory measurements.

Proof intent additionally binds the full request and catalog digest to its scope; a pure interval
proof is not a shadow purchase proof. Equal prices cannot permit request/catalog substitution.
Final local measurements: the2048-source two-partial-boundary proof uses5 opened nodes,126
descriptors and96080 canonical bytes. The fourth distinct grant uses11 document reads/4 writes;
receipt1641 canonical bytes/state755 bytes. The2048 accepted audit observes10244 document reads,
403 query calls/130 point calls,3772624 canonical bytes and16416.1338ms; process heap samples peak
at163663176 bytes. Fixture seeding plus full initialization takes20366.7198ms; allocation/proof,
source lookup and complete reverse trace together445.2739ms. The129 audit observes649 reads,
31 queries/11 point calls,237662 bytes and774.0764ms. These are logical counters, not billing or
wire attempts; read-only SDK behavior can differ. Capture/migration deadline eligibility is not
conferred by this experimental process-local capability and no durable generation is published.

## Persistent shadow V2 transition model

This emulator-only model starts at an explicitly empty synthetic origin. V1 remains authoritative;
`authority:none`, `trustedRoot:false`, `cutoverEligible:false` are invariant. It does not import V1
balances, migrate a financial wallet, publish catalogs, verify Play purchases, or expose an endpoint.
Synthetic credit values and stress debits are model inputs, not new products/prices or extra grants.

Content-addressed B+ nodes have at most32 entries and height5. A consumed reference sets remaining
capacity to zero while retaining the original node hash, source identities and original amounts.
Partial spending copies the oldest-available boundary path. Late insertion materializes inherited
consumption before copying/splitting; previously consumed capacity cannot reopen. Allocated amounts
are exactly original minus remaining at each source, including inherited consumption. Old roots retain
their original interpretation. Global synthetic purchase identity registration prevents a purchase ID
from being reintroduced with a different timestamp, owner or generation.

Every immutable root binds scope, epoch, sequence, wallet/entitlement versions, receipt count, full
catalog and receipt chain. Handover advances epoch without resetting sources, versions, ownership or
request identities. Deterministic planning retains all four outcomes and zero-debit receipts. Scope-wide
request replay returns the immutable original outcome and separately validated current projection;
changed command content conflicts. V2 format2 is deliberately not a V1 funding-array receipt.

One guarded localhost demo Firestore transaction commits head, immutable root, nodes, wallet mirror,
event/receipt, financial ledger and applicable grant/global purchase registration. All reads and full
budget checks precede SDK writes. Callbacks have no external effects, randomness, provider calls,
service-state mutation or wall-clock business decisions. `maxAttempts:1`; contention may reject all
callers. Lost responses require explicit read-only lookup; no automatic financial retry, cancellation,
repair, old-root fallback or V1 fallback exists. Create preconditions and caller observation CAS reject
partial restore/stale writers. The observation is not an independently authenticated monotonic anchor.

Refund inspection reads every event from root0 to a pinned current head across epochs. Each page
checks current head equality, contiguous versions, original receipt/event/root/ledger/grant mirrors,
global purchase registration, deterministic transition/FIFO, source deltas and terminal head/chain.
No partial result escapes. Page size<=4; changed heads restart only by explicit caller action. Total
work is O(T log N), not constant; source lookup and warm updates are O(log N). Tree construction and
independent full cold decoding are O(N). Original roots and evidence are never compacted or deleted.
No refund, debt, revocation or regrant executor is supplied.

Hard model limits:1,000,000 sources and transitions;96 logical document reads/48 writes per transaction;
16KiB canonical document;256KiB opened-node proof/320 descriptors;1MiB combined canonical read/write
payload plus written path bytes. These include missing/duplicate logical reads and node create checks.
They are conservative application counters, not Firestore wire/index/billing measurements. Peak RSS
for the synthetic million-source test must be<=2GiB. Overflow fails atomically; no oldest-source skips,
split financial commit, pruning or silently raised budgets. Cold model scale is not durable million-
source emulator seeding, authenticated migration, production throughput or a latency SLO.

### All24 obligations: model evidence and remaining blockers

Every row remains OPEN for financial equivalence/cutover. Local model tests can support only the
stated experiment. No artifact hash, root equality or contract dossier can mark these discharged.

| Obligation | Model evidence target | Remaining blocker |
| --- | --- | --- |
| threat-equivalence | Explicit scoped claims and unread-history counterexample | No weaker model relabeled equivalence |
| complete-bootstrap | Empty synthetic origin only | Complete trusted same-snapshot V1 bootstrap absent |
| root-authenticity | Content/schema/scope and parent binding | No trusted origin or independent verifier |
| monotonic-anchor | Expected-head CAS and partial-rollback rejection | Coherent restore, equivocation, key lifecycle unresolved |
| corruption-equivalence | Read-path hash/mirror/re-execution failures | Unread raw evidence mutation/deletion not synchronously detected |
| every-writer-fenced | Emulator head CAS only | V1, IAM/Admin, operator, legacy and provider writer closure absent |
| eligibility-atomicity | Atomic synthetic ownership/head mirrors | Live refund/review/tombstone/catalog/identity fencing absent |
| atomic-credit-spend | Emulator source/tree/wallet/ledger/receipt/grant atomicity | V1/production integration and external ambiguity protocol absent |
| exact-conservation | Independent BigInt source/aggregate differential tests | Not arbitrary production histories or trust evidence |
| historical-fifo | Original root provenance, late credits, independent ordering | Audited financial bootstrap and live eligibility absent |
| source-identity | Global synthetic identity and retained immutable nodes | Real verifier/catalog/refund evidence integration absent |
| cross-generation-lineage | No-reset handover, immutable old roots, CAS | Trusted publisher/financial migration absent |
| scope-idempotency | Purchase/request replay and body conflicts across epochs | Cross-service/recovery/production identity integration absent |
| receipt-outcomes | Four outcomes, zero debit and current projection | Real API/client/reconciliation adapters absent |
| receipt-compatibility | Separate format2; V1 unchanged | Storage/API reader version approval and integration absent |
| refund-trace | Complete pinned cross-epoch event/root traversal | Live refund invalidation and real refund/debt executor absent |
| snapshot-completeness | Pinned trace pages and immutable root lineage | Trusted V1 capture/resume and45s accounting not changed/proven |
| migration-eligibility | Empty origin cannot adopt/reset existing state | Financial resumable capture/build/reconciliation absent |
| activation-eligibility | All authority flags remain disabled | All production activation prerequisites remain open |
| recovery-eligibility | Read-only lost-response lookup; reject partial restore | Independent anchor/key recovery and approved compatible fallback absent |
| integrity-availability | Read evidence must exist and hash-match | Unread historic availability and durable external retention unproven |
| resource-contention | Logical IO/size caps, create failure and race tests | Wire/index/lock/capacity and production contention unmeasured |
| long-lived-wallet | Synthetic million-source and incremental path copying | Finite caps; O(T log N) trace; durable cold audit/migration unproven |
| independent-review | Frozen fingerprints and separate read-only phase | Model acceptance does not discharge integration/security gates |

Signatures, hash equality, counters beside mutable records and periodic audits cannot detect arbitrary
unread historical mutation at each new spend. Coherent privileged rewrite/restore is not authenticated
by this model or by V1 cross-checks. No signing/witness infrastructure or new trust assumption is
introduced. All previous production/manual/device/provider/IAM/recovery gates remain disabled/open.

Local final measurements:22 model tests,101 independent BigInt/scale tests and28 real emulator
cases PASS (151 unique current identities).100 seeds x1000 differential transitions compare every
source with an independent BigInt ordered model. Synthetic1,000,000 sources:32,269 stored nodes,
height4; cold build277999.5764ms; warm prefix debit25.493ms/3 changed nodes/33313 proof bytes/
96 descriptors; late insertion7 changed nodes; peak process RSS768094208 bytes. These observations
are not production timing/throughput guarantees. The33-source format2 debit measured21 reads/
10 writes,27842 canonical read bytes/14609 write+path bytes,14952 proof bytes/51 descriptors;
complete34-event refund trace1119 logical reads. Fourth grant independently instrumented SDK
get/create/set calls exactly matched25 reads/9 writes,23014 read bytes/10011 write+path bytes,
2472 proof bytes/8 descriptors. Logical costs exclude transport/index overhead and SDK wire retries.

### Snapshot immutability follow-up

Before the first await, transition() detaches and recursively freezes its bounded Head/command/
ownership metadata. It independently detaches/freezes the returned head/receipt/ownership graph.
Caller-owned previous state remains mutable without changing the captured transition or returned
result; returned objects cannot mutate prior state. Root references contain only hashes/summaries,
not funding nodes: the existing content-addressed DAG and O(log N) boundary-path updates are unchanged.
Three controlled-barrier/reference-mutation regressions fail against the original code and pass with
this fix. A fourth new test measures unchanged source1/33/2049 path reads and copied nodes1/2/3,
proof bytes390/9998/21465 and descriptors1/34/67 before/after the fix; all original nodes and unchanged
sibling identities survive. The28 affected emulator cases retain identical encoded/IO budgets,
including fragmented debit21 reads/10 writes and independently instrumented fourth grant25/9.
Final targeted evidence is26 model+28 emulator CURRENT PASS;875 unaffected retained identities
(101 fingerprint-identical tree/oracle/scale,774 prior) yield929 unique identities, exactly four beyond
the original925 inventory. No new full-suite or million-source rerun is claimed. All24 cutover
obligations remain OPEN; V1 stays authoritative and authority/trust/cutover flags remain disabled.

### Step 34F.1b.4c.4: registered shadow migration fencing (emulator only)

New migration jobs use format2 and require the existing installed, registered DB/UID/environment
writer enrollment. Unknown, never-enrolled and policy-only profiles cannot start this flow. The
adapter exports evidence from an opaque pin; it never imports JSON as a trusted capability.
Each job retains its creation observation C: both complete policy/scope controls, registration IDs,
epochs, eligibilityVersion and SDK commit revisions. A new trusted pin on lease recovery must
equal C completely. It cannot refresh C, readTime, original start time or accumulated reservations.
Migration owner/lease epochs remain separate from financial epochs. Restart still requires trusted
server composition to restore the expected enrollment; no production issuer or recovery manifest
is supplied here.

The initial wallet/entitlement read and C validation share one read-only transaction. Subsequent
financial pages retain the same audited readTime, including resumed captures. The first group
prepays eight reads rather than two; the six extra metadata slots remain conservatively charged
and cannot be refunded as unused financial document bytes. SDK failures retain all uncertain
prepayments. Fixed readTime, original sources, full audit and existing immutable index algorithms
remain unchanged. Later financial writes do not corrupt that historical observation.

Live C is checked in the transaction for begin/reclaim, capture/build/publish entry, SEALED,
confirmation, VERIFIED and publication. Intermediate node, reservation, accounting and lease
writes are shadow persistence, not financial mutations: no writer receipt, no prepare/apply and
no financial eligibilityVersion advancement. Such work may finish after financial invalidation;
it cannot qualify or publish because the next qualifying transition requires unchanged live C.
Quarantine only narrows a job under its existing migration lease; failed quarantine is never an
eligibility mechanism. There is no deletion, repair, automatic requalification or fresh-pin retry.

Seal acknowledgement must still be observed inside the original 45-second capture window.
A durable SEALED record without the original writer's timely acknowledgement cannot manufacture
confirmation on replay, restart or ownership takeover. The version2 confirmation commitment binds
C and the fixed-size historical parent commitment as well as the original scope, job, readTime,
nonce, sealing owner/epoch, root and timing proof. A durable timely confirmation survives its own
lost response and can be reused only while its immutable C remains current.

After full source/tree verification outside the final transaction, publication commits the exact
candidate identity (scope/job/sequence/readTime/head/source+active summaries/plan/seal/C/parent).
The final transaction rereads control and job, verifies the exact validated candidate, live C,
expected parent, original lease after awaited reads, confirmed capture and monotonic ordering;
it writes job phase and pointer together. Registered transactions use maxAttempts1. A financial
writer committed first makes C stale and publication aborts. A later financial writer advances
the watermark and leaves the earlier pointer historical. Pointer replay cannot refresh C.
An identical publication still performs existing shadow accounting/lease writes; it is not a new
financial effect. Lost publication ACK is inspected from durable metadata, not inferred absent.

Format1 jobs are inspect-only and cannot be upgraded, resumed, sealed, verified or published.
Existing legacy pointers may remain historical parents of an explicitly new format2 job; original
jobs/nodes are preserved. A new pointer includes format2/C/seal/parent and remains authority:none,
trustedRoot:false, freshness:unclaimed. Metadata is never a current eligibility proof by itself.

Publication assumes immutable nodes through this service plus the existing owner fence. It does
not synchronize arbitrary privileged node rewrites with the external verification or authenticate
coherent rollback. It does not initialize Persistent V2, bridge its independent empty-origin model,
activate migration, establish independent trust, authorize a consumer or supply provider/DB atomicity.
Any future authoritative use requires an approved current-state protocol and all production gates.

All shadow limits remain: 64R/4W transaction envelope, 32KiB documents, conservative 1MiB write
request envelope, 50,000R/4096W/32MiB/512 documents per job, 2048 sources, fanout/page32,
45s capture, 15min original job age, 30s lease and terminal reserve4R/2W/128KiB. Every successful
pin acquisition is charged6R and six bounded foundation document allowances in begin/reclaim;
its transaction checks add6R with the same conservative allowance. Qualifying transitions cost
8R/2W; intermediate metadata2R/2W, node creation3R/3W. The first financial group costs8R/0W.
These are logical reservations, not failed-SDK billing or wire/index/production contention bounds.
Persistent V2 retains its separate96R/48W,16KiB document,256KiB proof/320 descriptors and1MiB
combined read/write+path envelope. Existing exact-boundary/+1 rejection and all assertions remain.

V1 remains authoritative; financial_equivalence UNPROVEN, all24_obligations OPEN, trustedRoot and
cutoverEligible false. Emulator fencing does not discharge production bootstrap, writer/IAM/legacy
closure, refund/debt/revocation/catalog/operator integration, independent anchors/key lifecycle,
equivocation/recovery, provider reconciliation, capacity, manual/device/E2E or release obligations.
Historical CAPTURE-2048-DEADLINE root cause remains UNDETERMINED; no new causal claim is made.
