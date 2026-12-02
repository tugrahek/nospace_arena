# Disabled native paid spending journal and coordinator (34E.2c.4b)

This is an injectable foundation for Step 34E.3. No Store/UI, backend, refund,
gameplay, Economy or SaveData integration is installed. Financial POST remains
restricted to the reserved injected mock transport. Production origin is empty,
REAL_PURCHASES_ENABLED=false, backend worker 8+3 unchanged. No production activation.

## Native identity, encryption and persistence

PaidSpendJournal is separate from Play recovery: no fabricated checkout or purchase
token. Native SecureRandom supplies 32 bytes encoded as 64 lowercase hexadecimal
characters. Owner comes exclusively from RecoverySessionGate's accepted native
Auth principal. Engine arguments never select an owner, key, namespace or path.

The requestId, itemKind, itemId and catalogVersion are immutable for the record's
entire lifetime. Binary schema v1 contains owner, immutable request, revision,
phase/reason, post/receipt counters and a bounded historical business-outcome
observation. Strict UTF-8, safe integers, closed enums, item/kind correspondence,
state/counter consistency and no trailing bytes are mandatory. Unknown versions
fail closed. Existing Play schema v1/v2 migration and ciphertext remain untouched.

Android noBackupFilesDir/paid-spend-v1 and Keystore alias nospace.paid-spend.v1
are separate from purchase-recovery-v1/nospace.purchase-recovery.v1. AAD is the
canonical length-prefixed tuple nospace.paid-spend,1,package,deployment,owner,id.
Deployment is fixed natively to disabled. Existing AES-256-GCM primitives use a
fresh provider-generated 96-bit IV and 128-bit tag. No production software key,
plaintext fallback or silent missing-key reset exists.

Alternating .a/.b slots authenticate both revisions and require consecutive
revisions and correct parity. AtomicFile replacement preserves the other slot;
flush, fd.sync, exact byte readback, AEAD and decoded schema/revision readback
precede success. Corrupt committed slots are preserved and block access; there is
no silent fallback to an older valid slot. Failed/lost readback is unconfirmed,
even if the new revision is discoverable after restart. A native read can confirm
that same original prepared record; it never manufactures a replacement request.

Preparation must be confirmed before POST. Crash before commit permits no send;
crash after preparation reuses its identity. Crash after permit commit consumes
budget even if no HTTP occurred. Crash after HTTP or before terminal observation
requires receipt reconciliation. These guarantees do not establish physical
power-loss durability, privileged filesystem rollback protection or recovery after
uninstall/device/permanent-key loss.

## Shared reservations and retention: OPEN production requirement

Both journals share one process-wide monitor across capacity scan, reservation,
mutation and authenticated readback. Both namespaces, all owners, quarantine,
reservations and both revision slots count toward global 256 records/16 MiB.
Each record reserves two 64 KiB encrypted slots. Android additionally reserves
64 KiB per record for metadata/AtomicFile overhead; accounting charges the greater
of that reserved overhead and observed allocated-block padding, directory blocks,
transient .new/.bak entries and conservative per-entry metadata overhead. Disk
free-space checks also fail closed before writes. No second app process is supported.

Thus fresh Android stores admit at most 85 full records before additional observed
overhead (128 is only the two-slot content ceiling). New reservations cannot take
existing reserved space. Old content-only reservations are grandfathered: stricter
metadata accounting can block new reservations, but valid existing records remain
updateable inside their two-slot bounds at full quota. Oversized/unknown entries
or impossible content reservation totals block mutations without erasure. Shared
corruption can therefore pause both paid and Play recovery intentionally.

Resolved paid records remain; PAUSED/REVIEW are unresolved and keep the per-owner
lock. There is no deletion, eviction, pruning or counter reset API. Safe retention,
server-validated cleanup, shared capacity exhaustion and metadata/reservation
lifecycle are OPEN production release requirements, including operator/account
recovery and privacy/deletion policy. Observing a terminal outcome does not grant
cleanup authority. Allocated-block accounting/headroom is not a guarantee about
unattributable filesystem-wide journal/controller overhead or physical durability.

## Coordinator state and duplicate operations

PaidSpendCoordinator is a non-autoload Node with pre-tree dependency injection:
accepted account metadata, a dedicated BackendApiClient, SecurePaidSpendStore and
PaidProjection. Use a dedicated API instance; Play recovery retains its own lane.
There is no automatic creation of a new logical operation. Only explicit begin()
may prepare one. Native preparation serializes one unresolved paid spend per owner;
an identical duplicate returns its original record, a changed payload is blocked.
RESOLVED history does not prevent a later explicit user intent from preparing a
new operation, subject to capacity. A failed preparation never automatically
creates a replacement identity.

begin() synchronously freezes UID/generation, wrapper attachment, operation epoch and
the original payload before deferral. capturePaidSpend(generation,kind,item,catalog)
captures a native accepted RecoverySessionGate lease without journal IO. The calling
plugin's own attachment must match. Its random, process-local, single-use capability
binds that lease, native attachment and full original payload. Only one unsubmitted
capability is held; another explicit capture replaces it without modifying any journal.
No caller UID selects authority. Older plugins without capturePaidSpend are unavailable.

