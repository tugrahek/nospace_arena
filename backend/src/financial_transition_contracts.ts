/** Descriptive review contracts only. No database, crypto trust, activation or financial capability. */
export const CONTRACT_BASELINE = "d9552c9c9e5f82feeec605cab3ef1e974b845a3d";
export const FINANCIAL_EQUIVALENCE = Object.freeze({ format: "nospace:financial-equivalence-contract:v1",
  authority: "none", authoritative: "v1", equivalence: "unproven", trustedRoot: false, cutoverEligible: false } as const);

interface Guarantee {
  readonly id: string; readonly v1: string; readonly shadow: string; readonly gap: string;
  readonly basis: string; readonly v2Equivalence: "unproven";
}
/** Accepted observations apply only within their stated limits; they are not production equivalence proofs. */
export const GUARANTEE_MATRIX: readonly Readonly<Guarantee>[] = Object.freeze(([
  { id: "conservation", v1: "Exact safe integers, per-source totals and complete ledger reconstruction within V1 bounds",
    shadow: "Accepted auditor and per-generation segment prefix conservation", gap: "Atomic integrated V2 credit/spend and cross-generation conservation unproven",
    basis: "spending_audit.ts; financial_audit.ts; fifo_segments.ts", v2Equivalence: "unproven" },
  { id: "fifo-provenance", v1: "Historical then-existing source pool; seconds/nanoseconds/ordinal purchaseId FIFO",
    shadow: "Same-snapshot source completeness and immutable generation/source identity",
    gap: "Dynamic credits, generation handover and compacted history must preserve historical order and source identity",
    basis: "funding_lots.ts; spending_audit.ts; funding_index.ts; fifo_segments.ts", v2Equivalence: "unproven" },
  { id: "atomicity", v1: "Wallet, used lots, allocation, ledger, entitlement/state and receipt commit atomically",
    shadow: "Emulator-only shadow state/debit/receipt/grant atomic transaction",
    gap: "Shadow atomicity is not financial/index atomicity; external anchor is not a Firestore atomic participant",
    basis: "credit.ts; paid_unlock_service.ts; shadow_segment_allocation.ts", v2Equivalence: "unproven" },
  { id: "idempotency-outcomes", v1: "Original immutable receipt, body conflict and all four business outcomes; current projection separate",
    shadow: "Scope-wide positive-receipt replay despite rejected generation transition",
    gap: "All outcomes, credit identity, generation transitions and current projections need integrated equivalence",
    basis: "credit.ts; paid_unlock_service.ts; shadow_segment_allocation.ts", v2Equivalence: "unproven" },
  { id: "historical-corruption", v1: "New-spend audit checks complete bounded source/allocation/ledger history at transaction snapshot",
    shadow: "Full cold audit or complete verified immutable supplied generation",
    gap: "Bounded paths cannot detect arbitrary post-checkpoint mutations of unread raw evidence at each spend",
    basis: "spending_audit.ts: auditSpending; financial_audit.ts: auditFinancialSnapshot", v2Equivalence: "unproven" },
  { id: "root-rollback", v1: "No cryptographic root or external monotonic anti-rollback guarantee",
    shadow: "Integrity hashes, authority:none/trustedRoot:false/freshness:unclaimed",
    gap: "Trusted bootstrap, authenticated root lineage, key lifecycle and independent current monotonic anchor absent",
    basis: "financial_audit_contracts.ts; funding_index_contracts.ts", v2Equivalence: "unproven" },
  { id: "eligibility-writers", v1: "New-spend audit observes wallet/source/outbox/review/tombstone/refund/catalog state",
    shadow: "Migration lease fencing does not fence V1 financial or eligibility writers",
    gap: "Every eligibility writer, operator path and legacy binary must share enforceable fencing",
    basis: "spending_audit.ts; consumption_outbox.ts; shadow_funding_migration.ts", v2Equivalence: "unproven" },
  { id: "receipt-compatibility", v1: "Version1 receipt/funding arrays <=32 sources; four one-time eligible rights",
    shadow: "Separate positive segment receipts; never valid substitutes for >32-source V1 receipts",
    gap: "Versioned representation and every reader/replay/client projection need approval and compatibility proof",
    basis: "spending_contracts.ts; paid_queries.ts; fifo_segment_contracts.ts", v2Equivalence: "unproven" },
  { id: "refund-trace", v1: "Original purchase-to-allocation/receipt/debit/right links; review/refund histories block new spend",
    shadow: "Complete version-bound reverse trace within fixed generation; refund execution is not implemented",
    gap: "Cross-generation reverse completeness and eligibility invalidation unproven; no refund/debt executor authorized",
    basis: "spending_audit.ts; financial_audit.ts; fifo_segment_trace.ts", v2Equivalence: "unproven" },
  { id: "migration-recovery", v1: "Bounded explicit historical funding migration; no balance-derived repair",
    shadow: "Confirmed timely capture, fenced emulator publication, no authority or cutover",
    gap: "Financial activation, recovery, external anchor ambiguity and safe rollback eligibility unproven",
    basis: "funding_migration.ts; shadow_funding_migration.ts", v2Equivalence: "unproven" },
  { id: "scalability", v1: "128 lots/allocations, 256 ledger entries, 32 sources/spend; overflow rejects",
    shadow: "2048-source snapshot and bounded per-generation proof; O(N) initialization; <=4 positive grants",
    gap: "Unbounded lifetime use, fragmentation, durable evidence availability and real contention not established",
    basis: "funding_lots.ts; spending_contracts.ts; fifo_segment_contracts.ts", v2Equivalence: "unproven" },
] satisfies Guarantee[]).map((row) => Object.freeze(row)));

