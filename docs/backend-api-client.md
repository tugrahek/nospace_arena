# Authenticated backend API client

`BackendApiClient` is a child under PurchaseService's coordinator, not an autoload.
No gameplay/Store code dispatches it. Its production `TRUSTED_ORIGIN` is intentionally empty: the default
client is unavailable and cannot dispatch requests. No production host, deployment,
Billing attribution, durable queue or paid-wallet application is activated here.
`REAL_PURCHASES_ENABLED=false` and the
[mandatory production transport release blocker](../backend/README.md#mandatory-production-release-blocker-http-transport-security-open)
remain unchanged. Client-side error handling does not resolve platform log/response security.

## Origin, transport and authentication

The only origin accepted with pre-tree injected test transports is the reserved
`https://api.nospace.invalid`. It cannot enable the real transport. Real configuration
must exactly match the separately approved compiled origin; an empty origin fails
closed. Canonical HTTPS DNS origins omit an explicit port and use port 443. Userinfo,
paths, queries, fragments, explicit ports and arbitrary caller URLs are rejected.
Adding a real host requires separate production-gate review, not a runtime preference.

Each HTTP attempt owns a fresh `HTTPRequest`. Timeout is 30 seconds, response body
limit 65536 bytes, redirects zero, gzip disabled, no download file. `TLSOptions.client()`
uses the default trusted CA chain and validates the hostname without an override.
No unsafe/custom TLS policy, HTTP fallback or alternate-origin token forwarding exists.
Configuration helpers can be inspected without making a request. Tests inject transport
events; they do not establish actual device TLS/network behavior.

The client uses the existing `AccountService`, whose cold start requires explicit
authentication. Each accepted API call captures UID, session generation, local request
ID and per-attempt identity. Token retrieval and HTTP completion recheck these values.
Unrelated token callbacks, old HTTP attempts and old sessions cannot deliver a result.
Logout/account switch cancels active work locally. `request_cancelled(request)` means
local cancellation, **not payment cancellation or proof that a server mutation stopped**.

Firebase ID tokens exist only transiently in callbacks and request headers. Verify
payloads, including purchase tokens, are held only in RAM for the current request and
its possible authentication retry, then released. No token is serialized to SaveData,
disk, logs or success/error signals. This is not a promise of memory zeroization.

Only a successful transport response from the configured origin with JSON content type,
`Cache-Control: no-store`, status 401 and exactly `{"error":"unauthenticated"}` permits
one forced token refresh and one identical method/path/body retry. A second 401 ends the
request. Refresh failure is `authentication_unavailable`; it grants nothing and does
not automatically sign out the user. Malformed/HTML/untrusted 401 responses do not refresh.

Verify and status additionally require a pre-tree coordinator attempt-permit callback.
Every actual dispatch, including the one allowed 401 recovery attempt, awaits a durable
native permit and rechecks session/request/attempt identity afterwards. Missing, failed,
malformed or stale permits create no transport. A consumed permit can be lost before
dispatch after a crash; safety deliberately favors over-counting rather than reuse.
No other retry is introduced. See [coordinator budgets](purchase-coordinator.md).

## Exact routes and results

| Client method | Backend request |
| --- | --- |
| `account_binding()` | POST `/v1/account-binding`, `{}` |
| `create_checkout_intent(sku)` | POST `/v1/checkout-intents`, `{sku}` |
| `verify_purchase(intent_id, sku, purchase_token)` | POST `/v1/purchases/verify`, `{intentId,sku,purchaseToken}` |
| `paid_wallet()` | GET `/v1/paid-wallet`, no body |
| `checkout_status(intent_id)` | GET `/v1/checkout-intents/{intentId}/status`, no body |

Zero return means the operation was not accepted (unavailable, busy, missing session,
invalid input or exhausted ID range). Accepted IDs are monotonic safe integers. There
is one in-flight operation per instance, including token retrieval/refresh. No startup
request, automatic purchase retry, polling scheduler or recovery mechanism is included.

`request_completed(request, uid, generation, operation, result, data)` publishes only
validated success DTOs (`result=ok`) or fixed error codes with empty data. Unknown external
errors, invalid bodies/headers, timeout, redirects, TLS errors and oversized responses
become `transport_unknown`. They remain ambiguous about payment and committed credit.
Known backend error/status pairs are allowlisted; raw server messages/headers are never
forwarded. Retry-After is not used to schedule retries in this client-only step.

`BackendApiContracts` enforces exact keys, primitive types, approved coin SKUs, opaque
64-character lowercase hexadecimal IDs, UTC millisecond timestamps and safe integers.
Request size is actual UTF-8 bytes (32768); token length follows the server's UTF-16
limit (16384 code units), with no controls or surrounding whitespace. No UID, amount,
package, environment or unknown request field is accepted.

The bounded JSON decoder rejects duplicate/escaped duplicate keys, malformed UTF-8,
unpaired surrogate escapes, trailing commas, controls and unsupported/deep structures.
Backend DTOs contain objects/primitives only; arrays are rejected. Numeric lexemes must
be canonical decimal integers within JavaScript's safe range; fractional/exponent forms
are rejected even if mathematically integral. Integers are decoded directly to Godot
64-bit integers, avoiding float conversion/rounding. These stricter rules match the
current backend JSON serialization; future contract changes need explicit review.

Historical credit, current wallet and consumption state retain distinct fields.
Negative paid debt and refunded/review purchase snapshots are supported. Null historical
credit/status means no committed credit observed, not unpaid or permission to repurchase.
Equal wallet/credit versions require equal balances; a current wallet cannot predate its
credit. Missing wallets accept only the server's active zero/version-zero/null-time
projection. Nothing creates credit, updates either wallet or invokes worker recovery.

## Verification and deferred integration

Focused GUT tests use the actual AccountService with injected native-account callbacks
and isolated per-attempt mock transports. They cover routes, strict DTO/JSON/size limits,
TLS configuration, origin rejection, one-refresh identity-preserving retries, repeated
401/failure, request/session fencing and redaction, while asserting unchanged Economy
state and the disabled purchase gate. No test contacts Firebase/Play/KMS or a live API.
Device TLS/Firebase interoperability remains NOT TESTED.

Final local verification: contracts 9/9, client 18/18 and AccountService 14/14;
41/41 GUT tests, 468 assertions, zero failures. Godot 4.6.3 import/parser passed.
The unchanged backend/Kotlin suites and Android packaging were not rerun.

Remaining work, in order:

1. 34E.2b: Billing attribution and Keystore-backed durable purchase recovery. Durable
   checkout/token persistence must precede Billing launch/API submission. Do not wire
   this transient client directly to real checkout before that work and release gates.
2. Firebase/OAuth test setup, physical Auth acceptance and verification of a current
   signed Android artifact (the existing AAB predates the logout-persistence fix).
3. Server-side paid spending, unlock and entitlement contracts/implementation before 34E.3.
4. 34E.3: Store and paid-wallet integration with explicit wallet separation.
5. Outstanding locale/UI failures and full game regression; no full GUT PASS is claimed.
6. Production HTTP transport and Firebase/Play/KMS security/provisioning acceptance.
7. Refund processing, scheduler and operational recovery.
8. End-to-end device purchase acceptance with authorized test accounts.
9. Android release preparation.
