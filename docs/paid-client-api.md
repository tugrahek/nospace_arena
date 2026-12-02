# Paid client API and entitlement projection (34E.2c.4a)

Disabled client foundation only. The separate native journal/coordinator extension
is documented in [paid-spend-coordinator.md](paid-spend-coordinator.md). No Store,
gameplay, earned economy, production origin or backend activation. REAL_PURCHASES_ENABLED=false.
Production transport and audit scalability remain OPEN; prices unapproved, physical
acceptance PENDING. Native worker/recovery budgets are unchanged.

## Client contract

BackendApiClient now exposes paid_catalog(), paid_entitlements(),
paid_unlock_receipt(requestId), and paid_unlock(requestId,itemKind,itemId,catalogVersion).
Existing five operations and AccountService remain unchanged. The exact wire W/E/H/R
contracts are documented in paid-api.md and validated by PaidApiContracts.

Only four eligible permanent item identities are accepted. Catalog/entitlement arrays
are bounded at four, identities unique; full entitlement grant versions form1..N.
Historical/current snapshots, signed current balance, outcome-specific zero/positive
debits, UTC calendar timestamps and version/item/request correspondence are validated.
Wire receipt lookup verifies historical requestId; journal-bound dispatch additionally
verifies the complete original payload before projection acceptance, as POST does.
A historical spendId is validated as opaque; server financial identity remains authority.

Strict JSON now accepts arrays (max4 elements per array, depth8,1024 value nodes), preserving
fatal UTF8, decoded duplicate keys, integer-only safe numeric lexemes and64KiB size checks.
Unknown fields, unsafe values, duplicate items and contradictory DTOs are rejected.
TLS/hostname verification, fixed HTTPS origin/443, no redirects,30s timeout,32KiB requests,
64KiB responses, no compressed responses, no-store and redaction remain unchanged.

Financial POST is restricted to pre-tree injected transports at the reserved mock origin.
The gate runs BEFORE token acquisition and AGAIN at every dispatch, including the one
trusted401 auth retry. Both paid POST and receipt now additionally require native
durable reserve/consume capabilities and a current projection connectivity epoch.
Trusted401 may refresh once with another durable permit and identical bytes only in mock tests. Other
errors never cause automatic POST retries. Actual production origin remains empty.

New exact409/503 backend error pairs are recognized. Receipt404 is delivered as
receipt_unknown with no data, never failed/unpaid: an original POST may still be in flight.
Timeout, malformed/non-JSON and oversized responses yield transport_unknown, with no raw
body/token exposure. Original requestId/payload reconciliation is enforced by4b.

## Session-local projection

PaidProjection is an optional child Node, not an autoload. Configure it with the existing
AccountService before adding it to the tree; configure the API client with
configure_projection(view) before adding the client. The connectivity owner calls
set_connected() on a verified reconnection and set_offline() on network/transport loss.
Neither method alone grants rights; initial/reconnected authority needs a fresh full
paid_entitlements reconciliation. No disk cache or offline authority exists.

The client calls begin_dispatch(request,attempt,uid,generation,operation,fields) immediately
BEFORE the actual HTTP request, after token/permit waiting. The projection returns a
single-use, process-local object ticket bound to its current connectivity epoch, native
session metadata and a copied immutable payload. The client delivers successful DTOs
through accept(ticket,data); it discards tickets for failed/cancelled/401 attempts. Each
refresh retry binds a NEW ticket at dispatch. Response handlers never mint tickets.
Raw metadata cannot substitute for a registered object identity. If attached projection
is offline/unavailable, dispatch fails locally without HTTP. A valid HTTP result may
still be reported while its invalidated projection ticket is rejected; HTTP success is
never synonymous with active ownership. Consumers query the current projection.

Every offline transition clears outstanding tickets and invalidates paid authority.
Reconnect advances the epoch, but never authority. Late pre-offline responses remain
rejected even when UID/generation match. Only a valid, consistent full entitlement
snapshot dispatched in the new connected epoch clears the full-reconciliation barrier;
partial/history/catalog replies cannot restore invalidated rights. Wallet/catalog/right
high-water marks and integrity conflicts survive offline/reconnect and manual clear().
Only session change resets snapshots; old tickets remain invalid across logout/switch.

Wallet, catalog and account entitlement versions are independent. Older responses are
rejected without overwriting current state. Contradictory equal-version authoritative
content blocks usability for the session. Catalog entry order is not identity. Snapshot
access returns defensive copies. There is no Economy/SaveData/local unlock write.

Store intrinsic item fields separately from usable: recompute usability from the current
wallet status plus current right status. Signed debt does not invent a new server policy.
A partial R never establishes a complete entitlement view; an advanced account version
invalidates completeness until a full snapshot arrives. Partial/full explicit absence
is remembered within the version; an equal-version response cannot fill it or contradict
an existing item. A full snapshot is required before any paid item becomes usable.
Revoked/review rights, review/closed wallets, stale sessions and offline state are unusable.
Historical purchased alone grants no active ownership. Future entitlement version writers,
refunds or offline authority require separate contract/security review.

## Verification and remaining scope

Final focused GUT:171/171,1533assertions,14 scripts; API/DTO/projection, AccountService,
permits, purchase coordinator/races, recovery contracts, Billing bridge/backend and
purchase/delivery regressions. Fixtures are injected/synthetic, including actual multibyte
UTF8. No live request, physical acceptance, Kotlin/backend suite or Android export claim.

34E.2c.4b will add owner-authorized native durable spending journal and coordinator.
Approved policy:5 financial POST/10 receipt lookup dispatches, persistent counters including
auth retries,30/120/600/1800s backoff with bounded jitter and conservative restart delay.
No reset, replacement identity, offline spending, automatic wallet fallback or unresolved
record eviction. Native storage/session/durability design and physical acceptance remain
separate. No4b implementation is included here.

## R1 offline remediation evidence

Before fix, deterministic late-response reproduction:12/13 passing, R1 failed twice
(response accepted and offline usability resurrected), exit1. Preserved ignored log.
Final affected projection/API/permit/AccountService regression:64/64 PASS,645assertions,
5scripts,exit0. Two direct purchase-coordinator client consumers also passed26/26,
279assertions,2scripts. These disjoint runs provide90 final affected tests,924assertions. Includes19 projection and4 real-client injected-transport integration tests.
New dispatch after token waiting,401 retry epoch, repeated transitions, single-use/forged
objects, immutable fields, account switching, stale/conflicting versions and zero earned
mutation covered without timing sleeps. Prior171-test evidence remains historical; its
unaffected92 cases are preserved by source/dependency hash checks, not rerun or claimed
as a new combined182-test run. Final hashes and import/diff evidence recorded separately.
Physical/network/Keystore acceptance remains PENDING; all production gates stay closed.