/** Threat scope must remain explicit; accepting a new trust assumption does not prove the old guarantee. */
export const THREAT_MATRIX = Object.freeze([
  Object.freeze({ id: "untrusted-client", boundary: "Existing authenticated backend; no direct client financial writes", status: "existing-controls" }),
  Object.freeze({ id: "inconsistent-record", boundary: "V1 detects inconsistencies in the complete set audited for a new spend; bounded by snapshot/limits", status: "existing-bounded-detection" }),
  Object.freeze({ id: "unread-history-corruption", boundary: "A hash or signed checkpoint does not prove unread stored evidence is still present/unchanged", status: "cutover-blocker" }),
  Object.freeze({ id: "stale-writer-restore", boundary: "Old binaries, operators, restore/import/deletion and skipped fences must not alter eligible state", status: "cutover-blocker" }),
  Object.freeze({ id: "coherent-privileged-rewrite", boundary: "V1 cross-checks do not authenticate a fully coherent rewrite; same-store hashes add no independent trust", status: "not-a-v1-guarantee" }),
  Object.freeze({ id: "root-anchor-key-compromise", boundary: "Compromise of data writers plus every independent witness/key cannot be solved by this contract", status: "explicit-trust-boundary" }),
]);

/** Every registered entry still requires implementation proof; this inventory grants no writer authority. */
export const WRITER_FENCING = Object.freeze([
  Object.freeze({ id: "credit", path: "credit.ts", requirement: "Fence original credit and replay; purchase/wallet/lot/ledger/outbox/index identity" }),
  Object.freeze({ id: "spend", path: "paid_unlock_service.ts", requirement: "Fence all outcomes and original receipt/current-state projection; never reset requestId scope" }),
  Object.freeze({ id: "worker-review", path: "consumption_outbox.ts; consumption_integrity.ts; consumption_worker.ts", requirement: "Fence claim, malformed/expired/exhausted review and finish; retain8+3 and issued-provider-call ambiguity" }),
  Object.freeze({ id: "legacy-migration", path: "funding_migration.ts", requirement: "Fence source/audit writes; old binaries cannot bypass control" }),
  Object.freeze({ id: "identity-evidence", path: "account_binding.ts; token_store.ts", requirement: "Fence ownership/intent/token changes affecting validation or eligibility" }),
  Object.freeze({ id: "future-operator", path: "No enabled production writer supplied", requirement: "Catalog publish, refund, debt, tombstone, revoke, deletion, repair, import/restore and key rotation must be registered/fenced before enablement" }),
]);

