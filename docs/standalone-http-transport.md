# Standalone financial HTTP transport

This is a **local-only, disabled transport foundation**, targeting a Cloud Run
container. Production transport acceptance remains OPEN. No deployed ingress,
cloud resources, real adapters, production origin or real purchasing is installed.
The existing financial POST client remains injected-mock-only. Worker 8+3,
R1/P1, native journal permits and every unrelated release gate are unchanged.

## Entry and dependency boundary

`src/http_main.ts` is the container entry. It binds `0.0.0.0:$PORT` (default8080),
uses Node24 and installs fixed process-failure handlers before dynamically importing
transport code. Invalid PORT, listen/import failure, uncaught exceptions and
unhandled rejections print fixed identifiers only. It never initializes Firebase
Admin, Play or KMS; there is no environment switch or module-path injection that
installs production providers. API requests remain503 service-not-configured.

`createStandaloneServer(handler)` accepts the EXISTING `createApi(...)` handler
for guarded localhost tests. It does not recreate Auth, rate limiting, accounting,
DTO validation, verification, spending or projection. Production-mode createApi
construction still rejects production-adapters-unavailable. A future composition
requires a separate review; calling this factory is not production authorization.

No firebase-functions/Functions Framework import occurs on the standalone path.
This is the preferred controlled parser boundary; it calls the validated handler
directly and does not proxy requests to Functions. The container CMD selects
`http_main.js`, not package.json's legacy Functions `main`. The legacy `walletApi`
declaration now has constant `omit:true`, `invoker:"private"` and
`ingressSettings:"ALLOW_INTERNAL_ONLY"`. SDK discovery and the installed CLI's
backend resolution must produce no legacy HTTP target. No environment toggle
re-enables it. These declarations do not remove or secure an existing deployment.
A proxy rewrite or an undocumented parser hook is not an accepted isolation step.

## Three security boundaries

1. **Application-controlled HTTP.** Complete framing is collected as raw Buffer
   bytes, capped at32768. Content-Length is only an early rejection aid; streamed
   chunked bytes are measured independently. No decompression is supported.
   Existing strictJson performs fatal UTF8 decoding, JSON grammar/depth/node and
   decoded duplicate-key checks before handler dispatch. The same existing parser
   is intentionally reused; exactBody and DTO/domain safe-integer checks remain
   independently authoritative. There is no new JSON parser or schema relaxation.
2. **Node parser/socket.** insecureHTTPParser remains false. rawHeaders are checked
   before discarded/joined sensitive duplicates can reach a handler. CL/TE
   conflicts, duplicate CL and malformed framing can fail earlier in Node.
   clientError never prints/reflects the Error, rawPacket, URL or header values.
   Writable untouched sockets receive fixed JSON/no-store; an already-sent,
   disconnected or dispatched socket may simply close. That is not proof of a
   failed financial operation. Host is required manually before dispatch because
   Node's automatic missing-Host response cannot be customized; only that automatic
   response is disabled, not strict HTTP parsing. HTTP1.0, tunnels, upgrades,
   expectations and request trailers are rejected. Raw paths are not decoded,
   normalized, rewritten or stripped of queries before createApi route matching.
3. **Google ingress/platform.** Local socket tests do not establish Cloud Run's
   HTTP2-to-HTTP1 translation, duplicate-header normalization or pre-container
   401/403/429/503/504 behavior. Google can generate non-JSON responses outside
   application control. Full transport acceptance stays OPEN until isolated
   deployed tests establish acceptable no-reflection/log/cache behavior. Existing
   clients must continue treating HTML, malformed responses and disconnects as
   transport uncertainty, preserving original idempotency and recovery identity.

All application-controlled replies force JSON Content-Type, Cache-Control:no-store
and Connection:close, including health and error responses. There is no CORS grant.
The server does not log requests, URLs, query strings, headers or bodies. A future
logging layer must not serialize SDK/parser exceptions or token-bearing URLs.
Only existing validated handlers may supply domain results. Transport validation
may reject malformed input before Auth; domain authentication/status contracts
for admitted requests are unchanged. Rejected pre-dispatch inputs invoke no
financial handler; failures after dispatch may have committed side effects.

## Resource and lifecycle limits

Defaults:16KiB aggregate headers,100 header pairs,8192-byte Authorization,128
connections,128 independent process-wide handler slots,5s absolute header
deadline,15s absolute body deadline,30s handler
response deadline and one request per connection. Count truncation is disabled so
all headers remain visible within the byte bound. Application timers prevent
slow-drip traffic from resetting body/header deadlines. Parser overflow maps to413;
other malformed/timeout requests map to400 invalid-request. Handler exceptions or
response timeouts map to503 temporarily-unavailable with Retry-After:5.

