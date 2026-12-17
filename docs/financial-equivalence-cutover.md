# Financial equivalence and cutover contract

Status: contract only. V1 remains authoritative. V2 equivalence is UNPROVEN and cutover is BLOCKED.
Baseline: `d9552c9c9e5f82feeec605cab3ef1e974b845a3d`.
This document and `financial_transition_contracts.ts` confer no financial or production authority.
Passing these contract tests or approving this document does not approve V2 integration or activation.

## Evidence, assumptions and equivalence

An accepted source review or test demonstrates only its stated implementation, inputs, environment
and fingerprints. It is not a proof for arbitrary histories, production deployment or future writers.
The accepted auditor/index/allocator are read-only or emulator-only shadow foundations, with
`authority:none`, `trustedRoot:false`, `freshness:unclaimed`. Keep these claims unchanged.

Equivalence requires preservation of every existing financial guarantee and failure outcome, at
the same authorization point and against the same threats. Replacing synchronous detection with
eventual detection, excluding a previously detected corruption class, dropping original identities,
or trusting a previously untrusted cache is not equivalence. A separately approved new assumption
must be named as a changed security contract; approval alone does not establish equivalence.

The executable module is a descriptive inventory and bounded, data-only dossier parser. Its only
assessment is V1 authoritative / V2 equivalence unproven / cutover ineligible. A dossier hash is
an unverified artifact reference. All declarations, including a complete set of `claim-only`
references, remain unresolved. No boolean, status string, scope, reviewed-looking hash or production
environment can upgrade authority. There is no SDK, filesystem, network, signing, financial writer,
provider integration, trusted-root verifier or cutover executor in this slice.

## Guarantee and threat matrix

| Guarantee | V1 at this baseline | Accepted shadow observation | Missing equivalence evidence |
| --- | --- | --- | --- |
| Conservation | Safe integer arithmetic, original=available+allocated, complete bounded ledger/balance checks | Full cold audit and fixed-generation prefix allocation | Integrated atomic credit/debit/index transitions and source-wise conservation across roots |
| Historical FIFO/provenance | Then-existing source pool; full seconds/nanoseconds/ordinal purchaseId order | Complete same-snapshot index, source identity and canonical interval proofs | Dynamic insertion, handover and compaction without rewriting prior spends |
| Atomicity | Original credit documents and spend wallet/lots/allocation/debit/receipt/entitlement/state share a transaction | Separate emulator state/debit/receipt/grant transaction | Financial and index atomicity, live eligibility and external-anchor ambiguity protocol |
| Idempotency/outcomes | Purchase identity; request-body conflict; purchased/already-owned/insufficient-balance/catalog-changed; original outcome/current projection separation | Scope-wide positive receipt replay despite rejected generation transitions | All outcomes, identities and current projections across migration/recovery |
| Historical corruption | New-spend audit checks the complete bounded source/allocation/ledger set, referenced receipts/catalogs and eligibility at its transaction snapshot | Complete supplied cold snapshot or immutable verified generation | Equivalent detection of unread raw evidence deleted/altered after checkpoint |
| Root trust/rollback | No external cryptographic root or coherent-store rollback guarantee | Integrity hashes and non-authoritative roots | Trusted bootstrap, independently authenticated current monotonic anchor, key lifecycle |
| Eligibility | New-spend validation checks wallet/source/outbox/review/tombstone/refund/catalog evidence | Migration fencing does not fence financial writers | Every eligibility-changing writer and bypass path fenced atomically |
| Receipts/refunds | Version1 <=32-source funding representation and original purchase/allocation/debit/right links; unsupported refund/review blocks | Separate segment format and complete within-generation reverse trace | Explicit versioned reader compatibility and cross-generation trace completeness; no reversal executor |
| Recovery/scalability | Bounded explicit migration; overflow rejects | Timely confirmed shadow capture, bounded proofs, O(N) initialization | Safe activation/recovery and usable wallets beyond shadow bounds without weaker integrity |

Threat boundaries:

- Untrusted clients are constrained by existing authenticated backend access; there are no direct
  client financial writes. Server/Admin SDK access bypasses Firestore Security Rules, so rules alone
  cannot enforce writer exclusivity. IAM, credentials, operators, old binaries and restore tools matter.
