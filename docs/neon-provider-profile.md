# Isolated Neon PostgreSQL profile

This is a local implementation and qualification profile, **not Neon provider
acceptance, deployment readiness or financial activation**. It has no server
entry, environment activation switch, HTTP adapter, publisher or financial API
composition. Existing Cloud SQL profiles and SQL001–009 remain unchanged.

## Scope and transaction reuse

`backend/src/neon/config.ts` parses an exact, immutable, expiring, synthetic-only
profile. `connection.ts` owns one bounded `pg` pool. `session.ts` checks the actual
checkout and existing test lineage before returning it.

The shared `transaction()` accepts its existing `connect` port without requiring
unused loopback deployment metadata. This is a type-only signature change; its
implementation, SERIALIZABLE isolation, 30s total / 25s transaction / 5s lock
budgets, commit handling and disposal remain unchanged. The Neon class deliberately
does **not** implement a `FinancialSession.deployment`, invent a loopback address
or widen `DiagnosticDeployment`. Existing diagnostic constructors, publication
issuers, Cloud SQL composition and refund/recovery authority remain unchanged.

This first profile is read-only. It cannot be passed directly to the existing
financial backend composition. Its lineage check never replaces
`finance.api_guard`, migration publication, verified principals or ownership.
No enrollment, catalog publication, request release, new token, provider purchase
verification, consumption, refund or recovery mutation is added.

## Configuration and transport

`backend/ops/neon-config.example.json` is intentionally invalid until a separately
approved owner supplies reviewed lineage and a short session. It contains no
password, live project binding or authority evidence. Parsing a profile proves
syntax and process-local provenance only; hashes and booleans are not authority.

- Only a direct endpoint matching the explicit endpoint ID is accepted. Pooled
  `-pooler` endpoints, arbitrary hosts, IPs, URLs, ports and unknown fields reject.
  Project, branch, endpoint and database must later be independently matched to
  the owned isolated provider target.
- Explicit `ssl` options require a trusted certificate and matching hostname,
  TLS1.2 or later. No URL can replace these settings. `direct-tls` means an
  **unpooled Neon endpoint**, using the standard PostgreSQL SSLRequest negotiation;
  it does not request PostgreSQL's separate direct-SSL-negotiation feature.
