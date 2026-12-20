# Android integration notes

The optional first-party [native account boundary](android-account-integration.md)
documents its source build, pinned dependencies, fail-closed configuration and
pending physical Google/Firebase acceptance. It does not enable real purchases.

Upload-key preflight and the optional credential-safe post-export signer are
documented in [Android upload signing](android-upload-signing.md). Both original
APK/unsigned-AAB profiles remain unchanged; no owner key is provisioned here.

This page keeps the project's Android service and export details out of the portfolio overview. It describes the current development setup, not a production release configuration.

## Ads and consent

- The project uses Poing Studios' [Godot AdMob plugin 5.1.0](https://github.com/poingstudios/godot-admob-plugin/releases/tag/v5.1.0), pinned to that release. The integration package is `poing-godot-admob-v5.1.0.zip`; the matching Godot 4.6.3 Android template package is `android-template-v4.6.3.zip`.
- Package SHA-256: `8c53ff52719edf6a81cc7d32a9cdaad2d9e11693c85faca25008a1c19355726f`.
- Android template SHA-256: `f7fdf644d50c0e231d8f02ae044057e489d0bcafcf50e908a4858477e7ee05ee`.
- The template's `ads/` directory and `package.gd` belong under `addons/admob/android/bin/`. The required plugin AARs are vendored. Signing keys and production credentials must remain outside Git.
- Android export uses the Godot 4.6.3 Gradle template, arm64, and network permissions. Enable **Use Gradle Build** in the local Android export preset; no manual plugin ProGuard rules are required.
- UMP consent information is refreshed each session. Any required consent form is presented before `AdsService` initializes or loads ads. Settings exposes privacy choices only when UMP requires them.
- Development defaults use Google's official test configuration for the plugin Android App ID and test ads. The production rewarded unit is unset. Configure both production IDs before disabling test mode. Desktop ads use a no-op backend.

### Production configuration gate

`config/ads_config.gd` resolves these ProjectSettings together at Android boot:

| Setting | Development default | Future production requirement |
|---|---|---|
| `monetization/ads/use_test_ads` | `true` | Explicit boolean `false` |
| `monetization/ads/production_enabled` | `false` | Explicit boolean `true`, only after release approval |
| `admob/general/android/app_id` | Plugin's official Google test App ID | Publisher's verified Android App ID |
| `monetization/ads/android_rewarded_id` | Empty | Verified rewarded unit belonging to that publisher/app |

Test mode always selects Google's rewarded test unit. Production requires both flags
and an exact-format App ID (`~`) / unit ID (`/`) pair with the same non-test publisher.
Missing, malformed, mixed-publisher, Google-test or zero-publisher pairs resolve to an
empty unit; `NativeAdsBackend` then refuses SDK initialization as well as loading.
Malformed non-boolean mode flags also block requests. This is structural validation;
it cannot establish ownership, app membership, rewarded format or AdMob approval.
Configuration is a build/boot snapshot, not a supported live runtime toggle.

For a later authorized production build, create a separate export workspace and set
all four keys in that workspace's `project.godot` before Godot import/export. Do not
edit the source project's development defaults or reuse a smoke-test workspace for
production. The preparation script requires test mode and an empty production
unit. No production config file or real ID is supplied. The old
`config/ad_ids.example.gd` is a reference, not a loader; copying it does not configure ads.

The plugin exporter maps the App ID setting to manifest metadata
`com.google.android.gms.ads.APPLICATION_ID`. Inspection of the vendored release AAR's
`PoingGodotAdMob.initialize` confirms it reads this metadata and passes it to the
Next-Gen SDK's `InitializationConfig.Builder`; UMP uses the same manifest ID.
Always inspect the final bundle manifest against the workspace setting before release.
AdMob IDs are routing identifiers visible in distributed apps, **not signing secrets**.
Keep real account config out of this public repository per project policy; never mix
keystore paths/passwords, account tokens or service credentials into these settings.

UMP remains the session consent gate before SDK initialization/loading. Required forms,
privacy-options availability, pending-form blocking and revocation remain covered by
the existing injectable integration tests. A config failure blocks ads even if UMP
allows them; privacy options still use the existing Settings entry when required.
Native delivery and account-configured messages require device/account acceptance.