- V1 detects inconsistent records in the set actually audited for a new spend, within its limits.
  This is not universal tamper resistance for every operation: receipt replay and credit have their
  existing narrower checks. Preserve each operation's actual semantics rather than inventing V1 claims.
- If an old raw record changes while the root and observed paths stay identical, an algorithm that
  reads only those paths cannot distinguish the two states. Hash equality, a signed old checkpoint,
  periodic audit or a monotonic root counter alone cannot close that synchronous detection gap.
- V1's cross-checks do not authenticate a fully coherent privileged rewrite or coherent database
  rollback. A writer plus all trusted witnesses/keys being compromised is not solved by signatures.
  Separate data-writer, root-verifier, witness, signer and operator trust domains must be specified.
- Immutable-evidence storage and enforced writer isolation could support a new trust model, but
  neither is supplied or proven here. Unread-history integrity/availability remains a cutover blocker.

## Trusted root and monotonic anchor requirements

Bootstrap must derive from one complete audited snapshot, never balances or Merkle membership alone.
Bind schema, project/environment/owner, root and parent, monotonically increasing sequence/epoch,
wallet/entitlement/eligibility versions, source/ledger/receipt counts, evidence/refund digests,
catalog identities and ordering rules. Every original and exhausted source must remain accounted for.

The trusted origin, independent verification policy and current anchor must resist rollback and
equivocation. An authenticated old root is not necessarily the current root. Signing/encryption key
ownership, rotation, revocation, loss and compromise require explicit policies and recovery evidence.
Storing a digest, signature and counter beside mutable evidence does not establish these properties.

Firestore cannot atomically commit with an external signer/witness/provider. No such calls belong
inside a retryable financial transaction. If confirmation follows a committed transition, uncertain,
missing, stale or conflicting confirmation must block subsequent authorization. This is a protocol
obligation, not an implemented two-phase commit or a claim that the first commit was rolled back.
Preserve dispatch ambiguity and receipt reconciliation; no automatic financial retry or cancellation.

## Mandatory fencing and atomic transition invariants

All eligibility-changing writers must check applicable wallet scope and global policy control,
mode, epoch and expected version in the same transaction as their changes. Publication uses parent/
version CAS; old epochs, stale publishers and competing active roots reject. Lease expiry and SDK
acknowledgement uncertainty must fail closed without depending on successful quarantine/cleanup.

Required writer closure includes:

- `credit.ts`: original credit, purchase identity/replay, source creation and wallet/ledger/outbox/index.
- `paid_unlock_service.ts`: positive and zero-debit outcomes, receipt replay/current projections.
- `consumption_outbox.ts`, `consumption_integrity.ts`, `consumption_worker.ts`: every claim/review/finish
  branch, including malformed records and exhausted budgets; preserve worker8+3. A fence cannot
  cancel a provider call already dispatched; revalidate before dispatch and before durable settlement.
- `funding_migration.ts`: legacy source/audit migration and old deployed implementations.
- `account_binding.ts`, `token_store.ts`: identity/intent/token changes that affect validation/eligibility.
- Future catalog publication, refund/debt/revocation/tombstone, deletion, repair, import/restore and
  key-rotation writers. They are not implemented/authorized here and must be registered before use.

Query-only modules and rate-limit counters are not financial writers. Any future path changing
financial eligibility must join this inventory. Direct privileged writes that bypass the fence
remain an unresolved boundary; a boolean claiming complete writer coverage cannot authorize cutover.

One financial transaction must bind all relevant source/index/wallet/ledger/receipt/grant changes
and versions. No partial financial/index dual write, asynchronous correctness repair or aggregate
balance-derived reconstruction is acceptable. Check exact source-wise and total conservation, safe
integers and historical FIFO against the pool eligible at that debit. Later credits cannot rewrite
historical funding. Compaction cannot synthesize merged purchase identity or discard refund links.

Generation transitions must carry existing allocated amounts and preserve every source identity;
no reset/rebase can reopen consumed capacity. Request and purchase identities are scope-wide,
not generation-local. Same request/body returns the original outcome; changed bodies conflict.

## Migration, activation and recovery eligibility

Migration remains shadow until independently accepted equivalence exists. Require complete,
version-consistent pagination and resumable/idempotent fenced capture/build. Preserve durable
timely-capture confirmation, cumulative read-byte reservations and uncertain-consumption accounting.
Conflicts, overflow, expiry and missing evidence quarantine or reject; never silently select a new
snapshot, delete conflicting history, or infer missing sources from a balance.

