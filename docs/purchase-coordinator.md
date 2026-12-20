# Disabled Billing attribution and purchase coordinator

`PurchaseCoordinator` is owned by the existing PurchaseService, alongside one API
client and SecurePurchaseStore node. There is no new autoload or dependency.
`REAL_PURCHASES_ENABLED=false`, production `TRUSTED_ORIGIN=""`, and the native
deployment namespace is `disabled`. No production activation is authorized.
The mandatory [production HTTP transport blocker](../backend/README.md#mandatory-production-release-blocker-http-transport-security-open)
remains OPEN. Backend atomic credit, attribution and worker 8+3 stay unchanged.

## Launch and immutable attribution

Only an explicit coin purchase can prepare a launch. The shared PurchaseService /
Billing operation lock still covers metadata, purchases and restores. Preparation
also holds the coordinator lane, refuses unresolved owner records, and requests
the server account binding followed by its checkout intent. Their account IDs must
match. The original intent/SKU/profile/account/option/offer/expiry is durably reserved
in native storage before a second atomic LAUNCH_UNKNOWN marker arms Billing.
Either persistence failure prevents launch. An unconfirmed arm stays ambiguous;
restart never automatically launches it. The server's fifteen-minute expiry is
preserved; device time does not authorize replacement or a retry-budget reset.

The bridge sets the exact server `obfuscatedAccountId` and `obfuscatedProfileId`.
The temporary correlation marker remains only for existing non-consumables.
Both setters clear on completion, cancellation, launch failure and disconnect.
In-process coin contexts remain bounded and immutable by original profile so late
callbacks cannot be relabelled to the active checkout. Missing attribution does
not inherit the current flow or account. Existing one-SKU, quantity-one, buy-option
and nullable offer constraints remain; ambiguous/multi-product candidates cannot submit.

## Native boundary and encrypted recovery

The plugin exports `recovery(request,generation,operation,id,revision,fields)` and
`recovery_event(request,generation,code,json)`. Owner always comes from the native
accepted session; IO and render-thread delivery both recheck the lease and attachment.
Fixed operations are reserve/list/read/claim/capture/late/quarantine/permit/mark.
List/read contain metadata only. Claim returns a token transiently to the accepted
owner; no JSON token is written to disk, SaveData or logs. Unknown errors are sanitized.

A random native-issued process-local handle permits only an original checkout's
late token append, even after logout. It cannot read, submit, change ownership or
modify attribution/counters. It is not restored after process death. A conflicting
late token or attribution is preserved in ownerless encrypted quarantine when
capacity/storage permit; the original record is never overwritten. Missing original
checkout/attribution also enters quarantine, never adoption by the current account.
`PurchaseCallbackEvidence` retains an immutable RAM snapshot from receipt through
queueing and in-flight native list/capture. Session cancellation preserves every
unconfirmed snapshot through its original native handle or ownerless quarantine;
it never reads or submits under the new account. Identical in-flight callbacks
share one job. At most 128 unconfirmed jobs are retained; saturation emits a fixed
preservation failure instead of silently declaring capture. Only confirmed native
success releases a job. Failed writes and lost acknowledgements remain unconfirmed,
with a sanitized failure signal; an existing committed token may still be recovered.
Native delivery intentionally suppresses acknowledgements while logged out, so a
late commit can remain unconfirmed in RAM until a later owner/session reconciliation.
No plaintext disk fallback or promise of surviving permanent storage loss is added.
When storage cannot preserve evidence, no launch/submission is authorized; future
owned-query/operator recovery remains necessary and cannot be guaranteed.

See [store guarantees](purchase-recovery-store.md) for Keystore/AAD, two-slot commits,
v1-to-v2 migration, fail-closed corruption, backup exclusion, 16 MiB global accounting,
128 full reservations, key loss and untested power-loss durability. No pruning,
eviction, reassignment or authoritative terminal evidence is introduced here.

## State and bounded dispatch

Normal progress is RESERVED -> LAUNCH_UNKNOWN -> PENDING/PURCHASED -> SUBMITTING.
Callbacks first durably capture the token and immutable context, then verification
may proceed. Identical callbacks do not reset counters or replace a token. Owned
queries recover stored pending/purchased records after reconnect, resume or explicit
owner login, without requiring a currently available catalog offer. Empty owned
results never erase evidence or prove unpaid status. Legacy UNKNOWN enters review.

Every verification is preceded by owner-authorized status reconciliation. Historical
credit, current wallet and consumption remain separate observations. Historical
credit can lead to CREDIT_OBSERVED and then CONSUMED_OBSERVED, without a local balance
write, client acknowledgement or consumption. Refund/review/cancelled contradictions
enter REVIEW. UI cancellation only labels an untouched LAUNCH_UNKNOWN record;
it cannot downgrade already captured pending/purchased evidence.

Timeout, HTML/non-JSON, malformed responses, network loss and a lost dispatch result
remain AMBIGUOUS. Missing historical credit is permission to reconcile the original
purchased claim, never proof of absent payment. Original intent/SKU/token are reused;
an expired/rejected intent is never replaced automatically. Invalid server results
consume bounded attempts and eventually pause/review. No automatic duplicate purchase.

Native atomic permits bound **actual HTTP dispatches** to five verify and ten status
attempts per record, including trusted 401 refresh retries. The client obtains a permit
immediately before every send, then fences session/request/attempt again. A failed
write/readback or exhausted budget sends nothing. A crash after permit persistence
can over-count an unsent request; it cannot reuse that unit. Neither duplicates,
logout/switch nor process restart resets these counters. Exhaustion pauses/reviews.

Backoff is 30/120/600/1800 seconds plus deterministic bounded 0..5-second jitter.
Process monotonic time drives deadlines; on restart/account reattachment a full
applicable interval is conservatively reapplied from durable counters. There is
no device wall-clock authority, background scheduler, operational requeue or infinite
reconciliation loop. Pending records wait for owned-query/callback/reconnect events.
Attribution conflicts, ambiguous launches and legacy records require future review UX.

Logout cancels local API delivery and stops further sends; dispatched server work
cannot be rolled back. Late callbacks can persist only original-owner evidence.
The active service token and epoch are registered before binding/intent preparation,
independently of `_checkout`. Logout retires that original operation before external
callbacks, releasing PurchaseService idempotently. Every preparation continuation
checks operation identity plus UID/generation/epoch, so stale completion cannot
launch, release, or mutate a newer operation. Ordinary preparation failure also
retires its API work without reusing the operation identity.
Account switching fences UID/generation/request/epoch; a cold start requires explicit
authentication as the original owner before reading or resuming. Offline free play
and earned currency remain independent. No Store UI, paid spending or wallet merging.

## Verification and physical acceptance

Final JVM tests: 66/66, using JCE crypto and injected disk/SDK/executor models.
Final relevant GUT: 149/149, 1324 assertions across twelve scripts. These include
migration and failed migration, persisted retry budgets, late-handle conflicts,
401 attempt accounting, monotonic/restart waits, exact setters/cleanup, pending and
owned recovery, storage failures, stale sessions, legacy non-consumable delivery and
unchanged earned economy. No unchanged backend or full-game suite is claimed.
Review remediation adds 13 deterministic barrier tests using the real PurchaseService:
logout during binding/intent/pre-checkout list, stale completions after a new operation,
dequeue/list/capture boundaries on both sides of commit, simultaneous queued/in-flight
evidence, duplicate and immutable callbacks, ownerless quarantine, failed writes and
lost acknowledgements. Ten consecutive status-only failures assert the full
30/120/600/1800 progression, bounded jitter, conservative restart and exhaustion.
Status-only transport failures use the durable status count while verify count is zero.
Native sources/AARs are unchanged from the validated 66/66 state; Kotlin and AAR builds
were not repeated for this GDScript remediation.
Build debug/release AARs using `tools/build_android_account.ps1`; follow the existing
isolated Android export procedure. Generated artifacts and local evidence stay ignored.

Current local artifact provenance (SHA-256):

| Artifact | SHA-256 |
| --- | --- |
| Debug AAR | `d0486bd7cd1050f2398fcb761eefd9708b3d2dbbc2d30b0a0e6e65c88a728492` |
| Release AAR | `ad26f5cf54af98b358ed48f9483dca31d9347e59d1c542b57d1e2661e9e469cc` |
| Unsigned AAB | `1ee709c287472b06f0fd67a27007774d7755644f2cb8cdf14c7a4c6aeb34bb43` |

Built, copied and export-workspace AAR hashes match. The regenerated isolated unsigned
bundle is 43,496,338 bytes in the local `step34e2b2-remediation` export workspace. It
matches current runtime sources, includes recovery JNI/controller plus existing
Auth/Credential Manager/Billing dex classes, and excludes test/native-source/private
configuration assets. Its merged manifest retains package `com.tugrahek.nospace`,
SDK 24/36, existing AdMob/Billing/NoSpaceAccount v2 registration and one Firebase
initialization provider. Maven and toolchain pins are unchanged. Final engine
export reached DONE with exit 0; the known ObjectDB-at-exit warning remains.
The earlier console launcher needed task-local cleanup, and a fresh-workspace first
import logged missing font caches before importing them. Final export and GUT
reported no script errors. These tooling observations do not establish device behavior.

Physical acceptance is **NOT TESTED**: a current signed export, authorized Firebase /
OAuth/signing setup and Play test-track configuration must verify real provider
callbacks/attribution, pending payment, reconnect, process kills, account switching,
KeyStore invalidation, disk-full, backup/device transfer and TLS/network behavior.
Signed artifact provenance and end-to-end Play/Firebase/backend acceptance remain
release gates. No real Firebase/Play/KMS/API calls or purchase were used for these tests.

## Local Android integration phase 1

An immediately rejected token request now completes on the deferred request-bound
path. The caller receives its request ID before completion, allowing the real
coordinator to install its waiter and retire the checkout. Cancellation or account
switching cannot let that old deferred failure finish a newer request. No HTTP
retry, provider call, wallet mutation, acknowledgement or consumption is added.

Targeted local acceptance: 192 GUT tests across fourteen relevant scripts, including
eight new integration controls; 101 native JVM tests; eight package-audit tests.
Coverage includes immediate token/refresh rejection, stale and duplicate callbacks,
UNKNOWN timeouts, logout/account switching, simulated process restart, unavailable
backend presentation, offline earned spending and unchanged production gates.
Mock/JVM process restart evidence is not physical Android process-kill acceptance.
Production origin stays empty and real purchases remain disabled; P1/dense and
managed-cloud acceptance remain OPEN.

Previously staged AARs do not include the current paid-journal JNI interface and
must not be treated as current native packaging evidence. Fresh unconfigured
debug/release AARs were built offline in a separate local workspace using existing
dependencies. Retained old binaries were not replaced. Their new SHA-256 values are:

| Artifact | SHA-256 |
| --- | --- |
| Debug AAR | `b9ea7a547d46e96f6605c4bfa575a23aad4413332d4cc07f27af4fdb2b7b88b6` |
| Release AAR | `f5c6fef13e563cc594ad0052f66ca2222d5aea0e3f7ff9bfb995f67238cfb656` |

Before an app export, inspect both freshly built artifacts with
`python -B tools/verify_android_account_package.py --aar <debug-aar> --aar <release-aar> --gradle <native-build.gradle.kts> --exporter addons/NoSpaceAccount/export_plugin.gd`.
It checks the plugin registration, minimum SDK24, required native classes/JNI names,
absence of private Firebase string resources and exact Maven/exporter parity.
It is a static presence audit, not bytecode equivalence, an APK/AAB manifest check,
signature verification or device acceptance. Keep all new build/cache/temp outputs
in the approved external artifact workspace. Do not run editor import hooks that
download missing platform binaries; local test imports disable editor plugins only
in their isolated copy. No dependency, SDK, cloud or provider migration is required.

A current signed app export using the new AARs, complete merged manifest/dex checks,
real Google session lifecycle, device Keystore/storage/process-kill behavior and
end-to-end TLS/Play/backend acceptance remain separate work. This phase does not
activate a production origin, financial API, cloud resource or paid Store action.