Production configuration requires verified IDs/app/package association, AdMob
readiness and `app-ads.txt`, published consent messages and regions, audience/under-age
treatment, a public privacy policy and accurate Play Data Safety declarations.
No production activation or public policy URL is configured.

## Google Play billing

- The project vendors [GodotGooglePlayBilling 3.3.0](https://github.com/godot-sdk-integrations/godot-google-play-billing/releases/tag/3.3.0) with Google Play Billing Library 9.1.0 under `addons/GodotGooglePlayBilling/`, including its MIT notice and debug/release AARs.
- Release ZIP SHA-256: `20d75623d6f337f08d8283c83098b73678d5f575e39247af5a8eb80588b18568`.
- The editor plugin adds the variant-specific AAR and pinned Maven dependency to Android Gradle exports. `PurchaseService.REAL_PURCHASES_ENABLED=false` now keeps the production autoload on the unavailable no-op backend on all platforms, including Android.
- The adapter retains non-consumables and accepts the three defined consumable coin packs when explicitly configured. It supports localized metadata/unambiguous offers, single quantity and unverified callback/recovery candidates only. The live catalog is empty; no server verification, coin delivery or consumable acknowledgement/consumption is configured. See [v1 IAP architecture](iap-v1-architecture.md).
- Purchase callbacks are correlated with immutable request data and opaque flow markers. Non-consumable local delivery still precedes acknowledgement, with owned-query restoration/retry. Consumable tokens instead surface as `purchase_verification_required` candidates; they never authorize delivery, acknowledgement or consumption. Tokens/flow markers do not replace server verification or account authentication.

## Export requirements

Android builds require matching Godot export templates, an Android SDK/JDK, the Gradle build template, and local signing configuration. Keep test ads enabled for development. Before distribution, review application IDs, signing, network permissions, export filters, and the product catalog. Exclude development addons and tests from production exports. iOS export and native-service acceptance are not yet validated.

## Unsigned release preparation

The existing `Android` preset remains the development APK workflow. The separate
`Android Release AAB` preset uses a release template, AAB output, explicit min SDK
24 / target SDK 36, arm64, and the same package identity and network permissions.
Signing is deliberately disabled; its unsigned, test-ad output is not a Play upload.
No credentials belong in `export_presets.cfg`, which is currently tracked despite
its ignore rule. Godot stores local signing credentials separately under `.godot/`.

Release exclusions cover `test/`, GUT, documentation, build tools, Android generated
content and export output. The isolated Android directory also has `.gdignore` to
prevent rescanning generated assets on repeated exports.
AdMob/Billing runtime scripts, plugin export hooks and native libraries remain available.
Legal notices already handle an absent GUT resource. Production ad settings remain unset.

`tools/prepare_android_release.ps1` copies runtime sources and installed 4.6.3
templates to a new, ignored `export/release-smoke/project` workspace. It refuses an
existing workspace and private ad config. It never copies `.godot/` credentials or
changes the development Android template. Import this workspace before exporting:

```powershell
./tools/prepare_android_release.ps1
& $godotConsole --headless --path ./export/release-smoke/project --editor --import
& $godotConsole --headless --path ./export/release-smoke/project --export-release 'Android Release AAB' --quit
```

`$godotConsole` must point to the matching Godot 4.6.3 console executable. Output is
`export/release-smoke/project/export/nospace_arena-release-unsigned.aab`.

Godot 4.6.3 ships AGP 8.6.1, while Android documents AGP 8.9.1 as the API 36 minimum.
Gradle 8.11.1 already meets AGP 8.9's requirement; no wrapper upgrade is needed.
The preparation script patches only the isolated release template to AGP 8.9.1.
A complete unsigned export with Godot 4.6.3, AdMob 5.1.0 / ads-mobile-sdk 1.4.0
and Billing 3.3.0 / billing-ktx 9.1.0 succeeded with this combination. The development
template remains stock. Use the isolated workspace for this verified release toolchain;
exporting directly from the source project's preset still uses the local development template.
Sources: [Godot template](https://github.com/godotengine/godot/blob/4.6.3-stable/platform/android/java/app/config.gradle),
[Android API/AGP matrix](https://developer.android.com/build/releases/about-agp#api-level-support).

Inspect the final bundle manifest, packaged resources and all native ELF load
segments, plus the bundle's native-library page-alignment configuration. Build success
alone does not establish 16 KB compatibility; generated APK alignment and 16 KB
device/emulator execution remain separate checks. Signing and production-ad activation
require later explicit configuration; this preparation supplies neither.

Unsigned artifact inspection: min/target SDK 24/36, version 1 / 0.1.0, package
`com.tugrahek.nospace`, arm64 only, no signatures, and no test/GUT/docs/tools assets.
All LOAD segments in `libc++_shared.so` and `libgodot_android.so` have 16,384-byte
alignment with congruent file offsets / virtual addresses; bundletool reports
`PAGE_ALIGNMENT_16K`. These are artifact checks, not physical-device acceptance.
The merged manifest retains the SDK-added ad ID, basic phone state, Billing,
wake-lock, foreground-service and dynamic-receiver permissions already present in
the development build. Privacy disclosures must account for those permissions and
actual SDK behavior.

The initial repeat-export failure came from six generated Godot import sidecars:
`android/build/res/{mipmap,mipmap-hdpi-v4,mipmap-mdpi-v4,mipmap-xhdpi-v4,mipmap-xxhdpi-v4,mipmap-xxxhdpi-v4}/icon.webp.import`.
Their remap data referenced generated Android icons, and they were created before
the Android `.gdignore` existed. They are ignored build artifacts, not required
source resources. Gradle rejects these sidecars in Android resource directories.
The preparation script creates `.gdignore` before the first scan, and `android/*`
is excluded from the release export. Preserve old evidence and prepare a clean
workspace with `./tools/prepare_android_release.ps1 -WorkspaceName release-smoke-clean`;
then substitute `export/release-smoke-clean/project` in the commands above.
No source icons or import sidecars need deletion.

Verified on 2026-10-21 in the clean workspace: import and unsigned release export
both exited 0. The final 42,256,389-byte AAB passed the manifest, exclusions,
unsigned-status and native alignment checks described above; Android resource
directories contained no `.import` sidecars after import or export. Its SHA-256 is
`938dbab33085ec2ee280486177c9b829ccb150642bf3a5adf9b700605b3ab7f4`.

## Local test-signed export and device readiness

Use the current [accepted account AARs](purchase-coordinator.md#local-android-integration-phase-1),
checking both SHA-256 values before copying them into a fresh external export
workspace. The retained older staged AARs lack the current paid-journal interface.
Keep source defaults unchanged: empty trusted API origin, disabled real purchases,
test ads, no private Firebase resources and no paid balance or entitlement fallback.
An unconfigured Google account boundary must remain unavailable.

Keep the entire project copy, SDK component copies, Gradle caches, user directories,
temporary files, import data, logs and outputs on the approved external drive.
Reuse installed tools and resolved dependencies. Disable the AdMob editor's automatic
binary installer only in that isolated copy, retaining its Android export hook.
Use offline Gradle and disable SDK auto-download. Import twice if the initial scan
needs to populate font caches; accept only a clean subsequent import. Record every
workspace override and source/AAR/tool fingerprint; do not modify the source presets.

Export without signing credentials, then sign new output files with the existing
owner-authorized Android debug key. Pin its public certificate independently before
signing, preserve unsigned inputs and verify that the key is unchanged. Never pass
password literals in arguments or publish them in logs. This test operation does not
use or relax the upload-key preflight. A debug-key AAB is not Play upload acceptance;
[Godot distinguishes debug and non-debug signing](https://docs.godotengine.org/en/4.6/tutorials/export/exporting_for_android.html).

Run `python -B tools/verify_android_export.py --help` for the required artifact,
variant, installed tools, cached bundletool classpath, matching offline Gradle runtime
dependency report and independently selected certificate pin. The audit checks:

- Package `com.tugrahek.nospace`, version `1` / `0.1.0`, SDK24/36, expected debug
  flag, disabled backup/cleartext, native plugin registrations and official test ads.
- Defined DEX runtime classes and exact seven account JNI method descriptors;
  development/private assets and Firebase configuration resources are rejected.
  Runtime assets may be in the base module or Godot's `assetPackInstallTime` module;
  the latter must declare install-time delivery and enabled fusing. Missing,
  ambiguous or on-demand runtime assets fail acceptance.
- Every packaged native library is arm64; ELF LOAD segments meet 16 KB alignment
  and congruence. APK zip alignment and AAB `PAGE_ALIGNMENT_16K` are checked separately,
  following [Android's page-size checks](https://developer.android.com/guide/practices/page-sizes).
- Seven exporter runtime dependencies without unresolved/substituted coordinates,
  plus an inventory of selected Maven coordinates embedded in the actual AAB;
  APK v2 signature identity and AAB signatures on every payload entry match the pin.

The AAB verifier reuses the existing Java helper's signature-only mode; it does not
read/unlock a keystore or establish upload-key readiness. Static checks do not prove
source-to-bytecode equivalence, Android runtime behavior, provider trust or financial
authority. The merged manifest also exposes SDK permissions including ad identifiers,
basic phone state, network, wake lock, foreground service and biometric/fingerprint
capabilities. Actual SDK behavior and privacy disclosures still need device/owner review.

### Physical-device acceptance plan

Use a dedicated owner-approved test profile. Record artifact hash, certificate,
device/OS/page size, case ID and redacted outcome; never record tokens or payment data.
Check the installed package/signature before installation. If another identity or
valuable existing save is present, stop; do not uninstall, clear data or overwrite it.
Install the test APK only after that check. An AAB is not directly installable.

| Case | Required result and evidence boundary |
| --- | --- |
| Airplane-mode guest play and earned spending | No login required; earned payout/spend and ownership persist through restart; no paid grant or wallet mixing. |
| Backend unavailable | Paid controls remain unavailable, free play responds, no stuck checkout or automatic financial retry. This build has no configured API origin. |
| Foreground/background and process kill | On a disposable test profile, force-stop without clearing data and reopen; earned state survives and no purchase launches. Actual device outcome must be recorded. |
| Timeout / UNKNOWN / delayed duplicate callback | Local mocks cover these; physical acceptance needs a separately scoped controlled test connector or harness. Resolve an ambiguous mutation only through its exact retained identity; never blind-write retry. |
| Logout / account switch / cold start | Real Google/session/Keystore acceptance is blocked until isolated owner-approved Firebase/OAuth configuration exists. Old-owner callbacks/journals must never affect the new owner; cold start requires explicit authentication. |
| Persisted UNKNOWN across process death | Requires the same controlled connector and authenticated test identity; retain the record, perform exact read-only reconciliation, grant/consume at most once. Ordinary offline play cannot exercise this path. |

No physical case is marked PASS by a desktop/JVM result. P1/dense and P2 managed
cloud gates remain OPEN. These artifacts permit bounded offline gameplay/UX review;
they do not establish complete P3 or formal P4 entry acceptance, real purchases,
production activation or release readiness.

Local artifact acceptance on 2026-12-20 used runtime baseline
`b0670fba3230d6bb58b5f5c58454f2eb40a479d7` and the two current account AARs.
Twenty audit regressions, both complete artifact audits and two real AAB signature
negative controls passed. Both artifacts use the same pre-existing Android Debug
certificate; its pin is retained with the local evidence, without publishing key material.
The unchanged upload helper checked certificate validity and rejected that debug
certificate as an upload identity; no upload-signing acceptance is claimed.

| Test artifact | Bytes | SHA-256 |
| --- | ---: | --- |
| Debug APK | 99,410,019 | `c92393748eab4c0781890c1f71bd42c75bc01c10817ca0e33a18bb1c8a711073` |
| Release AAB, debug-key signed | 43,842,689 | `e1fa781c95f107ac37c745d2f0094557c0cb5e4a8893890d377dd0c7a195e840` |

The APK contains 24,519 DEX classes; the AAB contains 24,503 and 117 embedded Maven
coordinates. Both retain the six required account/Billing/AdMob/UMP registrations,
seven exact account JNI descriptors and two arm64 libraries. AAB runtime assets are
in the verified install-time/fused module. These counts describe static presence,
not execution or a complete source-to-bytecode proof.

The APK export exited successfully. The AAB's Godot wrapper hit its 15-minute
deadline while offline Gradle continued; that timeout remains a failed wrapper run.
The original native bundle job subsequently completed successfully in 44m4s.
Its completed output was copied with matching hashes and audited/signed without
rebuilding or changing the heap. Initial font-cache and missing copied platform-tools
preflight failures are retained separately; clean import and the final artifact
checks passed. Existing template ICU/manifest warnings do not establish device behavior.
No new SDK/dependency, download, emulator, cloud operation or production activation
was used. Physical-device, real account/provider and formal P4 acceptance remain open.
