# Offline provider qualification

This package prepares a closed, synthetic qualification candidate. Parsing a
configuration or rendering a service is not resource, billing, deployment,
migration or production authorization. Provider acceptance is still pending.

## Approved target

| Setting | Offline binding |
| --- | --- |
| Existing Google Cloud project | `nospace-stg-arena`, exact match only |
| Cloud Run region | `europe-west3`, exact match only |
| Neon location | AWS Frankfurt; direct host ending `.eu-central-1.aws.neon.tech` |
| Neon plan | Owner-selected Free; actual account/usage must be checked separately |
| Monthly cost target | USD 0-6; planning target, not an enforced spending cap |
| Google Cloud budget alert | Actual owner-confirmed preparation is recorded privately; an alert is not a hard cap |

The former generic `nospace-qual-*` Google project selector is no longer accepted.
The service name still uses that qualification prefix. Runtime identity, image
repository and secret version must bind to the exact approved project:

- `nospace-qual-runtime@nospace-stg-arena.iam.gserviceaccount.com`
- `europe-west3-docker.pkg.dev/nospace-stg-arena/qualification/backend@sha256:<reviewed-digest>`
- `projects/nospace-stg-arena/secrets/neon-reader/versions/<pinned-number>`

`qualification-config.example.json` intentionally remains unusable: image digest,
secret version, Neon target identifiers, lineage and short session expiry still
need actual reviewed values. The example service name is not a created service.
Do not replace placeholders with guessed provider identifiers or credentials.

## Preserved boundaries

The qualification wrapper narrows the existing Neon parser to AWS Frankfurt.
Generic Neon validation remains unchanged. Direct TLS, endpoint identity,
read-only reader/database names, actual PostgreSQL version, immutable provenance,
short expiry and per-checkout ACL/lineage inspections all remain required.
The wrapper cannot verify the Neon billing plan or account ownership offline.

Runtime identity remains separate from owner, deployer and schema/publisher
identities. Future IAM access must be limited to the required secret; its numeric
version stays pinned in the application configuration. Attached metadata identity,
checksum/UTF8/size/deadline validation and redacted failures are unchanged.

The candidate keeps IAM invocation checks, min0/max1, concurrency8, request-based
CPU1/memory1Gi, startup boost off and database-free health probes. Existing public
or inherited invoker bindings require separate owner review. Max1 and an alert
are not hard total-cost caps; count revision overlap, all pools and admin reserve.

The explicit qualification entry serves liveness only. Readiness, operator probe
and domain HTTP routes stay closed. It starts no ADC, Firebase, database or secret
access. The exported one-checkout probe is not an HTTP endpoint or scheduled job.
Default entry, financial/auth guards, durable limiter and SQL001-013 are unchanged.

## Offline review workflow

After scoped compilation, run the existing stdout-only renderer from `backend/`:

```text
node tools/qualification_prepare.mjs service <private-config.json>
node tools/qualification_prepare.mjs inventory <private-config.json>
```

Keep filled configurations and rendered target inventories private. The renderer
creates no resources, IAM bindings, secrets, budgets or SQL. Focused config,
secret, probe and entry tests use synthetic data and local loopback only.

Target, IAM, image, secret and bootstrap/provider acceptance remain separate gates.
Any cloud resource/API/IAM change, image push, deployment, spending, migration or
production activation needs its own explicit authorization. Creating the account
or linking billing does not grant that authority.

## A3 offline candidates

The approved A3 names are service `nospace-qual-arena`, Job
`nospace-qual-arena-probe`, database `p2_neon_arena` and reader
`p2_neon_reader_arena`. Only the new A3 renderers narrow these names; the accepted
A1/A2 parser, inactive example and service contract remain unchanged.

```text
node tools/qualification_prepare.mjs job <private-config.json>
node tools/qualification_prepare.mjs bootstrap <private-config.json>
```

These commands print JSON only. `executable: false` means the tool has no SQL or
deployment executor; the contained SQL is a review candidate for separately
authorized execution. There is no execute option or remote orchestration script.
Filled configurations, SQL candidates and runtime measurements remain private.

### Minimal database bootstrap and password boundary