Future activation additionally requires exclusive effective writers, compatible readers, a current
verified anchor, complete same-state source/receipt reconciliation and one fenced atomic control-pointer
change. A freeze/drain protocol must cover in-flight workers and commits; clock expiry alone is
insufficient. Separate production approval and all existing release gates remain mandatory.

Retain previous verified generations and original financial evidence. Missing keys/anchors/evidence,
uncertain commits, rollback/restore or failed quarantine must never create an eligible generation.
After any V2 financial mutation, automatic fallback to the old V1 projection is unsafe: it could
reopen consumed balance or lose receipts. Freeze and reconcile; returning to V1 requires a separately
verified complete compatible projection and approval. No automatic rollback or retry is assumed.

## Receipt compatibility and refund traceability

Keep all existing outcome, debit, catalog, identity, version, historical receipt and current-state
projection contracts. An unmodified V1 <=32-source receipt cannot encode a >32-source segment spend.
New storage/protocol versions and every reader/client/replay/reconciliation adapter require approval
and equivalence tests. Never truncate funding, fabricate a valid-looking V1 receipt or prune zero-debit
receipts and request identities to achieve bounded storage.

Refund inspection must recover purchaseId-to-all-generations/receipts/debits/grants/amounts with
complete, version-bound pagination, counts and terminal commitments; per-generation membership
alone is insufficient. Current eligibility invalidation must be atomic with refund/review evidence.
The accepted auditor rejects unsupported refund/compensation/debt histories; this slice introduces
no reversal/regrant executor and must not claim compatibility with unimplemented business behavior.

## Resource and acceptance gates

V1 retains128-lot/128-allocation/256-ledger/32-lot-spend limits. Shadow2048-source,192KiB proof,
five opened nodes/128 descriptors and measured11 reads/4 writes do not establish integrated budgets
or lifetime scalability. O(N) restart/cold audit and45s capture remain practical shadow limitations.

Before any future authority change, independently measure worst-case source fragmentation, tree
growth, proof/document/index/request sizes, transaction reads/writes/lock time and contention,
including boundary+1, crashes, retries, restores and resumed cumulative work. Enforce finite budgets
before mutation; excess fails atomically, with no skipped oldest sources or split debit/grant.
Lifetime scalability needs incremental work plus complete paged cold validation and durable evidence
availability beyond current shadow bounds. No claim of unlimited throughput, history or numeric range.

Required acceptance includes independent oracle equivalence, all business outcomes, adversarial
historical/live corruption, incomplete pages, old writers/epochs, concurrent credit/spend/review,
lost responses, key/anchor failures, restore/rollback and post-V2 fallback rejection. Freeze final
source/dependency/runtime evidence and obtain a separate security review. Artifact hashes or test
counts alone do not discharge any obligation. This slice deliberately has no activation success path.

Separate approvals remain necessary for the trust/threat model, anchor infrastructure/dependencies,
writer integration, storage/API versions, budgets, freeze/recovery policy and production activation.
V1 stays authoritative, production gates stay disabled and all unresolved acceptance blockers remain open.

## Financial fence foundation — 34F.1b.4c.1

This foundation is explicitly emulator-only, unintegrated and non-authoritative. No existing financial,
eligibility, worker, migration or API writer imports it. V1 behavior, schemas, limits, worker8+3 and all
production gates are unchanged. The modes are only `v1` and `frozen`; no V2/cutover mode exists.
The new records live exclusively in `shadowFinancialFence*` namespaces of the guarded localhost demo.
Registration methods are synthetic local control operations, not a production administrator ACL.

Policy and scope enrollment are explicit, create-only operations. A scope binds the original policy
registration identity. Each control and its paired registration record must have identical closed
contents and the same Firestore updateTime; every update writes both atomically. Missing one member,
unknown fields, malformed values, wrong identity, parent-policy replacement and unilateral raw edits
reject without repair or legacy fallback. There is no unregister, reset, overwrite registration or
automatic enrollment. Existing policy freeze prevents new scope enrollment and scope thaw.
Each policy/scope also has a separate create-only immutable enrollment sentinel. All three records
must agree on identity and registration lineage; loss of both mutable records still rejects. An old
never-enrolled observation cannot re-register while the permanent sentinel remains.