export const CUTOVER_OBLIGATIONS = Object.freeze({
  "threat-equivalence": "Retain every existing guarantee; document new assumptions and counterexamples without relabeling weaker integrity as equivalence",
  "complete-bootstrap": "One complete audited snapshot, including exhausted sources, all receipts and eligibility evidence; source identity bijection, no inferred balance repair",
  "root-authenticity": "Approved trust origin and independent verification bind schema/project/environment/owner, root/parent, sequence/epoch, wallet/entitlement/eligibility versions, counts and evidence/refund digests",
  "monotonic-anchor": "Authenticated current per-scope sequence/root binding, non-equivocation, rollback resistance and key rotation/revocation/recovery; hash equality, signatures or clocks alone insufficient",
  "corruption-equivalence": "Prove V1-equivalent new-spend detection for missing/conflicting/corrupted historical and live evidence; unread raw-record corruption remains a blocker",
  "every-writer-fenced": "Complete writer/IAM/credential inventory; scope/global policy epoch+mode+version checked in each transaction; legacy and privileged bypass prevented or explicitly unresolved",
  "eligibility-atomicity": "Review/refund/tombstone/ownership/catalog changes invalidate the eligible head atomically; no audit window or asynchronous stale authorization",
  "atomic-credit-spend": "All financial source/index/wallet/ledger/receipt/grant/version changes share one atomic transaction; external Play/KMS/anchor calls never assumed atomic with Firestore",
  "exact-conservation": "Safe integers, no rounding/negative balances, per-source original=available+allocated and exact wallet/ledger totals before and after each transition",
  "historical-fifo": "Exact seconds/nanoseconds/ordinal purchaseId over sources eligible at that historical debit; late credit never rewrites old spend evidence",
  "source-identity": "Preserve original purchase, credit, catalog, owner/environment and refund links; no synthetic merged lots, skipped fragments or evidence pruning",
  "cross-generation-lineage": "Fenced parent/version CAS and source-wise conservation; no reset/rebased consumed capacity, competing active roots or stale publication",
  "scope-idempotency": "Scope-wide request and purchase identities survive generation/cutover/recovery; same body returns original outcome, mismatch conflicts; no automatic financial retries",
  "receipt-outcomes": "Preserve purchased/already-owned/insufficient-balance/catalog-changed, zero-debit outcomes and historical receipt vs current projection semantics",
  "receipt-compatibility": "V1 <=32-source schema unchanged; V2 representation and every reader require separately approved explicit versioning, never truncated or impersonated V1 arrays",
  "refund-trace": "Complete version-bound purchase-to-all-generations/receipts/debits/grants reverse trace and authenticated pagination termination; unsupported refund/debt/reversal histories reject",
  "snapshot-completeness": "Same snapshot/version throughout pagination/resume; durable timely capture confirmation and cumulative uncertain-read accounting preserved, no cleanup dependency",
  "migration-eligibility": "Resumable idempotent fenced shadow capture/build; full same-state verification before activation; overflow/corruption/conflict quarantines without automatic deletion",
  "activation-eligibility": "Independent security/equivalence acceptance, compatible readers, exclusive writers and verified current anchor plus atomic control-pointer CAS; separate explicit production approval",
  "recovery-eligibility": "Ambiguity, expired/unconfirmed capture, missing anchor/key/evidence or failed quarantine blocks authorization; retain old roots; no automatic V1 fallback after any V2 mutation",
  "integrity-availability": "Durable readable source/catalog/receipt evidence for every retained root; checkpoint authenticity is not proof of current storage availability; signing failure never creates authority",
  "resource-contention": "Measure worst-case proof/docs/index entries/request/read/write/lock duration and contention at boundary+1; overflow aborts atomically; shadow11/4 is not an integration budget",
  "long-lived-wallet": "Prove bounded incremental work and complete paged cold audit beyond2048 sources,45s capture and O(N) restart limits; compaction retains identities/traces; finite caps remain fail-closed",
  "independent-review": "Frozen final fingerprints, independent oracle/race/crash/corruption/restore/key-loss tests, exact unique evidence identities and separately accepted security review",
} as const);
export type CutoverObligation = keyof typeof CUTOVER_OBLIGATIONS;
export const OBLIGATION_IDS: readonly CutoverObligation[] = Object.freeze(Object.keys(CUTOVER_OBLIGATIONS) as CutoverObligation[]);
export interface EvidenceDeclaration {
  readonly obligation: CutoverObligation; readonly status: "missing" | "claim-only"; readonly artifactSha256: string | null;
}
export interface EquivalenceDossier {
  readonly format: "nospace:financial-equivalence-dossier:v1"; readonly baseline: typeof CONTRACT_BASELINE;
  readonly scope: { readonly projectId: string; readonly environment: "test" | "production"; readonly uid: string };
  readonly declarations: readonly EvidenceDeclaration[];
}
export interface EquivalenceAssessment {
  readonly contract: typeof FINANCIAL_EQUIVALENCE;
  readonly scope: EquivalenceDossier["scope"];
  readonly claimedEvidence: readonly CutoverObligation[]; readonly missingEvidence: readonly CutoverObligation[];
  readonly unresolved: readonly CutoverObligation[];
}
/** No caller content, paths, SDK causes or private configuration in errors. */
export class FinancialContractError extends Error {
  constructor() { super("financial-contract-invalid"); this.name = "FinancialContractError"; }
}
function requireContract(ok: unknown): asserts ok { if (!ok) throw new FinancialContractError(); }
/** Closed data-only records reject getters without invoking them, symbols, inherited fields and prototypes. */
function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  requireContract(value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype);
  const fields = Object.getOwnPropertyDescriptors(value); const names = Reflect.ownKeys(fields);
  requireContract(names.length === keys.length && keys.every((k) => Object.hasOwn(fields, k)));
  for (const key of keys) requireContract(fields[key]!.enumerable && Object.hasOwn(fields[key]!, "value"));
  return Object.fromEntries(keys.map((k) => [k, fields[k]!.value]));
}
/** Bounded dense arrays only; inspect descriptors rather than reading caller-owned indices. */
function declarations(value: unknown): readonly unknown[] {
  requireContract(Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype);
  const fields = Object.getOwnPropertyDescriptors(value as object) as Record<string, PropertyDescriptor>;
  const length = fields.length?.value as unknown;
  requireContract(typeof length === "number" && Number.isSafeInteger(length) && length >= 0 && length <= OBLIGATION_IDS.length);
  requireContract(Reflect.ownKeys(fields).length === length + 1);
  const result: unknown[] = [];
  for (let n = 0; n < length; n++) {
    const field = fields[String(n)]; requireContract(field?.enumerable && Object.hasOwn(field, "value")); result.push(field.value);
  }
  return result;
}
function scope(value: unknown): EquivalenceDossier["scope"] {
  const v = record(value, ["projectId", "environment", "uid"]);
  requireContract(typeof v.projectId === "string" && /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u.test(v.projectId));
  requireContract(v.environment === "test" || v.environment === "production");
  requireContract(typeof v.uid === "string" && v.uid.length > 0 && v.uid.length <= 128 && v.uid.trim() === v.uid &&
    !/[\u0000-\u001f\u007f/]/u.test(v.uid) && v.uid !== "." && v.uid !== ".." && !/^__.*__$/u.test(v.uid));
  return Object.freeze({ projectId: v.projectId, environment: v.environment, uid: v.uid });
}
function declaration(value: unknown): EvidenceDeclaration {
  const v = record(value, ["obligation", "status", "artifactSha256"]);
  requireContract(typeof v.obligation === "string" && Object.hasOwn(CUTOVER_OBLIGATIONS, v.obligation));
  requireContract(v.status === "missing" || v.status === "claim-only");
  requireContract(v.status === "missing" ? v.artifactSha256 === null :
    typeof v.artifactSha256 === "string" && /^[a-f0-9]{64}$/u.test(v.artifactSha256));
  return Object.freeze({ obligation: v.obligation as CutoverObligation, status: v.status, artifactSha256: v.artifactSha256 as string | null });
}
/** Validate and detach documentary claims. A digest is a reference, never a verified artifact or trust root. */
export function readEquivalenceDossier(value: unknown): EquivalenceDossier {
  try {
    const v = record(value, ["format", "baseline", "scope", "declarations"]);
    requireContract(v.format === "nospace:financial-equivalence-dossier:v1" && v.baseline === CONTRACT_BASELINE);
    const owner = scope(v.scope); const entries = declarations(v.declarations).map(declaration);
    requireContract(new Set(entries.map((e) => e.obligation)).size === entries.length);
    return Object.freeze({ format: v.format, baseline: CONTRACT_BASELINE, scope: owner, declarations: Object.freeze(entries) });
  } catch { throw new FinancialContractError(); }
}
/** Always blocked, including a fully claimed dossier. This function cannot authorize any financial transition. */
export function assessEquivalence(value: unknown): EquivalenceAssessment {
  const dossier = readEquivalenceDossier(value);
  const claims = new Set(dossier.declarations.filter((d) => d.status === "claim-only").map((d) => d.obligation));
  return Object.freeze({ contract: FINANCIAL_EQUIVALENCE, scope: dossier.scope,
    claimedEvidence: Object.freeze(OBLIGATION_IDS.filter((id) => claims.has(id))),
    missingEvidence: Object.freeze(OBLIGATION_IDS.filter((id) => !claims.has(id))), unresolved: OBLIGATION_IDS });
}
