package com.tugrahek.nospace.auth

import java.security.MessageDigest
import java.security.SecureRandom

/** Durable spending identity and dispatch budgets; never grants ownership or mutates a wallet. */
internal class PaidSpendJournal(private val packageName: String, private val deployment: String,
    private val gate: RecoverySessionGate, private val files: RecoveryFiles, private val crypto: RecoveryCrypto,
    private val budget: RecoveryStorageBudget = RecoveryStorageBudget(listOf(files to 64)),
    private val retry: PaidSpendRetryPolicy = PaidSpendRetryPolicy(), private val random: SecureRandom = SecureRandom()) {
    private data class Permit(val principal: RecoveryPrincipal, val request: PaidSpendRequest, val revision: Long,
        val endpoint: String, val call: Long, val attempt: Long, val epoch: Long, val attachment: Long)
    private val permits = mutableMapOf<String, Permit>()
    private val dispatched = mutableMapOf<String, Permit>()
    class Grant(val record: PaidSpendSnapshot, val ticket: String) { override fun toString() = "PaidSpendGrant" }

    /** Called only for explicit new intent. A lost prepare acknowledgement never creates another identity. */
    fun prepare(lease: RecoverySessionGate.Lease, kind: String, item: String, catalog: Long): PaidSpendSnapshot = guarded {
        gate.check(lease)
        val owner = lease.principal.owner
        val existing = list(lease).filter { it.phase != "RESOLVED" }
        if (existing.isNotEmpty()) {
            val r = existing.singleOrNull() ?: throw RecoveryFailure("context_conflict")
            if (r.request.itemKind != kind || r.request.itemId != item || r.request.catalogVersion != catalog) {
                throw RecoveryFailure("spend_pending")
            }
            gate.check(lease); return@guarded r
        }
        val r = PaidSpendSnapshot(owner, PaidSpendRequest(newId(), kind, item, catalog))
        PaidSpendCodec.validate(r); budget.check(true); commit(r, null, lease); gate.check(lease); r
    }

    fun list(lease: RecoverySessionGate.Lease): List<PaidSpendSnapshot> = guarded {
        gate.check(lease); budget.check(false)
        val prefix = partition(lease.principal.owner) + "_"
        val result = files.names().map { it.substringBeforeLast('.') }.toSet().filter { it.startsWith(prefix) }
            .map { load(it.substringAfter('_'), lease.principal.owner) ?: throw RecoveryFailure("invalid_snapshot") }
        gate.check(lease); result
    }

    fun read(lease: RecoverySessionGate.Lease, id: String): PaidSpendSnapshot = guarded {
        gate.check(lease); budget.check(false)
        val r = load(id, lease.principal.owner) ?: throw RecoveryFailure("not_found")
        gate.check(lease); r
    }

    fun waitMillis(lease: RecoverySessionGate.Lease, r: PaidSpendSnapshot): Long = guarded {
        gate.check(lease); retry.remaining(r)
    }

    /** One dispatch, one confirmed revision. Failure may spend budget but can never return a grant. */
    fun permit(lease: RecoverySessionGate.Lease, id: String, revision: Long, request: PaidSpendRequest,
        endpoint: String, call: Long, attempt: Long, epoch: Long, attachment: Long): Grant = guarded {
        val before = read(lease, id); match(before, revision, request)
        if (endpoint !in setOf("paid_unlock", "paid_receipt") || call !in 1..PaidSpendCodec.MAX_REVISION ||
            attempt !in 1..PaidSpendCodec.MAX_REVISION || epoch !in 1..PaidSpendCodec.MAX_REVISION) throw RecoveryFailure("invalid_record")
        if (before.phase in setOf("RESOLVED", "PAUSED", "REVIEW")) throw RecoveryFailure("submission_blocked")
        if (retry.remaining(before) > 0) throw RecoveryFailure("backoff")
        val post = endpoint == "paid_unlock"
        if ((post && before.posts >= 5) || (!post && before.lookups >= 10)) {
            commit(before.changed(phase = "PAUSED", reason = "budget"), before, lease)
            throw RecoveryFailure("submission_blocked")
        }
        // After a possible POST, a lookup must be observed before another logical POST attempt.
        val prior = dispatched[before.owner + ":" + id]
        val refresh = prior != null && prior.principal == lease.principal && prior.endpoint == endpoint &&
            prior.call == call && prior.attempt + 1 == attempt && prior.epoch == epoch && prior.attachment == attachment &&
            prior.revision == before.revision && before.phase in setOf("DISPATCHING", "RECONCILING")
        if (post && before.posts > 0 && before.reason != "receipt_unknown" && !refresh) {
            throw RecoveryFailure("submission_blocked")
        }
        val after = before.changed(phase = if (post) "DISPATCHING" else "RECONCILING", reason = "",
            posts = before.posts + if (post) 1 else 0, lookups = before.lookups + if (post) 0 else 1)
        commit(after, before, lease); gate.check(lease); retry.remaining(after)
        // At most one outstanding native capability per record; earlier grants cannot transfer to a retry.
        permits.entries.removeAll { it.value.request.requestId == id && it.value.principal.owner == after.owner }
        val ticket = newId()
        permits[ticket] = Permit(lease.principal, request, after.revision, endpoint, call, attempt, epoch, attachment)
        Grant(after, ticket)
    }

    /** Invalid consumption burns the capability too; a caller cannot probe then reuse it. */
    fun consume(lease: RecoverySessionGate.Lease, ticket: String, request: PaidSpendRequest, endpoint: String,
        call: Long, attempt: Long, epoch: Long, attachment: Long) = guarded {
        val p = permits.remove(ticket) ?: throw RecoveryFailure("invalid_permit")
        gate.check(lease)
        if (p.principal != lease.principal || p.request != request || p.endpoint != endpoint || p.call != call ||
            p.attempt != attempt || p.epoch != epoch || p.attachment != attachment) throw RecoveryFailure("invalid_permit")
        val r = read(lease, request.requestId)
        if (r.revision != p.revision || r.phase !in setOf("DISPATCHING", "RECONCILING")) throw RecoveryFailure("invalid_permit")
        gate.check(lease)
        dispatched[r.owner + ":" + request.requestId] = p
    }

    /** Closed transitions. RESOLVED observations are retained and never grant cleanup authority. */
    fun mark(lease: RecoverySessionGate.Lease, id: String, revision: Long, request: PaidSpendRequest,
        phase: String, reason: String, outcome: String): PaidSpendSnapshot = guarded {
        val before = read(lease, id); match(before, revision, request)
        if (before.phase in setOf("RESOLVED", "PAUSED", "REVIEW") || phase !in setOf("AMBIGUOUS", "RESOLVED", "PAUSED", "REVIEW")) {
            throw RecoveryFailure("invalid_record")
        }
        if (reason == "receipt_unknown" && before.phase != "RECONCILING") throw RecoveryFailure("invalid_record")
        if (phase == "RESOLVED" && before.phase !in setOf("DISPATCHING", "RECONCILING")) throw RecoveryFailure("invalid_record")
        val after = before.changed(phase = phase, reason = reason, outcome = outcome)
        PaidSpendCodec.validate(after); commit(after, before, lease); gate.check(lease)
        permits.entries.removeAll { it.value.request.requestId == id && it.value.principal.owner == after.owner }
        after
    }

    private fun match(r: PaidSpendSnapshot, revision: Long, request: PaidSpendRequest) {
        if (r.request != request) throw RecoveryFailure("context_conflict")
        if (r.revision != revision || revision >= PaidSpendCodec.MAX_REVISION) throw RecoveryFailure("revision_conflict")
    }

    private fun commit(after: PaidSpendSnapshot, before: PaidSpendSnapshot?, lease: RecoverySessionGate.Lease) {
        gate.check(lease)
        if (after.owner != lease.principal.owner) throw RecoveryFailure("context_conflict")
        budget.check(false)
        if (before != null && (after.owner != before.owner || after.request != before.request || after.revision != before.revision + 1)) {
            throw RecoveryFailure("context_conflict")
        }
        if (before == null && load(after.request.requestId, after.owner) != null) throw RecoveryFailure("context_conflict")
        val plain = PaidSpendCodec.encode(after)
        val aad = aad(after.owner, after.request.requestId)
        val encoded = crypto.seal(plain, aad, files.names().isNotEmpty())
        if (encoded.size > RecoveryStorageBudget.SLOT_BYTES) throw RecoveryFailure("capacity_exceeded")
        val target = slot(after.owner, after.request.requestId, after.revision)
        // Recheck after encryption/metadata IO. A switch during the write may retain only the original owner's record.
        gate.check(lease)
        files.write(target, encoded)
        val actual = files.read(target) ?: throw RecoveryFailure("persistence_unconfirmed")
        if (!actual.contentEquals(encoded)) throw RecoveryFailure("persistence_unconfirmed")
        val opened = crypto.open(actual, aad)
        if (!opened.contentEquals(plain) || !PaidSpendCodec.encode(PaidSpendCodec.decode(opened)).contentEquals(plain)) {
            throw RecoveryFailure("persistence_unconfirmed")
        }
        gate.check(lease)
    }

    private fun load(id: String, owner: String): PaidSpendSnapshot? {
        if (!id.matches(Regex("[a-f0-9]{64}"))) throw RecoveryFailure("invalid_record")
        val versions = listOf(1L, 2L).mapNotNull { n ->
            val name = slot(owner, id, n)
            files.read(name)?.let { bytes ->
                if (bytes.size > RecoveryStorageBudget.SLOT_BYTES) throw RecoveryFailure("invalid_envelope")
                PaidSpendCodec.decode(crypto.open(bytes, aad(owner, id))).also {
                    if (it.owner != owner || it.request.requestId != id || slot(owner, id, it.revision) != name) {
                        throw RecoveryFailure("context_conflict")
                    }
                }
            }
        }.sortedBy { it.revision }
        if (versions.size == 2 && versions[1].revision != versions[0].revision + 1) throw RecoveryFailure("revision_conflict")
        return versions.lastOrNull()
    }

    private fun newId(): String = ByteArray(32).also { random.nextBytes(it) }.joinToString("") { "%02x".format(it.toInt() and 255) }
    private fun aad(owner: String, id: String) = PaidSpendCodec.aad(packageName, deployment, owner, id)
    private fun partition(owner: String) = MessageDigest.getInstance("SHA-256").digest(aad(owner, "partition"))
        .joinToString("") { "%02x".format(it.toInt() and 255) }
    private fun slot(owner: String, id: String, revision: Long) = partition(owner) + "_" + id + if (revision % 2 == 1L) ".a" else ".b"
    private fun <T> guarded(action: () -> T): T = synchronized(RecoveryStorageBudget.LOCK) {
        try { action() } catch (f: RecoveryFailure) { throw f }
        catch (_: Exception) { throw RecoveryFailure("storage_unavailable") }
    }
}