`observe()` requires server-owned policy/scope registration expectations, persisted independently by
the future caller across restarts. Explicit null means never enrolled, not "infer legacy from absence".
Registered expectations reject even when both paired documents have disappeared. Observation is
read-only and never authorizes a later effect. `check()` re-reads and compares inside the caller's
transaction, including absent records for a never-enrolled V1 path, so registration races serialize
with that transaction. Missing registered controls cannot be reinterpreted as unregistered.

Expected pins bind full policy/scope state, registration identity and SDK revision. Eligibility
invalidation increments eligibilityVersion; mode changes (including same-mode rotations) increment
both epoch and eligibilityVersion. Safe integer overflow rejects. Values never reset or wrap.
Restoring old values after an intervening transition changes revision and cannot revive an old CAS
pin. A no-op rewrite need not change emulator updateTime; it does not create a state transition.
An atomic two-document
counter rollback rejects a previously held newer pin; replay also requires current counters at least
the original resulting counters and unchanged registration identities.

`prepare()` reads/validates controls, original request receipt and exact expected CAS in the supplied
transaction. Its detached frozen single-use capability is bound to the originating service and SDK
transaction by a private WeakMap. Only one prepare is allowed per transaction, across service instances,
preventing two CAS tickets from applying the same counter advance. Tickets expose a frozen replay
discriminator so future callers must branch before staging any new effect. `apply()` synchronously stages the paired records and create-only
receipt. Future participants must finish all reads before apply and commit their financial/index/
eligibility changes in that same transaction; this slice integrates none. An aborted synthetic effect
transaction proves all-or-none participation, not complete financial writer coverage.

Each request identity is durable within its policy or scope. Exact request/body/expected-pin replay
returns the immutable original receipt without writes or renewed authorization; changed bodies/pins
conflict. This read-only reconciliation remains possible after freeze or later epochs. A replay ticket
must never be used to authorize another financial effect. `change()` uses maxAttempts1 and performs
no external effects; ambiguous acknowledgements require explicit same-request reconciliation.
Contention may abort both contenders with maxAttempts1; at most one may commit. Tests establish
unchanged state after zero commits, then explicitly reconcile and submit a new controlled attempt;
the foundation itself performs no automatic retry or availability guarantee.

Limits per foundation transition: seven document reads (two control pairs, two permanent sentinels and
one receipt), four registration writes (pair, sentinel and receipt), three normal update writes,
4KiB maximum canonical JSON document and 32KiB combined canonical write/path estimate. Replay performs
seven reads and zero writes; check/observe read six. Permanent enrollment and paired revisions justify
these bounds instead of the earlier provisional three-read/two-write estimate.
Budget checks happen before staging; exact-limit and boundary+1 tests also cover malformed numeric
budgets. Caller financial reads/writes are additional and require separate integrated budgeting.
These estimates exclude SDK wire/index/billing overhead and are not production capacity evidence.

The store is mutable Admin data. A coherent rewrite/deletion/rollback of controls, mirrors, sentinels, receipts and
the independently maintained enrollment/CAS expectations cannot be detected by this foundation.
Fresh observations are not independently authenticated monotonic anchors. IAM exclusivity, old
binaries, privileged restore/repair tools, durable enrollment trust and unread historical corruption
remain open. No general rollback resistance, cryptographic trust or financial equivalence is claimed.

Acceptance mapping: every-writer-fenced -> local paired control/CAS/race tests only; eligibility-
atomicity and atomic-credit-spend -> transaction capability plus synthetic abort/commit tests only;
scope-idempotency -> immutable replay/conflict tests; recovery-eligibility -> registered absence,
revision ABA and bounded rollback tests; resource-contention -> SDK counts and boundary tests.
All24 cutover obligations remain OPEN, including complete writer integration, future refund/debt/
tombstone/catalog/identity writers, financial/index atomicity, migration fencing and independent review
of those future integrations. No refund/debt executor or next slice is introduced.

## Credit and paid-unlock writer participation — 34F.1b.4c.2a

This slice supersedes the earlier foundation-only "no writer imports" description only for credit
and paid-unlock participation. Both remain V1 financial operations with original purchase/request
identities, schema1 receipts, limits, historical FIFO, full bounded audit and current projections.
The existing binding, token, worker, catalog and migration writers are not integrated here. No V2
financial authority, refund executor, scheduler, provider call or production enrollment is introduced.

