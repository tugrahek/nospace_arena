# Native encrypted purchase recovery store

This is a disabled native storage foundation in the existing NoSpaceAccount AAR.
No Billing integration, purchase coordinator, JNI storage API, Store UI, network
submission, wallet mutation, acknowledgement, consumption or pruning is connected.
The production API origin remains empty and `REAL_PURCHASES_ENABLED=false`.
The [production HTTP transport blocker](../backend/README.md#mandatory-production-release-blocker-http-transport-security-open)
remains OPEN; storage does not resolve it. Backend worker recovery remains 8+3.

## Identity and scope

`SessionController` publishes a volatile native accepted principal only after
explicit authentication in the current process. Cached Firebase identity or the
legacy restoration journal cannot create storage authority. A lease captures the
accepted UID, generation and native epoch; SDK UID mismatch, logout, account
switch, detach or reattach revokes it. Activity recreation can reacquire a lease
for the same accepted account without signing out. No engine-provided UID is used.

Current-session operations check authority before IO and before returning results.
A logout during IO can leave a committed record for the original owner, but no
token-bearing result or retry reservation is delivered to the stale caller. A
lease is not submission authority: the future coordinator must check its session
again immediately before dispatch and result delivery. Remote requests already
sent cannot be rolled back by logout.

Only a successfully persisted checkout reservation issues an opaque native handle.
The process-local handle registry binds the original owner, record ID and canonical
immutable checkout. It allows one token to be appended to that checkout after
logout, with identical duplicates idempotent. A different token, fabricated handle
or handle from another process/store instance fails. It cannot read, change owner,
change checkout, reserve retries, store evidence or submit a request. Normal owned
recovery uses a new accepted owner lease, never a recreated handle.

Unattributed tokens enter an encrypted ownerless quarantine partition. Neither the
current nor a later signed-in account can list or adopt that partition. Missing
attribution cannot be repaired by assigning the current UID. No engine API for
these methods is exported yet.

## Encryption and schema

The production factory fixes deployment to `disabled`, takes the package from
Android Context and selects only AndroidKeyStore AES-256-GCM. Production activation
and deployment namespace selection require separate review. Key material is
non-exportable through this implementation; hardware backing is device-dependent,
not assumed. Every encryption uses a provider-generated 96-bit random IV with
randomized encryption required, plus a 128-bit authentication tag. There is no
software production key, plaintext fallback or key reset API.

AAD is the ordered length-prefixed strict UTF-8 tuple:
`namespace, schema version, package, deployment, owner, record/store ID`.
It authenticates owner partition and deployment without delimiter ambiguity.
Ownerless quarantine uses an empty owner, not the current account. Envelope version,
IV size and tag are checked before decoding. Missing/invalidated keys over any
existing data fail closed; ciphertext is not replaced with a new-key store.

Authenticated plaintext uses a closed binary schema with a magic/version prefix,
bounded strict UTF-8 strings, strict boolean tags and no trailing bytes. Fields:
record ID, native owner, revision, optional immutable checkout (intent, SKU, exact
account/profile attribution, purchase option/offer, expiry), optional purchase token,
automatic-submission count, next-attempt metadata and optional resolution evidence.
IDs, catalog, timestamps, token bounds, owner/quarantine consistency and safe
revisions are validated. Both slots must have consecutive revisions and the expected
slot parity. A sole valid slot is usable after an interrupted inactive-slot update.
There is no claim of rollback protection against restoring/deleting app-private
files with privileged access; backend idempotency and financial authority remain essential.

No tokens, credentials or underlying exception messages enter diagnostic strings,
files outside ciphertext, logs or SaveData. Tokens can exist in transient JVM
memory; memory zeroization and protection against a compromised process are not promised.

## Commit and crash semantics

Files reside only in `Context.noBackupFilesDir/purchase-recovery-v1` and use opaque
owner-partition/record names. All store instances share one process-wide lock.
Read/write access to AtomicFile is serialized by that lock; a second app process
is unsupported and no separate-process component is introduced.

Each record alternates two encrypted revision slots. Only the inactive slot is
replaced after the current slots have authenticated. The active prior revision is
never overwritten by that operation. Writes explicitly flush and `FileDescriptor.sync()`;
failure propagates instead of trusting AtomicFile's internal error logging. After
`finishWrite`, bytes are read back, decrypted, schema/revision checked and compared
to the complete intended snapshot. A return from `finishWrite` alone is not success.

Write, sync, rename or readback failure never returns a confirmed success. The
previous active encrypted snapshot is retained. A rename may have committed even
when readback failed: that result is ambiguous, and restart may recover the new
authenticated revision. It must never be interpreted as unpaid or safe to launch
another checkout. A corrupt committed slot is preserved and fails closed rather
than silently falling back to an older token/retry count. AtomicFile may discard
its uncommitted temporary file during normal recovery; this is distinct from
deleting a committed corrupted record.

These checks establish the observed authenticated committed state in the running
process and support process-crash recovery. They do not prove filesystem/controller
power-loss durability, directory metadata persistence, or physical media behavior.
If storage loses a confirmed write after power loss, backend reconciliation is
still required. No financial action occurs in this foundation.

## Capacity, retries and retention

Global limits are 256 records and 16 MiB of reserved encrypted content, including
other owners, reservations and quarantine. Each reservation charges two 64 KiB
slots before any future Billing launch, so the byte ceiling conservatively permits
128 full reservations. The complete encrypted footprint is bounded and checked;
malformed/oversized/unknown entries block new reservations without being removed.
An inactive historical slot is removed before its AtomicFile replacement so an
additional third full slot is not needed. Filesystem metadata overhead is outside
the content budget. Insufficient disk space still fails closed, even below quota.

There is no silent eviction or automatic pruning. Retry units are persisted before
future dispatch, bounded to five across restarts, and cannot be reset by the caller.
Next-attempt timestamps are bounded metadata, not a trusted clock or scheduler.
Evidence records retain purchase ID, wallet version, consumption observation and
server timestamp, but caller-supplied evidence is not authoritative resolution.
It blocks further automatic-submission reservations conservatively and grants no
deletion permission. There is deliberately no deletion API. Future cleanup requires
validated server credit AND completed consumption plus a trusted 30-day retention
age; device time or a caller's terminal flag cannot authorize it.

Uninstall, device loss, backup exclusion or permanent Keystore loss can make local
recovery impossible. No automatic key regeneration, record adoption or reconstruction
of missing original checkout context is provided. Future owned-query reconciliation
and server/operator review are required; recovery is not guaranteed.

## Validation and acceptance

JVM tests use actual JCE AES-GCM with injected test keys and independent staged RAM /
committed disk models. They cover fresh IVs, AAD changes, tampering, key loss, strict
schema, sync/rename/readback failures, previous-slot preservation, restart, revisions,
parallel capacity/updates, five retry units, quarantine and session/handle isolation.
Native Auth race regressions and focused AccountService/API GUT remain required.
Tests do not prove AndroidKeyStore or Android AtomicFile behavior on a real device.

Final local validation: Kotlin 52/52 (store 21, crypto/schema 6, Auth 25), zero
failures/errors; focused API/AccountService GUT 41/41 with 468 assertions. Debug and
release AAR builds, staged-copy hashes, required classes, plugin manifest registration
and exclusion of test classes passed. The unchanged backend suite was not rerun.

Build debug/release AARs with `tools/build_android_account.ps1`; no dependency or
toolchain change is needed. Existing plugin registration, permissions and Maven
dependency export remain unchanged. Validate both AAR class/manifest contents.
No new APK/AAB or full-game regression is implied by library packaging checks.

Physical acceptance requires a current signed Android harness: real Keystore round
trip/invalidation, process kill at commit boundaries, Activity recreation, logout /
account switch during IO, disk-full behavior and backup/device-transfer exclusion.
Billing attribution and coordinator integration are a separate next scope.

Official references: [Keystore](https://developer.android.com/privacy-and-security/keystore),
[randomized encryption](https://developer.android.com/reference/android/security/keystore/KeyGenParameterSpec.Builder),
[AtomicFile](https://developer.android.com/reference/android/util/AtomicFile),
[backup exclusions](https://developer.android.com/identity/data/autobackup).