Use only an owner-verified empty synthetic branch in the existing Frankfurt Free
project. Inventory every reachable database and effective PUBLIC privilege first;
a database-scoped grant cannot prove branch-wide isolation. Do not adopt an
unknown existing target or alter another database to make the review pass. If
isolation requires another branch/resource, stop for a separate decision.

The candidate separates CREATE DATABASE (outside a transaction, from template0)
from transactional initialization inside the exact new database. The executing
administrator owns the database/schema; the reader owns nothing. Initialization
rejects a wrong database/version, changed session identity, non-owner executor,
existing reader, application schema, object or non-system function. Unknown
provider-installed objects are a blocker, not permission to revoke their rights.
There is no IF NOT EXISTS, upsert, automatic retry or cleanup.

Only `finance.deployment` and `finance.lifecycle_schema` are created. Both have a
singleton constraint. The single joined row must retain diagnostic lineage:
configured nonzero 64-hex identity, project `demo-nospace-wallet`, environment
`test`, mode `diagnostic`, schema_version 1 and lifecycle 2. This label is not the
GCP project, ownership proof, financial publication or a migration version claim.
SQL001-013, wallet/identity/progress/entitlement data and financial functions are
not installed. A changed/missing marker remains a fail-closed admission failure.

The SQL-created reader starts NOLOGIN with no password, no ownership, no elevated
flags and no memberships in other roles. It receives CONNECT, finance USAGE and
SELECT on exactly the two marker tables. PUBLIC database/schema rights and the
creator's default PUBLIC function EXECUTE are removed only in this new database.
No future-table blanket SELECT or function EXECUTE is granted. Read-only default
and search_path are set; actual ACLs must still reject writes after read-only is
turned off. Every real checkout retains existing TLS/session/ACL/lineage checks.

**Do not assume PASSWORD NULL can be reset.** Neon documents an initial password
requirement for Console/CLI/API resets. Future approved owner execution must:

1. Keep the SQL-created reader NOLOGIN. Capture its OID, attributes, settings,
   both membership directions and effective ACLs, without credential contents.
2. Seed a strong, throwaway plaintext password through a verified-TLS, non-recording external
   client. Never put the final password in SQL, SQL Editor history, argv, saved
   scripts or logs. Neon does not support a client-hashed SCRAM verifier or psql
   `\password` for this operation. Password SQL may appear in pg_stat_statements;
   therefore the seed must never be usable as the final runtime credential.
3. Reset this existing role through Neon control plane, without recreating it.
   Transfer the generated final password directly into the approved secret
   version through an owner-controlled secure path. No reset response is logged.
4. A reset can drop endpoint connections and wake an idle compute; first verify
   there are no unrelated workloads/sessions. Wait for the last provider
   operation to finish; the old password can remain valid until then. An
   ambiguous reset response is not permission to reset again automatically.
   Compare OID, NOLOGIN, settings, ACLs
   and memberships. SQL-created roles must not gain neon_superuser membership.
   PostgreSQL 16+ can grant the provisioning creator ADMIN on the new reader
   without INHERIT/SET; that incoming relationship is distinct from the reader
   being a member of another role. Inspect both and retain administrator trust.
5. Enable LOGIN only after separate owner/provider acceptance, then authenticate
   directly as the reader and run unchanged inspections. Do not SET ROLE from
   an admin session or relax guards to accommodate a provider difference.