The adapter issues a detached immutable opaque enrollment capability only from verified server
composition in the resolved localhost demo SDK. A private WeakMap binds DB instance, UID, environment,
policy/scope registrations and the original policy lineage. Installation is once per DB/UID lifetime:
no replacement, downgrade or uninstall. Missing configuration, unrecognized/cast/JSON capabilities,
wrong scope/environment/DB or corrupted/missing registered records reject. Neither request fields nor
document absence select legacy behavior. Explicit never-enrolled test/server configuration preserves
V1 business semantics; its transaction checks all six absent/present enrollment/control records.
There is no production issuer, durable production enrollment provider or partial production rollout.
Unconfigured production calls fail closed; existing production gates remain disabled.

Every invocation acquires a scoped pin before its financial transaction or accepts only an opaque
pin previously issued for that same installed capability. This is not a trusted monotonic external
anchor. Caller inputs/pins are detached before asynchronous work; credit timestamps are copied too.
Registered transactions use maxAttempts1 with no automatic stale-pin refresh. Explicit never-enrolled
V1 transactions retain the original SDK retry budget. An attempted enrollment races with the same
transaction reads and cannot silently turn an old never-enrolled observation into a registered write.

New business writes explicitly require v1 policy and scope modes; the administrative foundation
invalidate operation alone is insufficient because it intentionally works while frozen. The adapter
prepares against full expected CAS, rejects a replay ticket for any new business effect, then stages
the business documents, paired control/eligibilityVersion update and fence receipt in one transaction.
All business/fence reads precede every write. Operation-domain-separated fence IDs bind the unchanged
global purchase identity or owner-scoped spend identity. No source/index dual write or async repair.

The eligibilityVersion increment is the durable shadow invalidation watermark: evidence pinned to
an older version cannot be claimed current. This slice does not rewrite/publish a shadow root or
integrate existing shadow migration/readers; those observations remain non-authoritative and stale.
Every new zero-debit business receipt increments eligibilityVersion once. Existing business replay,
historical lookup and no-op are read-only, validate current enrollment/CAS, and never increment it.
Historical reconciliation may read while frozen or at counter exhaustion; it grants no new authority.
After a lost acknowledgement, the original business result/current projection is reconciled without
another effect. Missing business evidence cannot be recreated using an already consumed fence ID.
Unilateral corruption/retained stale or ABA pins reject; coherent privileged rollback of all store
evidence and trusted expectations, old binaries and IAM bypass remain unresolved as before.

Measured transaction budgets distinguish read units (point references plus query invocations) from
actual SDK method invocations and result documents. Credit has six existing point reads and FIVE
business writes: with the seven-read/three-write fence, actual13R/8W corrects the proposed13R/9W.
Its getAll batch yields eight SDK read methods; initial control documents returned6/missing points7.
Paid positive spend is (17+3N+2A)R/(K+9)W, including the unchanged full audit. N is funding-source
count, A prior allocations, K actual funding fragments<=32. A new zero-debit receipt instead writes4;
replay/lookup uses12R/0W. Pin acquisition is a separate6R/0W metadata transaction, not hidden inside
the displayed financial budget. Registered attempts have zero SDK retries in successful measurements;
contention may abort all contenders. Legacy retry tests include every aborted attempt's reads and
staged writes and distinguish these from the one durable commit.

Budget fixtures cover N1/32/128 and prior allocations: N128,K32,A0 =>401 read units/396 SDK read
methods/521 returned documents/131 missing points/133 queries/41 writes. Empty queries remain counted
as queries, not imaginary returned documents. JSON data/path bytes for reads and staged writes are
recorded separately, including repeated snapshots and aborted attempts; these are local encoded
estimates, not SDK wire, index entries, billing or production SLO evidence. No guarantee is weakened
to meet the proposed budget; original V1 overflow, source32/33 and full-history corruption rejections
remain. Foundation4KiB document/32KiB write-path bounds apply to fence records only; caller financial
IO and query result bytes are additional, fully measured work with existing V1 limits unchanged.