Handler admission is a separate module-wide pool shared by every standalone
listener in this Node process. The fixed128 limit is a validated positive safe
integer, independent of socket count, with no per-listener override or waiting
queue. Admission is acquired synchronously immediately before the application
handler is invoked. Saturation returns503 temporarily-unavailable with JSON,
no-store and Retry-After:5 before application/Auth/rate-limit/financial dispatch.
Health and the closed no-adapter entry perform no application work and do not
consume these slots. This runtime uses one Node event loop; future worker or
cluster admission coordination requires separate review, not a per-listener reset.

A slot is released idempotently in finally only when the actual handler settles,
including synchronous throw, asynchronous rejection and success. Response finish,
client abort, timeout and late response suppression never release it. A permanently
pending handler intentionally keeps its slot: saturation fails closed until real
settlement or process termination. No eviction, expiry-based release, request retry
or assertion of financial cancellation is introduced. Accepted-work accounting
survives socket closure and listener replacement.

There are no automatic retries or cancellation/rollback claims. After dispatch a
handler may finish after a timeout, abort or SIGTERM. Late replies are suppressed;
receipt/status reconciliation with the original identity remains necessary.
A buffered invalid pipelined packet is rejected before deferred dispatch. A later
packet cannot undo an already dispatched transaction. The transport closes rather
than risk interleaving parser errors with an in-flight financial response.

SIGTERM/SIGINT stop admission for that listener before snapshotting its active
handler slots. Drain waits for sockets AND disconnected in-flight handlers, up to8s,
then closes remaining sockets. Deadline expiry does not release unsettled slots.
Repeated close calls reuse the same drain promise; other listeners retain the
shared budget and cannot inherit capacity from a closed listener. A fatal process error follows the same bounded drain and exits
nonzero; a repeated fatal error exits immediately. The main process has an8.5s
outer deadline. Windows tests exercise graceful shutdown through the same signal
handler via IPC; actual Linux/Cloud Run signal delivery remains deployment evidence.
Use /health and /ready through Cloud Run. The original /healthz and /readyz remain local aliases.
GET /health with an empty body reports only {status:ok} without calling the handler.
GET /ready remains503: liveness is not adapter readiness or payment availability.

## Container preparation (not built)

Build context is backend/. Dockerfile has separate TypeScript build, locked
production dependency and non-root runtime stages. npm ci uses the unchanged
package-lock.json with integrity verification and lifecycle scripts disabled.
Only src, package metadata and compiler configs enter the allowlisted context;
no .env, credentials, native config, tests, caches, exports or local manifests enter.
Runtime uses the node user and exec-form Node CMD. Cloud Run terminates TLS; this
container speaks HTTP1 to ingress. Use /health for a non-financial startup/liveness
probe; readiness deliberately stays closed.

The candidate versioned image tag matches the locally tested Node24.15.0 runtime;
it is not an immutable digest or a vulnerability certification. Before any build/
deployment, independently review the supported security patch, pin the selected
image digest, verify linux/amd64, scan dependencies/image, inspect the actual image
file list/USER/CMD, and test Linux startup/signals. No Docker installation, image
pull, image build or deployment was performed by this task. No cloud cost or
production availability conclusion follows from local compilation.

## Local verification commands

Use the existing installed dependencies; no dependency update is needed:

```
npm run build
npm run test:controlled-ingress
npm run test:transport:unit
```

The transport/API integration suite is appended to existing test:api:run; it uses
only guarded demo-nospace-wallet localhost Firestore fixtures, existing fake Auth,
Play and KMS, and real TCP sockets. Existing npm test now includes socket unit tests
without removing existing suites. A single emulator execution may run all compiled
*.test.js files with --test-concurrency=1 to avoid repeated emulator startup.
Do not direct emulator fixtures or injected handlers at an owned/live project.

Tests cover raw conflicting headers, actual multibyte UTF8 bytes, exact and
oversized fixed/chunked bodies, malformed/deep/duplicate-key JSON, unsafe domain
integers, compression, abort/EOF/deadlines, process failures, completed stdout/
stderr canary scans, unchanged rejected-input financial snapshots, valid credit/
spend/replay/receipt/FULL projection and committed-debit/lost-response ambiguity.
Admission regressions use explicit dispatch/settlement barriers over real sockets:
repeated abort/timeout/mixed workloads, global sharing across listeners, bounded
shutdown with retained slots, exact recovery without double release, success/throw/
rejection, and saturated actual paid API snapshots with zero dispatch/mutation.
Synthetic canaries are never real credentials or Play tokens. Historical Functions
parser exposure evidence remains a characterization of the unchanged framework
defect. The current tests verify endpoint omission instead of expecting that
retired HTTP route to run. Fresh-process standalone tests send the original five
malformed forms, invalid UTF8 and duplicate keys as the first request, then scan
completed stdout/stderr and assert fixed JSON/no-store responses. SDK discovery
and the installed CLI resolver are exercised with an in-memory non-omitted control;
no control listener is started. Original red/green logs and source/acceptance
fingerprints remain excluded from Git. Local success supports limited development
acceptance only; IA-SEC-01 production remediation remains unproven.