No password seed, API reset or LOGIN activation is generated or executed by this
package. Local PostgreSQL can rehearse password changes and ACL stability; it
cannot prove Neon password propagation/reset semantics. Provider verification
remains OPEN. Sources: [Neon roles](https://neon.com/docs/manage/roles),
[reset API](https://neon.com/docs/reference/api/branches/reset-project-branch-role-password).

### Job and measurement contract

The separate Job uses the exact approved identity/image/project, gen2,
CPU1/memory1Gi, taskCount1/parallelism1, maxRetries0 and task timeout60s. There is no
execute token, trigger, scheduler, HTTP listener, health probe or secret mount.
Its native Job environment requires task index0, attempt0 and count1. Service
metadata is rejected, never fabricated. Both entries reject the same ambient
credential/PG/emulator/proxy/metadata overrides. Service-only validation remains
service-only, including inside the shared attached-account secret transport.

The Job entry performs one existing read-only session/marker probe and closes
its pool. It cannot run application SQL or bootstrap. Failure is fixed/redacted;
there is no retry. An application watchdog exits unsuccessfully at55s and the
platform task limit is60s. Neither changes existing pool1000ms, inspection5000ms
or financial30/25/5s budgets. Success is emitted only after close and final
environment/expiry validation. A terminated/failed attempt is not success.

Output records execution ID, a random Node-process instance ID, probe elapsed
time and process uptime. `containerReuse` and `neonWakeState` remain NOT_MEASURED.
Two sequential Job executions do not prove a warm/reused container. Probe time
excludes image pull, scheduling and pre-process startup; process uptime is not a
container-start measurement. Future cold/warm Neon qualification must retain
independent provider suspend/awake evidence and full operator end-to-end timing.
Service container reuse requires separate instance evidence. Never relabel the
second Job as warm solely because it followed the first.
Sources: [runtime contract](https://docs.cloud.google.com/run/docs/container-contract),
[task template](https://docs.cloud.google.com/run/docs/reference/rest/v2/TaskTemplate).

### Development, optional diagnostics and release prerequisites

Local Android account/API wiring, emulator integration and test builds can proceed
with synthetic adapters and fixtures. The isolated HTTP/session-marker diagnostic
is not a prerequisite for that independent work. It does not verify purchase
credits, account ownership, restore/refund behavior or production readiness.

Run the remaining private HTTP and single read-only Job diagnostic when the live
staging backend is actually needed. Until then record it as DEFERRED / NOT PASS.
Cold/warm comparisons, container reuse and lifetime RSS are optional follow-up
measurements, not requirements for local integration. Reuse accepted image,
application, IAM and deployment evidence; recheck only the affected binding and
current target state. Do not require an enterprise-wide IAM audit for a bounded
synthetic test or change unrelated account permissions.

A real-money release still needs correct authentication/ownership, server-side
Play verification and idempotent financial behavior, private credential handling,
signing/store configuration and device acceptance. Production activation, real
purchases and destructive data changes retain their explicit authorization.
The existing four-hour window and cumulative access/spend limits do not renew
when a script is rerun. Forecasts and alerts are not hard invoice caps; keep the
existing monthly target and clean up exact owned resources after a diagnostic.
Retain verified TLS, IAM-private invocation, the accepted attached runtime
identity and its secret-level least-privilege grant. Do not broaden IAM, network
access or credentials to complete a diagnostic.

### Ordinary-file execution

Use the versioned Python files under `backend/tools/qualification` directly with
Python3, gcloud and Docker. No dependency installation or image rebuild is needed.
The previous accepted bundle is read only for pinned JSON data and its OCI tar;
no launcher or Python module is imported or executed from it. Python cache files
are normal and do not affect setup. Docker's standard registry client and an
isolated gcloud credential-helper configuration replace the custom upload API.
See [Docker authentication](https://docs.cloud.google.com/artifact-registry/docs/docker/authentication).

```sh
python3 backend/tools/qualification/run.py --bundle /path/to/accepted-data.zip \
  --owner OWNER_ACCOUNT --approved-window-start ALREADY_APPROVED_UTC_START
```

This defaults to read-only journal reconciliation. `--execute` selects one new
journal child after validating prior cleanup and cumulative counters; reentry is
cleanup-only. It performs the affected private HTTP checks, at most one Job, and
scoped cloud cleanup. No reservation is reclaimed, no secret payload is read by
the operator, and old journals remain unchanged. A failed stage reports its name
and redacted error type/code instead of a generic patch error. Reader NOLOGIN,
original expiry and zero sessions must still be reconciled through the existing
admin containment path after any actual run. Cloud functional success alone
never claims final reader containment or production acceptance.

For a previous setup STOP, `contain.py --owner OWNER_ACCOUNT` is a standalone
checkpoint: it disables only the pinned secret version if currently enabled,
checks the exact service/Job targets and registry inventory, and reads the existing
cumulative bound.
It never launches/deletes a workload, resets counters or changes database access.
Existing target resources are reported for ownership reconciliation, not adopted
or blindly deleted. All tools preserve TLS verification and redact provider errors.