Acceptance tests cover installed provenance, corrupted/missing sentinels/pairs, unknown enrollment,
global identity/body conflicts, all outcomes, zero-debit/version rules, frozen/stale/ABA rejection,
concurrent credit/spend, commit abort, lost acknowledgements, replay-driven repair rejection and SDK
retry accounting. Affected dependencies require new regression evidence; unrelated retained test
identities require unchanged source/config/runtime/compiled dependency fingerprints. Writer coverage,
trusted production bootstrap, all other eligibility writers, migration freshness, IAM, independent
anchors and all24 full equivalence/cutover obligations remain OPEN. V1 authoritative; authority:none,
trustedRoot:false,cutoverEligible:false; no activation or next slice follows from these local tests.

References: [accepted shadow design](financial-audit-v2.md),
[server SDK/IAM boundary](https://firebase.google.com/docs/firestore/security/rules-conditions),
[transaction isolation](https://firebase.google.com/docs/firestore/transaction-data-contention).

### Account, token and historical funding writer fencing (34F.1b.4c.2b)

The emulator-only trusted enrollment adapter also protects binding initialization,
checkout issuance/claim, create-only token persistence and explicit historical
funding migration. No production issuer, endpoint capability, activation or new
financial authority is introduced. Existing pure lookups, worker behavior and
shadow migration remain outside this integration.

Each operation snapshots relevant scalar inputs before its first await and
acquires one opaque DB/UID/environment-bound pin. Registered business transactions
use `maxAttempts: 1`; only the explicit never-enrolled profile retains SDK retries.
All business validation and reads precede fence preparation and atomic write
staging. Genuine no-ops inspect the same pinned controls without writes, including
while frozen or at watermark exhaustion. Missing/corrupt registered controls,
stale pins, ABA changes and forged capabilities fail closed.

Receipt IDs retain the adapter's scope/domain-separated SHA-256 derivation.
`account-binding` uses the UID for both initialization entry points, including
atomic binding/owner/first-intent creation. `checkout-intent` and `checkout-claim`
use the durable intent ID; `token-persist` uses the token-derived purchase ID,
never plaintext. `funding-migration` hashes the validated `[walletVersion,
sourceDigest]` snapshot. The existing source digest binds source IDs, credit
versions, amounts, timestamps and allocation snapshots. A receipt is never repair
authority: every attempted new effect encountering an existing receipt rejects.
Different missing-lot subsets cannot reuse a receipt to authorize another plan.

Repeated external intent requests still issue distinct intents; no new external
idempotency contract or global purchase-to-intent uniqueness rule is added.
Same-purchase claim replay retains the original completion window without a
new current-time expiry condition. The coordinator retains separate claim,
token and credit transactions, each acquiring its own fresh pin.

KMS wrapping/unwrapping stays outside transactions. Pre-commit wrap failure,
business abort, uncertain commit acknowledgement and post-commit unwrap failure
are distinct: an error response can accompany a durable envelope. Recovery
validates the original create-only envelope and never overwrites it or advances
the watermark again. Ownership, AAD, tombstones and token-derived identity remain
mandatory; decryption authority is unchanged.

Historical migration constructs a fully validated deterministic write plan before
fence preparation. Source/wallet/ledger/outbox/refund/tombstone, allocations,
128-source limit and prior audit checks are unchanged. The first empty audit is a
durable mutation; a complete identical audit/lot set is a zero-write no-op.
Migration audit evidence remains version-bound evidence, never spending authority.

Business transaction verification targets: binding new/no-op `9R/5W`, `8R/0W`;
first intent `9R/6W`, existing-binding intent `9R/4W`; claim new/replay `11R/4W`,
`10R/0W`; token new/replay `9R/4W`, `8R/0W`; migration mutation
`(12+3N)R/(D+4)W`, no-op `(11+3N)R/0W`. Fresh pin acquisition separately costs
`6R/0W`. R counts point-reference read units and query invocations, not returned
documents, SDK calls or billing. Canonical JSON/path byte estimates are not wire,
index or production capacity evidence. Transaction attempt/abort measurements and
durable state checks are recorded separately in local verification evidence.

The historical 2048-source capture deadline failures remain documented with root
cause **UNDETERMINED**. The original 45-second capture deadline and assertions are
unchanged; prior controlled passes do not establish causation or production SLOs.
V1 remains authoritative; financial equivalence is UNPROVEN, all24 obligations
remain OPEN, trustedRoot/cutoverEligible remain false. Real purchases, production
migration and cutover retain all existing release gates.

## Worker fencing: emulator-only integration

Worker claim, retry, consumed and review transitions participate in the existing
financial writer fence. They do not debit wallets: leases authorize possible
irreversible provider work, and terminal/retry records change eligibility and
migration evidence. All business reads precede one preparation; the outbox write,
paired scope controls and receipt commit atomically. Registered transactions use
`maxAttempts:1`; explicitly never-enrolled scopes retain SDK five-attempt behavior.
SDK callback attempts, committed claims and provider requests are different counts.

Four domain-separated identities reuse the existing writer receipt derivation:
`worker-claim` uses SHA-256(JSON([purchaseId,nextGeneration])); `worker-retry`
uses SHA-256(JSON([purchaseId,leaseGeneration])); `worker-consumed` and
`worker-review` each use purchaseId in their separate domains. Claim quarantine
and terminal review share the latter identity. No raw purchase token or lease
token is placed in these keys. A receipt never permits reconstructing a missing
business transition. Genuine terminal/missing/active/future no-ops inspect the
existing fence without writes or eligibilityVersion advancement.

Trusted target capabilities are issued only by synthetic server composition from
a verified principal and the exact installed DB/UID/environment enrollment.
Purchase/outbox UID fields never establish target authority. Forged, foreign,
unknown or remapped targets cannot authorize writes or provider calls; registered
absence never becomes legacy enrollment. Job ownership is immutable for the DB
instance lifetime. Batch selection is advisory: one sequential invocation visits
at most its requested 1..100 IDs; unknown jobs are non-mutating skips, with no
internal retry loop. A page dominated by unknown jobs can delay known jobs.
Process-local enrollment/target maps must be explicitly restored by trusted
composition after restart. This slice provides no production issuer, persistent
target manifest, scheduler, IAM policy, operator requeue or production activation.

The claim pin authorizes exactly one claim successor. A new execution pin is
accepted only with the unchanged policy revision and exact expected successor
scope control, including epoch, enrollment and eligibilityVersion. Before KMS or
provider access, the existing integrity read additionally proves that the outbox
revision equals the successor scope-pair commit revision. This detects controls
changed then restored during the claim-to-execution gap, without another read.
The continuation is retained only after the claim transaction resolves
successfully; a callback result from an aborted or lost-ACK claim grants no lease.

That same execution pin spans initial integrity validation, KMS, every V2 GET,
the consume POST, ambiguity reconciliation and settlement. Dispatch uses the
existing six-read exact-CAS/V1 check rather than historical inspect. Clock/lease
checks occur after fence reads and immediately before provider dispatch; POST
retains its no-await final deadline gate. Claims reclassify normal/reconciliation
status using the clock after fence reads. Lease duration, 30-second call budget,
31-second lease margin, original completion windows, backoff and exact 8+3 policy
are unchanged. An active third reconciliation lease retains its authority.

Stale/frozen execution never acquires a replacement pin or writes automatic
cleanup/review around the gate. It stops without claiming durable settlement.
After an authorized thaw and lease expiry, a later claim may acquire fresh pins
and use the existing authoritative V2 reconciliation within the remaining budget.
Eight normal attempts exhausted means GET-only reconciliation; three exhausted
reconciliation claims mean bounded review, with no provider call. Counter
exhaustion may block settlement even after an authorized claim; there is no
counter reset, reserved headroom guarantee or frozen administrative bypass.

KMS and provider calls remain outside transactions. A started request cannot be
cancelled by a later freeze, lease transition or process pause. Provider success,
uncertain provider outcome, pre-commit abort, durable lost ACK and durable local
settlement are separate facts. Failed POSTs still require V2 reconciliation;
neither exactly-once external execution nor provider/database atomicity is claimed.
Independent monotonic anchors, production drain/IAM/provider/refund guarantees and
all other release gates remain OPEN.

Logical verification budgets (business transactions, pin acquisition separate):
claim/quarantine `8R/4W`; known-scope no-op `7R/0W`; initial snapshot `15R/0W`;
dispatch snapshot `16R/0W`; retry/review finish `8R/4W`; consumed finish `17R/4W`.
Each of the claim and execution pins costs `6R/0W`. Registered normal success
is `84R/8W/7 transactions`; V2 already consumed `68R/8W/6`; ambiguous POST
reconciled consumed `100R/8W/8`, otherwise retry/review `91R/8W/8`.
R counts point-reference units plus query invocations. SDK methods, returned and
missing documents, canonical JSON/path bytes, staged writes and durable commits
are measured separately; they are not wire bytes, billing or production SLOs.
Shared policy reads and scope writes add contention and consume the existing
lease budget. Shadow Migration Fencing remains a separate future slice.

V1 remains authoritative, financial_equivalence UNPROVEN, all24_obligations OPEN,
trustedRoot false and cutoverEligible false. Existing real-purchase and cutover
restrictions remain unchanged. Historical capture deadline failures retain root
cause UNDETERMINED; the original 45-second deadline is unchanged.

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


## Isolated relational lifecycle verification boundary

The diagnostic lifecycle extends the accepted relational ledger with retained
refund/reversal/source-movement evidence, exact acquisition identity, explicit
reservation fencing, binding/token/outbox state and version-two current projections.
Each new financial mutation uses SERIALIZABLE and the complete synchronous historical
auditor. Wallet-owned mutable history follows LIST(uid) isolation; global purchase
and outbox identities remain global. External provider/KMS operations are outside
SQL transactions and are revalidated before guarded settlement. Consumption retains
eight normal claims plus at most three GET-only reconciliation claims, lease epochs,
call/deadline budgets and the ambiguity of provider requests already issued.

These local capabilities do not establish provider authority, signed-debt admission
from unknown external history, migration equivalence, independent roots or production
retention approval. Valid permanent-unlock refunds normally restore enough value to
avoid debt; unsupported debt/history is rejected rather than fabricated or imported.
Review quarantines remain held pending a separately authorized audited support decision.
There is no automatic financial retry, global serialization, historical-command
release, support unfreeze, evidence pruning or native runtime integration.

V1 remains authoritative. Financial equivalence is UNPROVEN, all 24 obligations
remain OPEN, trustedRoot is false and cutoverEligible is false. Production origin,
real purchases, deployed workers, migrations and cutover stay disabled. Native
retention tests demonstrate existing journal behavior only, not end-to-end runtime
reconciliation or device acceptance.

## Isolated integration and migration rehearsal

Production history remains UNKNOWN. A missing wallet is not evidence of a greenfield
deployment. The rehearsal captures a complete demo-emulator inventory under the
accepted global writer freeze, audits owned wallet history in a consistent read-only
snapshot, and retains raw records with paths, revisions, full timestamps and fence
observations. A process-local source capability is revalidated by re-enumeration;
neither a caller-supplied JSON object nor a matching digest is migration authority.
Typed source encoding distinguishes timestamps and byte arrays from marker-shaped
ordinary objects. Financially invalid but fully captured records remain quarantined;
operational read failures or unsupported SDK value types refuse capture/publication.

Supported complete V1 credit/spend histories map immutable outcomes, catalogs,
funding allocations, ledger versions and exact grant identity into the accepted SQL
auditor. Empty history still requires complete inventory and an explicit catalog.
Unknown schemas, encrypted legacy token formats requiring a separate key protocol,
active leases, historical reservations and unsupported refund/debt histories remain
raw, quarantined evidence. No history is reconstructed from a balance, no reservation
is backfilled into an executable command, and no provider authority is fabricated.
Pending outboxes with prior provider attempts also remain quarantined: a missing
lease does not prove that an earlier external request settled or permit ownership transfer.

Staging is inaccessible to the application role. A fresh isolated target publishes
all imported wallets, their financial rows and its publication marker in one
SERIALIZABLE transaction after the complete auditor succeeds. A conflict or deadline
rolls the transaction back; existing target wallets are never merged implicitly.
Normal financial budgets remain 25 seconds per transaction, 30 seconds overall and
5 seconds for locks. Staging/setup uses the separate bounded diagnostic budgets.
The caller selects and retains its operation token before staging; ACK loss is
reconciled using that same token and a revalidated source capability, not a new run.

Source and SQL do not form a distributed transaction. Only the emulator's accepted
writer ports are covered by the source freeze; privileged source administration,
production IAM, external provider draining and real cutover remain separate gates.
Publication creates no production authority. The rehearsal API is admitted only
after source revalidation and checks that source again before each request. It never
automatically unfreezes the source or falls back after a target write or uncertainty.

Dense performance equivalence remains a mandatory OPEN P1 final acceptance gate.
Scoped historical audits and isolated API/migration tests do not close it. V1
authority, all unresolved equivalence obligations and disabled production wiring
remain unchanged.
