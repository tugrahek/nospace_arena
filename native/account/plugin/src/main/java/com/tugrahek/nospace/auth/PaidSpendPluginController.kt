package com.tugrahek.nospace.auth

import java.util.concurrent.Executor
import java.security.SecureRandom

/** Separate paid-only JNI protocol; no UID, Play token, file path or key is accepted. */
internal class PaidSpendPluginController(private val journal: PaidSpendJournal,
    private val gate: RecoverySessionGate, private val io: Executor) {
    class Event(val request: Long, val generation: Long, val kind: String, val data: Map<String, Any>) {
        override fun toString() = "PaidSpendEvent($kind)"
    }
    @Volatile private var attachment = 0L
    @Volatile private var sink: ((Event) -> Unit)? = null
    @Volatile private var delivery: Executor? = null
    private class Intent(val token: String, val lease: RecoverySessionGate.Lease, val attachment: Long,
        val fields: List<String>)
    private var intent: Intent? = null
    private val random = SecureRandom()

    @Synchronized fun attach(listener: (Event) -> Unit, executor: Executor): Long {
        attachment++; intent = null; delivery = executor; sink = listener
        return attachment
    }
    @Synchronized fun detach() { attachment++; intent = null; sink = null; delivery = null }

    /** Synchronous, memory-only capture before deferral. Replaces only an unsubmitted capability. */
    @Synchronized fun capture(generation: Long, kind: String, item: String, catalog: Long, binding: Long): String = try {
        val lease = gate.acquire()
        if (binding != attachment || sink == null || lease.principal.generation != generation) throw RecoveryFailure("stale_session")
        PaidSpendCodec.validate(PaidSpendSnapshot(lease.principal.owner, PaidSpendRequest("0".repeat(64), kind, item, catalog)))
        val token = ByteArray(32).also { random.nextBytes(it) }.joinToString("") { "%02x".format(it.toInt() and 255) }
        gate.check(lease)
        intent = Intent(token, lease, attachment, listOf(kind, item, catalog.toString()))
        token
    } catch (_: Exception) { "" }

    /** Every preparation path requires the original capability; there is no current-owner fallback. */
    @Synchronized private fun takeIntent(fields: Array<String>, generation: Long): RecoverySessionGate.Lease {
        val original = intent ?: throw RecoveryFailure("stale_session")
        if (fields.size != 4 || fields[3] != original.token) throw RecoveryFailure("invalid_record")
        intent = null
        if (original.attachment != attachment || original.lease.principal.generation != generation ||
            fields.take(3) != original.fields) throw RecoveryFailure("stale_session")
        gate.check(original.lease)
        return original.lease
    }

    fun submit(request: Long, generation: Long, op: String, id: String, revision: Long, fields: Array<String>) {
        if (request !in 1..PaidSpendCodec.MAX_REVISION || generation !in 1..PaidSpendCodec.MAX_REVISION) return
        val binding = attachment
        val valid = fields.size <= 8 && fields.all { it.length <= 128 } && id.length <= 64
        val original = if (valid) fields.clone() else emptyArray()
        val lease = try {
            if (op == "prepare") takeIntent(original, generation) else gate.acquire()
        } catch (_: RecoveryFailure) { return }
        io.execute {
            var code = "ok"
            var data: Map<String, Any> = emptyMap()
            try {
                if (binding != attachment || lease.principal.generation != generation) throw RecoveryFailure("stale_session")
                gate.check(lease)
                if (!valid) throw RecoveryFailure("invalid_record")
                data = execute(lease, binding, op, id, revision, original)
            } catch (f: RecoveryFailure) { code = f.code }
            catch (_: Exception) { code = "storage_unavailable" }
            val event = Event(request, generation, code, data)
            delivery?.execute {
                if (binding == attachment && lease.principal.generation == generation) {
                    try { gate.check(lease); sink?.invoke(event) } catch (_: RecoveryFailure) { }
                }
            }
        }
    }

    private fun execute(lease: RecoverySessionGate.Lease, binding: Long, op: String, id: String,
        revision: Long, f: Array<String>): Map<String, Any> {
        fun count(n: Int) { if (f.size != n) throw RecoveryFailure("invalid_record") }
        fun request() = PaidSpendRequest(id, f[0], f[1], number(f[2]))
        return when (op) {
            "prepare" -> {
                count(4)
                if (id.isNotEmpty() || revision != 0L) throw RecoveryFailure("invalid_record")
                metadata(lease, journal.prepare(lease, f[0], f[1], number(f[2])))
            }
            "list" -> { count(0); mapOf("records" to journal.list(lease).map { metadata(lease, it) }) }
            "read" -> { count(0); metadata(lease, journal.read(lease, id)) }
            "permit" -> {
                count(7)
                val grant = journal.permit(lease, id, revision, request(), f[3], number(f[4]), number(f[5]), number(f[6]), binding)
                mapOf("record" to metadata(lease, grant.record), "ticket" to grant.ticket)
            }
            "consume" -> {
                count(8)
                journal.consume(lease, f[7], request(), f[3], number(f[4]), number(f[5]), number(f[6]), binding)
                emptyMap()
            }
            "mark" -> { count(6); metadata(lease, journal.mark(lease, id, revision, request(), f[3], f[4], f[5])) }
            else -> throw RecoveryFailure("invalid_record")
        }
    }

    private fun number(value: String): Long {
        val n = value.toLongOrNull() ?: throw RecoveryFailure("invalid_record")
        if (n !in 1..PaidSpendCodec.MAX_REVISION || n.toString() != value) throw RecoveryFailure("invalid_record")
        return n
    }

    private fun metadata(lease: RecoverySessionGate.Lease, r: PaidSpendSnapshot): Map<String, Any> = mapOf(
        "requestId" to r.request.requestId, "itemKind" to r.request.itemKind, "itemId" to r.request.itemId,
        "catalogVersion" to r.request.catalogVersion, "revision" to r.revision, "phase" to r.phase,
        "reason" to r.reason, "postCount" to r.posts, "lookupCount" to r.lookups, "outcome" to r.outcome,
        "waitMs" to journal.waitMillis(lease, r))
}