Deferred preparation validates the original engine context before any journal call.
The prepare protocol requires [kind,item,catalog,capability], an empty id and revision0;
legacy three-field preparation is rejected. Native authorization consumes the original
capability and never reacquires a current-owner lease for preparation. IO, immediately
before encrypted persistence, authenticated readback and callback delivery recheck the
same native lease. Logout, same-UID reauthentication, owner switch or reattachment cannot
reassign an intent. If invalidation races an already authorized write, only original-owner
ciphertext may remain; stale completion grants no dispatch or permit authority. Offline
invalidation also retires the engine operation epoch before deferred preparation.

PREPARED can dispatch its first POST. DISPATCHING is already potentially remote.
AMBIGUOUS/DISPATCHING/RECONCILING recovery first performs a receipt lookup with the
original identity. A valid full matching historical business outcome becomes
RESOLVED: purchased, already-owned, insufficient-balance or catalog-changed.
Neither business outcome changes the earned wallet or local unlocks.

Receipt 404 becomes AMBIGUOUS/receipt_unknown, never failed or no-debit. After
backoff it permits the same idempotent POST, with exactly the same payload. Timeout,
non-JSON and malformed lookup responses remain AMBIGUOUS/transport and keep doing
bounded lookups. They do not enable replacement requests. Full-payload mismatch
is rejected before projection delivery and enters REVIEW. Integrity errors enter
REVIEW; authentication/storage/permit failures and exhaustion enter PAUSED.
PAUSED/REVIEW have no automatic resume/reset path in this foundation.

## Durable dispatch capabilities and timing

Native limits are 5 POST and 10 receipt dispatches, including every forced-refresh
HTTP retry. A grant first commits and authenticates its incremented counter and
phase. A random process-local capability then binds native owner/lease, immutable
payload, committed revision, endpoint, logical API request, individual attempt,
connectivity epoch and native plugin attachment. Immediately before HTTP, native
consume removes that capability and rechecks all fields and current revision.
Invalid consumption also burns the capability. A new grant invalidates an older
outstanding grant for that record. No capability survives restart or transfers
across owner/generation/attachment/payload/endpoint/attempt/epoch.

Only the immediately consumed, still-unmarked same revision/call may use the
trusted401 refresh path without another receipt. Marking ambiguity retires that
exception. Every refresh independently consumes budget and honors backoff.

Native monotonic timing uses 30/120/600/1800 seconds plus deterministic positive
jitter in 1 millisecond..20% of that interval. The durable total dispatch count selects the
capped interval; HTTP retries cannot choose a deadline. Restart conservatively
waits the whole applicable interval. Native deadlines survive owner logout/switch
and Activity recreation within the process. No wall clock establishes eligibility.
Each record permits at most 15 dispatches; no infinite reconciliation loop exists.

## Session and projection fencing

IO and delivery check native accepted owner/generation/epoch and attachment.
Cold start requires explicit original-owner authentication; cached SDK identity or
journal contents cannot restore trust. Logout cancels active engine work, clears
projection authority and retains original-owner ciphertext and counts.

The connectivity owner must call coordinator.set_offline() on loss and
set_connected() on reconnect. The dispatch guard snapshots the existing projection
epoch before native reserve and revalidates after reserve and consume, immediately
before minting the ordinary single-use projection ticket. Offline/reconnect during
either asynchronous boundary cannot rebind a consumed permit to a new epoch.
Native invalidation or uncertain persistence sends nothing; consumed budget stays
consumed. Same-session version/integrity high-water evidence remains preserved.

Pre-offline responses cannot restore paid authority. Reconnect alone grants none;
only a fresh, consistent full paid-entitlements reconciliation restores authority.
Receipt/POST history is never current ownership. The API checks journal-bound full
payload correspondence before accepting a paid response into the projection.

## Validation scope

Kotlin covers encryption/AAD/schema, ownership, durability failures, crash/restart,
key loss, shared reservation races, legacy Play guarantees and single-use durable
permit fields/caps/backoff. GUT covers the actual JSON/JNI-facing adapter through
coordinator/API, retained histories beyond the API's four-item array limit,
forced-refresh caps, offline/logout races, ambiguity, all terminal outcomes,
projection fences and unchanged earned economy/Play service behavior. Test ports
are injected and make no Firebase/Play/KMS/API requests. JVM/JCE and deterministic
control-flow tests are not physical Android acceptance.

Final source/test/AAR hashes and logs live in the excluded implementation-worktree
.godot/step34e2c4b-validation.json. Debug/release AARs are verified against their
implementation addon copies; no APK/AAB is exported and the original signed
acceptance build/checkpoint remain preserved. Production transport, funding audit
scalability, unapproved prices, physical Auth/Keystore/filesystem/device acceptance,
Firebase/Play/KMS configuration, locale/UI/full-game, refund/operational recovery,
privacy/retention, end-to-end purchases and the known ObjectDB warning stay OPEN.

The targeted P1 remediation keeps the previous manifest as historical evidence;
.godot/step34e2c4b-p1-validation.json records the failing-before regression, final affected
tests, unchanged-source evidence and rebuilt AAR provenance. Unaffected suites are not
rerun or represented as a new full-suite pass. Native attachment/session races and
engine deferred/async/offline cases are deterministic injected tests, not device acceptance.