- Staging trusts Neon's managed proxy boundary. Every checkout verifies its actual
  `TLSSocket`: authorized CA chain, exact configured hostname, TLS1.2 or TLS1.3,
  live socket and unchanged socket identity throughout session/marker inspection.
  Missing or invalid transport fails before SQL; loss during inspection destroys
  the checkout. The SQL `tls` field remains mandatory boolean diagnostic evidence
  for the proxy-to-backend hop, not client encryption admission. Neon documents
  that [its proxy terminates TLS for direct and pooled connections](https://neon.com/docs/connect/connect-securely#check-that-a-connection-is-encrypted),
  so that field can be false. This does not assert end-to-end TLS inside Neon's
  managed infrastructure or relax SQL session, ACL, lineage or financial gates.
- Existing `pg` channel binding is enabled as a driver capability, not claimed as
  server-required SCRAM-SHA-256-PLUS acceptance. The actual authentication method
  still needs provider evidence.
- Pool size8, acquire1000ms, idle1000ms and query30000ms match existing bounds.
  Session inspection has one5000ms budget including pool wait. There is no
  automatic SQL retry or fallback backend.
- Password retrieval is an explicit asynchronous callback, separate from public
  configuration. Missing credentials fail closed. Ambient connection strings,
  `PGSSLMODE`, `PGOPTIONS`, host/user/password defaults cannot override the explicit
  driver options. Do not log pool options, callbacks or raw driver exceptions.
- Startup options pin read-only mode, `pg_catalog` search path and the inspection
  statement timeout. Each checkout is checked again. Failed inspection destroys
  the client; closed/expired profiles reject admission. Closing drains once and
  cannot reopen the pool.

Neon recommends certificate and hostname verification. Node-postgres documents
that connection-string SSL parameters can overwrite an `ssl` object; this profile
therefore accepts no connection string. See [Neon secure connections](https://neon.com/docs/connect/connect-securely)
and [node-postgres TLS configuration](https://node-postgres.com/features/ssl).

## Role and lineage qualification

The connected session must have the exact configured database, session login,
current role and PostgreSQL version; TLS, LOGIN and default read-only mode must
be active. The existing `finance.deployment` must identify the expected
`demo-nospace-wallet` test/diagnostic lineage, schema1 and lifecycle2, with exactly
one marker row. This is not a provider ownership or financial equivalence claim.

The dedicated SQL-created reader must have no role memberships at all, including
NOLOGIN, non-inherited, SET-reachable or administrative membership paths. It must
not own the database, application schemas, tables, views, sequences or functions;
have elevated role flags; create schemas/temp objects; mutate objects/columns;
use sequence mutation; manage parameters; or receive unsafe default privileges.
Application function execution is limited to the existing read-only
`finance.api_guard(text)` and `finance.audit_projection(text)` signatures, without
grant option. Unexpected executable application functions reject admission.

This is intentionally stricter than the Cloud SQL role arrangement. No existing
role or provider administrator is modified automatically. Even `INHERIT FALSE`
or `SET FALSE` membership is rejected here. Neon Console/API default roles can be
members of the administrative `neon_superuser`; those roles are unsuitable.
See [Neon roles](https://neon.com/docs/manage/roles).

A future authorized owner must supply the exact SQL bootstrap/grants, inspect
PUBLIC/default/column ACLs, review allowed function definitions/search paths and
prove admin/writer isolation. The profile adds no bootstrap or SQL migration and
does not claim that a trusted provider administrator cannot change state after a
check. Missing roles/catalog visibility/permissions fail closed. Publication,
schema inventory and actual writer exclusion remain separate acceptance gates.

## Local verification

After compilation, `npm run test:neon:local` selects configuration, controllable
pool lifecycle, shared transaction and optional owned local PostgreSQL tests.
It installs nothing. Keep build/cache/user outputs in an isolated workspace.

The optional PostgreSQL test requires `NEOSPACE_NEON_LOCAL_FIXTURE`, an explicit
descriptor for a **new owned loopback cluster**, its local certificate and an
ownership marker. The test verifies the server data directory before any DDL,
creates fresh test databases/reader roles, and applies byte-identical SQL001–007
only there. It never selects an existing diagnostic descriptor, original fence
target or cloud host. Without the descriptor this integration test is reported
SKIPPED, not a provider PASS.

The local TLS fixture adds its own generated certificate to its injected test
pool. Production options expose no custom-CA/SSL override field. Tests cover
actual SQL parsing, TLS checkout, read-only transactions, effective privilege
drift, marker rejection and shutdown, plus a real driver negative control that
refuses a plaintext server before credentials are sent. Controllable tests cover
inspection deadlines and COMMIT response loss. No local result establishes Neon
TLS certificate chains, authentication, control-plane identity or managed roles.

## Provider acceptance still OPEN

| Gate | Required evidence before provider use |
| --- | --- |
| Owned target | Independently approved project/branch/endpoint/database/region, isolation from existing history, TLS hostname/CA chain, secret access/rotation and effective provider/admin authority. No inferred ownership from DNS or a marker. |
| PostgreSQL compatibility | Exact version/patch, `xid8` and transaction IDs, PL/pgSQL, domains/partitions, catalogs/ACL visibility, security-definer functions/search paths, all SQL001–009 assumptions and any separately approved forward provider bootstrap. Accepted local PostgreSQL18 evidence does not certify Neon or other versions. |
| Roles | Real least-privilege reader and all inherited/SET/admin/PUBLIC/default/column privileges; no `neon_superuser` or hidden writer access; separate owner/enrollment/publication/recovery roles and actual schema inventory. |
| Transactions and sessions | Actual direct-session continuity, SERIALIZABLE conflicts/deadlocks, rollback, lock/statement/client deadlines, disconnects around COMMIT and exact retained-ID outcome lookup. No automatic financial retry or retokening. |
| Cold starts | Combined Cloud Run + Neon wake, DNS/TLS/auth/pool latency under unchanged budgets; timeout must fail closed. No automatic prewarming/polling or always-on compute to conceal a failure or cost increase. |
| Backup/restore | Approved plan retention/PITR/snapshots, RPO/RTO, isolated restore without overwriting any source, roles/secrets and full ledger/outbox/debt/receipt/fence integrity, retained-ID UNKNOWN reconciliation and authority requalification before serving. A branch or snapshot alone is not an accepted restore drill. |
| Operations and recovery | Provider suspension/maintenance, connection/secret rotation, bounded Run instance × pool sizing, monitoring without keeping compute awake, data/egress/storage/restore costs, durable consume/ack/refund scheduling and owner shutdown authority. |
| Financial activation | Existing publication/compatibility guards, account ownership/new-device recovery, physical Firebase/device/Play acceptance, P1/dense and cloud gates. Actual purchases and all financial activation remain disabled. |

Neon pooling uses PgBouncer transaction mode and cannot preserve all session
state. It is excluded from this profile; switching to it requires separate
same-transaction session/privilege qualification. See [Neon connection pooling](https://neon.com/docs/connect/connection-pooling).
Neither this module nor a local PostgreSQL PASS authorizes provisioning, deployment,
spending, migration/cutover or production purchases.
