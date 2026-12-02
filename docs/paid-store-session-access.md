# Disabled paid Store session, access and run lifecycle (34E.3a)

This foundation does not activate Store checkout, change prices, add products or
redesign/localize UI. PurchaseService owns one PaidStoreSession child for its
entire lifetime, with one PaidProjection, one PaidSpendCoordinator and separate
read/spend BackendApiClient lanes. The existing PurchaseCoordinator remains the
only Billing recovery coordinator. A Store scene neither owns nor recreates them.
No new autoload, native/backend/dependency changes or Android builds are required.

## Connectivity and synchronization

Account availability is not connectivity. Initial connectivity is unknown. The
current implementation accepts connected events only on an explicitly injected
mock-transport instance, with the event explicitly marked mock. The production
instance rejects even a mock connected event. Account/generation changes and app
suspension invalidate connectivity, confirmations, paid equipment and paid
authority. Offline cancels read delivery and the spending lane, advances the
existing projection epoch and preserves native journal records/counters.

Reconnection starts authenticated catalog and FULL entitlement reads on the read
lane. A response must match the projection's accepted current snapshot, not merely
the API's success code. Partial spending history or catalog success never restores
offline-invalidated access. Equal-version conflict remains blocked; stale callbacks
cannot mint new tickets. Unknown balances are null, never invented zero. Confirmed
negative paid debt remains signed. Loading, unknown, unavailable, active, review
and closed are distinct states; earned balance is a separate field.

Trusted Android connectivity events and a production freshness/expiry policy are
OPEN release requirements. This mock-only integration provides neither a trusted
network detector nor a freshness guarantee in a production build. Production origin
stays empty, financial POST stays mock-only, REAL_PURCHASES_ENABLED=false. Backend
worker 8+3 is unchanged. No production authority may be inferred from mock fixtures.

## Explicit intent and presentation

prepare_confirmation requires an explicit earned/paid source and known item.
The opaque single-use confirmation binds UID, generation, host connectivity epoch,
item, source, price and (for paid spending) catalog version. Context changes reject
confirmation rather than reprice/rebind it. One outstanding confirmation is kept;
duplicate/forged/cross-interface use cannot spend. Earned purchase uses the existing
local Economy path; paid purchase uses only the dedicated PaidSpendCoordinator,
which retains native accepted-session/payload binding. UI never creates requestId,
calls a financial endpoint or provides owner authority. No mixed payment, fallback,
local paid credit or paid-to-earned conversion exists.

The future confirmation view must call cancel_confirmation on cancel/navigation.
That revokes queued old confirmation, without revoking a newer dialog's ticket.
Neither creating nor canceling confirmation performs journal IO or dispatch.

prepare_coin_pack/confirm_coin_pack admit only the existing 500/1500/4000 allowlist
and validated PurchaseService product metadata. Confirmation binds the current
display price/currency/micros and session, then calls the existing purchase lane.
No authored real-money prices or new products are installed. Production cannot
reach this connected confirmation path. PurchaseService remains independently
disabled. A returned local flow token is not proof of credit or failure.

model() returns a detached, top-level read-only UI snapshot, not authority. It
includes separate wallet state/balances, connectivity, sanitized journal phases,
local Billing operation state, current-owner Billing observations and availability
flags. No purchase token, native capability, handle or key crosses this interface.
An observation read failure is unavailable, not successful empty recovery history.
Unattributed Billing signals trigger an owner-authorized read; their ID/phase alone
never populates recovery state or proves a credit. Confirmed credit observations
request full synchronization; they never credit Economy.

Native paid journal grants still require durable authenticated readback and bind
owner/session/attachment, immutable payload, request, endpoint, attempt, epoch and
revision. Limits remain 5 POST/10 lookup including 401 retries. A lost preparation
acknowledgement cannot create a replacement request. PAUSED/REVIEW remain locked;
receipt404/timeout/non-JSON stay ambiguous. Older asynchronous list acknowledgements
cannot unlock a newer preparing operation. No permit count reset or record deletion.