## Isolated deployed-ingress acceptance (still required)

After separately approved test-project provisioning, use synthetic data and cover:
raw duplicate/conflicting CL/TE/Authorization/Host headers over HTTP1 and HTTP2;
normalized/joined headers; malformed/truncated/oversized/slow/compressed input;
provider401/403/429/503/504 and socket reset; response cache behavior; completed
platform/request/error logs; legacy URL isolation; no financial effects for rejected
pre-dispatch traffic; committed-result ambiguity; health probes and SIGTERM/drain.
Verify IAM, Firebase revocation, TLS, response limits and no upstream retry of
financial POST. Keep real purchases and production adapters disabled. Any platform
exception to JSON/no-store requirements needs explicit security acceptance.

## Mandatory P2 legacy and direct-ingress isolation

The following are deployment prerequisites, not actions authorized by this code.
Production history and existing endpoint inventory remain UNKNOWN. Source omission,
a successful local resolver test, a digest or a proxy health check cannot satisfy
these prerequisites.

| Boundary | Enforceable control required in P2 | Required evidence |
| --- | --- | --- |
| Retired legacy Functions | Inventory all projects/regions/generations, Functions URLs, backing Cloud Run services, revisions/tag URLs, aliases and domain mappings. Remove the retired function and its unused serving resources, or keep it quarantined with no application invoker and effective private/internal-only access pending removal. | Owned resource inventory and actual configuration/IAM snapshots; every discovered legacy URL denies or is absent before the Functions parser can process a request. No controlled-container identity may invoke the retired service. |
| IAM quarantine | Keep the invoker IAM check enabled; remove public and broad authenticated invoker grants, inspect inherited/group/conditional permissions, and restrict network ingress. A private label or omitted source alone is insufficient. | Effective IAM/network review plus unauthenticated and unauthorized-identity direct probes, including malformed synthetic bodies; completed logs show no legacy parser invocation/body marker. |
| Controlled container | Serve the standalone Node entry only. If a load balancer is selected, prevent bypass through default service/revision URLs and alternative mappings using the approved ingress/IAM/default-URL controls. Do not forward financial requests to legacy Functions. | Direct-origin and intended-ingress probes over HTTP1/HTTP2, including cold starts, pre-container failures and completed platform logs. Test every inventoried path, not only the proxy URL. |
| Financial authority | Keep adapters, real purchases, workers, migration and cutover disabled. No timeout or ingress failure selects another backend or repeats a financial POST. | Existing financial gates plus separate deployment/owner acceptance; no production equivalence inferred from transport tests. |

Any remaining reachable legacy parser or direct bypass blocks P2 acceptance and
activation. Do not infer endpoint deletion from `omit:true`: existing resources
require explicit owned deployment/IAM operations and verification under separate
authorization. No deployment, IAM mutation, SDK patch, dependency upgrade or
production remediation is claimed here. Dense performance acceptance and P1 remain
OPEN; deployed ingress/IAM verification is mandatory for P2.

## Official references

- [Node24 HTTP/parser/clientError](https://nodejs.org/docs/latest-v24.x/api/http.html)
- [Cloud Run container contract](https://docs.cloud.google.com/run/docs/container-contract)
- [Cloud Run ingress and default URL controls](https://docs.cloud.google.com/run/docs/securing/ingress)
- [Cloud Run invoker IAM](https://docs.cloud.google.com/run/docs/securing/managing-access)
- [Firebase function lifecycle and explicit deletion](https://firebase.google.com/docs/functions/manage-functions)
- [Functions automatic body parsing](https://docs.cloud.google.com/run/docs/write-functions)
- [Cloud Run pricing](https://cloud.google.com/run/pricing)

## Staging preparation status

The optional typed readiness hook is used only by the separate staging entry and
shares transport admission, framing deadlines and drain behavior. Without a hook,
`/ready` remains503. The staging hook retains the original SQL publication and
compatibility guard; missing provenance stays503.
The [local staging candidate](backend-staging-operations.md) now includes an
empty-only, audited SQL publication path with separate reader/publisher roles,
exact outcome recovery and explicit session renewal. Local SQL and isolated
emulator checks passed; human acceptance remains pending. Unknown/nonempty
provenance stays closed. SQL001-008 and the existing guard are unchanged.
Resource definitions are offline only;
no ingress/IAM, dense, production or P1 acceptance is claimed.
