# Android account integration

The first-party `NoSpaceAccount` Godot Android-v2 plugin exposes Google/Firebase
account operations and the session-fenced native recovery bridge described in
[purchase coordination](purchase-coordinator.md). It applies no wallet, Store or gameplay changes.
Free play never waits for login. No sign-in UI is opened at startup. Desktop and
unsupported platforms use `NoopAccountBackend`. Android without explicit Firebase
resources reports unavailable rather than constructing a fake session.

The purchase gate remains `REAL_PURCHASES_ENABLED=false`. The backend entry is
closed and the [mandatory HTTP transport release blocker](../backend/README.md#mandatory-production-release-blocker-http-transport-security-open)
remains OPEN. Native account availability does not authorize activating payments.

The optional [authenticated API client foundation](backend-api-client.md) reuses
AccountService without a new autoload or a production origin. It adds no native
authentication, Billing/recovery or Store behavior.

The [native encrypted recovery store](purchase-recovery-store.md) shares this AAR.
Its asynchronous `recovery` method never accepts a UID. The native accepted session
authorizes storage and `recovery_event` delivery; IO is serialized off the render thread.
Cold-start explicit authentication remains mandatory. Purchase coordination is wired
under PurchaseService but remains disabled by both the purchase gate and empty API origin.

## Reproducible build and export

1. Install Godot 4.6.3's matching Android Gradle template using the existing project
   workflow, JDK 17+ and Android SDK platform 36/build-tools 36.1.0. Preserve Gradle
   8.11.1, Kotlin 2.1.21 and the isolated release template's AGP 8.9.1. The native
   library itself pins AGP 8.9.1; it does not edit the stock development template.
2. From the repository, run `./tools/build_android_account.ps1`. A regular library
   AAR is generated for debug/release and copied into ignored
   `addons/NoSpaceAccount/bin/{debug,release}`. The script runs focused JVM tests.
   No credentials/configuration, cloud commands or purchase activation are involved.
3. Import the Godot project so the enabled `addons/NoSpaceAccount/plugin.cfg`
   exporter is registered. It packages the correct variant AAR and explicitly adds
   the same four Maven dependencies to the final app; an AAR does not embed those
   dependencies. `org.godotengine:godot` is compile-only to avoid duplicate engine classes.
4. Follow [isolated unsigned release preparation](android-integrations.md#unsigned-release-preparation),
   using a fresh workspace name. The preparation copies the generated plugin AARs,
   not native sources/build caches or signing credentials. Never replace existing
   evidence directories. Export `Android Release AAB`, then inspect the merged
   manifest, final dependency graph and packaged dex/registration before distribution.

Do not commit native Gradle caches/build outputs, staged AARs or private resource
configuration. Each has a local subtree ignore; native source/build trees also have
`.gdignore`. A fresh checkout must build the AARs before Android export. No binary
artifact download or hidden version upgrade is performed by the editor exporter.

## Dependency pins and compatibility

| Component | Version |
| --- | --- |
| Godot compile-only | 4.6.3.stable |
| Android Gradle plugin / Gradle | 8.9.1 / 8.11.1 |
| Kotlin / JVM bytecode | 2.1.21 / 17 |
| min/target/compile SDK / build-tools | 24 / 36 / 36 / 36.1.0 |
| Firebase Auth main module | 24.0.1 |
| Credential Manager and Play Services bridge | 1.6.0 |
| Google identity googleid | 1.1.1 |
| JVM test-only JUnit | 4.13.2 |

Firebase Auth 25.0.0 was rejected by the Kotlin 2.1.21 compiler because it carries
Kotlin metadata 2.4.0; Auth 24.2.0 carries metadata 2.3.0 and was also rejected.
24.0.1 compiles with the fixed toolchain and includes the official fix for 24.0.0's
initialization regression. It is an explicit compatibility pin, not a claim that it
is the newest SDK. Reassess updates/security support before release; do not bypass
metadata validation or silently upgrade Kotlin. With a single Firebase module,
the same explicit main-module version is declared in Gradle and the Godot exporter.
No deprecated Firebase KTX module or legacy Google Sign-In dependency is added.

Official references: [Credential Manager/Firebase flow](https://firebase.google.com/docs/auth/android/google-signin),
[Credential Manager releases](https://developer.android.com/jetpack/androidx/releases/credentials),
[Firebase release notes](https://firebase.google.com/support/release-notes/android),
[Godot Android-v2 plugins](https://docs.godotengine.org/en/stable/tutorials/platform/android/android_plugin.html).
The implementation uses native async callback APIs rather than retaining an Activity
in a suspended coroutine. Dependency resolution is not proof of physical-device behavior.

## Configuration and external prerequisites

No real configuration is included. `account-config.example.xml` is nonfunctional
documentation; it is not part of the compiled resource source set. Future owner setup:

- Register the exact Android package `com.tugrahek.nospace` in the intended Firebase
  project and enable its Google provider. Configure the OAuth consent/client setup.
- Register the correct signing SHA-1/SHA-256 for the actual exported/Play-delivered
  app, including Play App Signing identity as applicable. Debug/upload/Play signing
  identities differ; no keystore or service-account material belongs in this plugin.
- Put the four corresponding mobile configuration values in the ignored
  `native/account/private-res/values/nospace_account.xml`. The web OAuth client ID
  must be the **web/server** client ID, not the Android client ID. This source set
  is intentionally absent now. Rebuild the AARs after configuring it.
- Use the explicitly owned project and correct test/production policy. The plugin
  initializes a separately named Firebase app, never discovers an arbitrary default
  app or substitutes emulator/test authentication in production. Invalid/missing
  resources fail unavailable. No Google Services Gradle plugin or root JSON is needed
  for this explicit FirebaseOptions initialization; do not copy any admin credentials.

These are prerequisites for a separately authorized real account/device acceptance
run, not work performed by builds or unit mocks. Native builds perform no login,
cloud provisioning, provider activation or credential entry.

## Session, concurrency and lifecycle contract

After every new Android process, `AccountService` initializes signed out, even if Firebase
has a cached user and an old `restore_allowed=true` journal survives. It does not open
sign-in UI automatically. Only explicit `sign_in()`
opens Credential Manager; the Google credential token stays native and is exchanged
via Firebase Auth. `request_id_token(false)` delegates normal cached/refresh behavior
to Firebase; `true` explicitly forces refresh for future API use. Refresh credentials
remain entirely inside the SDK. Godot forwards a Firebase ID token once by signal,
with UID/request/generation, without retaining or serializing it. Accepted UID metadata
is not backend authentication or proof of current token validity. Token failures do
not invent another UID or mutate a wallet. No API retry or HTTP client is implemented.

Sign-out clears active Godot metadata immediately and increments generation before
async native cleanup. It calls Firebase sign-out and Credential Manager clear-state.
Switching accounts requires explicit sign-out, cleanup completion and explicit sign-in;
busy results are retryable only by another explicit request. There is no silent
account selection/fallback, email merge, guest linking or automatic login.

The native controller is confined to the Android main thread. The process-wide SDK
mutation lane survives Activity/engine recreation. A second sign-in cannot run until
the prior non-cancellable Firebase operation actually settles. Logout/detach invalidates
its epoch immediately and cancels Credential Manager UI. All outstanding credential-state
clear operations are counted, so an earlier duplicate logout cannot release a newer
cleanup prematurely. The adapter checks the stamp
again before starting Firebase. If an already-dispatched Firebase sign-in completes
late, the controller signs out again before releasing the lane; intermediate SDK state
is never published as an authenticated Godot session. Requests and token callbacks also
check epoch, generation and UID. Old engine IDs cannot collide with a new attachment.

The trust boundary is the process-wide controller's RAM-only accepted UID, set only by
the current explicit Firebase sign-in completion. A new controller starts with no accepted
UID and signs the cached SDK user out without publishing it or requesting its token.
No journal value is read for restoration. Activity/engine recreation reuses that same
controller, preserves its accepted UID only while the SDK UID matches, and does not
unnecessarily sign out a valid same-process session. Epoch/request/generation fences
still discard old attachment callbacks; an unexpected SDK UID cannot acquire trust.

The legacy app-private boolean journal is still written false before sign-in/logout and
true after accepted SDK success. These writes are conservative availability checks,
never authority to restore a session: failures block sign-in success or report cleanup
failure. Logout invalidates the RAM session even when its journal commit fails. Firebase
sign-out disk persistence is asynchronous and is not assumed complete. If process death
leaves both the old true marker and SDK user on disk, the new controller still publishes
no UID/token and requires explicit authentication. No SDK private persistence files are
accessed, and the journal stores no ID/Google/refresh token.

**UX tradeoff:** automatic session restoration across process death is disabled, including
after a normal app close or OS process eviction. The player must explicitly sign in again;
same-process continuity and Activity recreation remain supported. Offline free play and
local earned currency remain available without authentication. A previously cached user
does not bypass explicit Google/Firebase authentication. Storage failure can temporarily
prevent sign-in; retry requires a new user action after storage recovers. SDK persistence
and revocation remain SDK/server responsibilities; no immediate remote revocation detection
or offline authorization is promised.

The adapter retains application context and a weak current Activity; destruction cancels
the credential request and detaches the matching sink. Old Activity destruction cannot
detach a newer engine. Callbacks enter Godot on its render thread and are checked again
by the GDScript request/generation gate. The adapter never prints raw exceptions or tokens;
event diagnostic strings omit UID/token. Google SDK/platform logging and actual lifecycle
behavior still require physical acceptance. No local save, Economy, Store or Billing writer
is called by this plugin, and authentication never blocks free gameplay.

## Verification boundaries

Pure JVM tests drive SDK-port callbacks including late, uncancellable success, restart
suppression with distinct RAM/disk state, failed logout journal commits, incomplete Firebase
disk cleanup, stale true markers, explicit reauthentication, recreation without sign-out,
cancellation, busy flows, token refresh/failure, logout and
account switching. Focused GUT tests exercise desktop/noop, request correlation, stale
responses, token ephemerality and unchanged earned economy/purchase gate. Build/export
checks verify SDK signatures, AAR variants and app-level Maven/manifest packaging.

Mocks/builds do **not** establish real Google/Firebase authentication, signing SHA/OAuth
configuration, offline token expiry, GMS availability, credential chooser behavior or
process/Activity behavior on a phone. Acceptance must use a signed production/export
build and authorized test project/accounts, with real purchases still disabled. Test
cancel/missing-provider/offline, refresh failure, logout during UI/token/Firebase work,
account switching, background/foreground and process kill/relaunch. A new process must
remain signed out until explicit authentication, even after a previously accepted session.
Free play/earned coins must remain available without signing in. Physical acceptance
and all existing transport/payment production gates remain explicitly pending.

The original validated local configuration produced debug/release AARs, 17 passing pure JVM
tests, 14 passing account GUT tests and 37 passing existing purchase/consumable GUT
checks. An isolated unsigned release AAB built with AdMob 5.1.0 and Billing 3.3.0 /
9.1.0; its actual manifest-merger report confirms Auth 24.0.1 and Credential Manager
1.6.0, all three Godot-v2 registrations, exactly one Firebase initialization provider,
package com.tugrahek.nospace and SDK 24/36. Final dex contains the plugin, Firebase,
Credential Manager, Google identity and Billing classes. Native/test/config-example
sources are absent from game assets. No real Firebase configuration was packaged.
These are VERIFIED build/static/mock results; actual Google sign-in, token refresh,
provider UI and physical lifecycle behavior remain NOT TESTED.
After the logout-persistence fix, final focused verification passed 22/22 JVM tests and
14/14 AccountService GUT tests (89 assertions), and rebuilt/staged debug and release AARs.
The new JVM cases separate preferences/SDK RAM from disk, retain the old true marker
and SDK user across simulated death after failed logout persistence, and assert no stale
UID/token publication before explicit reauthentication. Activity recreation preserves an
accepted RAM session without another SDK sign-out, including when the journal is unhealthy.
That AAB predates the logout-persistence fix; its packaging evidence does not validate
the latest controller bytecode. This fix changes no dependency, manifest or export wiring;
debug/release AARs are rebuilt and focused suites rerun, without repeating the AAB export.
The first unsigned smoke export exited normally. The last exported artifact reached
Godot's export DONE and passed zip/dex/manifest verification, but its Windows console
launcher remained after the engine's exit warning; only that identified task launcher
was stopped. A clean final console exit is not claimed. Three-frame headless startup
returned exit 0; its ObjectDB/resource-at-exit warning also occurred in an otherwise
identical control with AccountService removed, so it is not attributed to this autoload.