## Ownership consumers and mode isolation

ContentAccess accepts known free content, independently earned ownership or live
PaidStoreSession.usable() authority. Unknown IDs/kind mismatches fail closed. Saved
equipment restores only independent access, falling back to pulse/void without
rewriting the save. Explicit paid-only selection stays in RAM; independent earned
selection keeps its existing persistence path. Losing paid authority never removes
an independently earned unlock. SaveData/Economy schemas and rewards are unchanged.

Consumer inventory:

| Boundary | Enforcement |
| --- | --- |
| Store selection | Existing select intent routes to the persistent session; visual UI unchanged |
| Saved equipment | ContentAccess validates independently earned preference; no paid adoption |
| Game entry | PaidRunGuard resolves/validates before boosts, missions or GameState initialization |
| Boost consumption | Per-run single-use resource keys, checked before/after reentrant callbacks |
| Gameplay tick/life loss | Existing handlers stop on invalidated run before further work |
| Retry/next | Recheck original run access before reload or Campaign advancement |
| Stage transition | Recheck before flourish/configuration; frozen selected base, no substitution |
| Debug C/V | Select only accessible items through the same session; paid-only choice never persists |
| Daily | Exact existing seed-assigned character/arena; no user-selected dependency |
| Campaign | Authored level arena exempt; selected character still checked |
| Automatic rotation | Existing StagePlan output unchanged; user-selected starting base still checked |

A paid-dependent run binds its original session stamp. Losing access without an
independent earned right freezes the run immediately and defers the existing menu
exit/cleanup path. Termination is idempotent, unpauses for navigation, restores time
scale and resets transient GameState without fabricating completion/rewards/refunds.
Already valid resource/progress commits are not reversed. Another account cannot
adopt the run. Acquiring independent earned access keeps the run usable after logout.
Free/earned runs and mode-assigned content remain unaffected by paid invalidation.

Only lifecycle hooks change in the pre-existing large game.gd; capture/grid/seed,
StagePlan, RNG, motion and gameplay algorithms are unchanged. No unrelated size
refactor is included. New source files/functions follow the 400/40 line limits.

## Verification boundaries and release requirements

Focused tests use actual API/projection/journal control-flow ports and a real Game
scene probe, deterministic account/connectivity/native-IO barriers and reentrant
GameState/boost callbacks. The probe intercepts only navigation and mission/leaderboard
IO; it executes actual entry, boost, arena/character and exit wiring. Tests verify
zero unauthorized dispatch, separate ownership, no paid-to-earned conversion,
single-use intent/resources and mode preservation. They are not device acceptance.

The preserved signed acceptance APK predates the paid spending journal and does
not validate this integration. Native Kotlin/backend tests and AARs are preserved
by hashes and not rebuilt or represented as rerun evidence.

Existing Store locale test test_store_tabs_keep_existing_tr_and_en_localization
expects STORE_BOOSTS="Boost'lar", while the baseline and unchanged CSV say
"Güçlendirmeler". Test source, CSV row and tab-label function are baseline-identical.
This pre-existing assertion mismatch stays OPEN for separately scoped 34E.3b
localization work; it must not be hidden as a passing full run. The separate
test_locale.gd 15-vs-18-locale expectation inconsistency also remains OPEN.

Production transport/raw-wire security, audit scalability/allocation boundaries,
production price approval, journal retention/shared-capacity metadata lifecycle,
legacy quota limitations, operator recovery, trusted connectivity/freshness,
physical Auth/Keystore/filesystem/device acceptance, Firebase/Play/KMS/IAM setup,
privacy/deletion, refund/operational recovery, full-game locale/UI and production
end-to-end acceptance remain OPEN. The known ObjectDB shutdown warning remains OPEN.
Separate final high-risk security review and authorized Git integration are pending.
After closure, 34E.3b will implement Store presentation/localization; it is not started.
