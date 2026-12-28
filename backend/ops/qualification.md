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
| Google Cloud budget alert | USD 5, owner-approved value; no alert is created here |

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
