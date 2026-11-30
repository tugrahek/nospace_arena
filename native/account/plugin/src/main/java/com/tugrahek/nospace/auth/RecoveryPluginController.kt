package com.tugrahek.nospace.auth

import java.util.UUID
import java.util.concurrent.Executor

/** Testable async native boundary. JSON/JNI translation lives only in the Godot plugin. */
internal class RecoveryPluginController(private val store: PurchaseRecoveryStore,
    private val gate: RecoverySessionGate, private val io: Executor, delivery: Executor) {
    class Event(val request: Long, val generation: Long, val kind: String, val data: Map<String, Any>) {
        override fun toString() = "RecoveryEvent($kind)"
    }
    private class Bound(val handle: PurchaseRecoveryStore.CheckoutHandle, val checkout: RecoveryCheckout)
    private val handles = mutableMapOf<String, Bound>()
    @Volatile private var attachment = 0L
    @Volatile private var sink: ((Event) -> Unit)? = null
    @Volatile private var delivery: Executor? = delivery

    fun attach(listener: (Event) -> Unit, executor: Executor? = delivery) { attachment++; delivery = executor; sink = listener }
    fun detach() { attachment++; sink = null; delivery = null }

    /** UID is never an argument. Generation is checked against native accepted trust, not adopted. */
    fun submit(request: Long, generation: Long, operation: String, id: String, revision: Long, fields: Array<String>) {
        val binding = attachment
        if (request !in 1..RecoveryCodec.MAX_REVISION || generation !in 1..RecoveryCodec.MAX_REVISION) return
        val lease = try { gate.acquire() } catch (_: RecoveryFailure) { null }
        if (fields.size > 7 || fields.sumOf { it.toByteArray(Charsets.UTF_8).size.toLong() } > 65536) {
            delivery?.execute {
                if (binding == attachment && lease != null && lease.principal.generation == generation) {
                    try { gate.check(lease); sink?.invoke(Event(request, generation, "invalid_record", emptyMap())) }
                    catch (_: RecoveryFailure) { }
                }
            }
            return
        }
        val original = fields.clone()
        io.execute {
            var kind = "ok"
            var data: Map<String, Any> = emptyMap()
            try {
                if (operation !in setOf("late", "quarantine")) {
                    if (lease == null || lease.principal.generation != generation) throw RecoveryFailure("stale_session")
                    gate.check(lease)
                }
                data = execute(operation, id, revision, original, lease)
            } catch (failure: RecoveryFailure) { kind = failure.code }
            catch (_: Exception) { kind = "storage_unavailable" }
            val result = Event(request, generation, kind, data)
            delivery?.execute {
                // Even errors are fenced; late writes while logged out intentionally deliver nothing.
                if (binding != attachment || lease == null || lease.principal.generation != generation) return@execute
                try { gate.check(lease); sink?.invoke(result) } catch (_: RecoveryFailure) { }
            }
        }
    }

    private fun execute(op: String, id: String, revision: Long, f: Array<String>, lease: RecoverySessionGate.Lease?): Map<String, Any> {
        fun count(size: Int) { if (f.size != size) throw RecoveryFailure("invalid_record") }
        return when (op) {
            "reserve" -> {
                count(7)
                val checkout = RecoveryCheckout(f[0], f[1], f[2], f[3], f[4], f[5], f[6])
                val reserved = store.reserve(lease!!, checkout)
                val handle = UUID.randomUUID().toString()
                handles[handle] = Bound(reserved.handle, checkout)
                mapOf("record" to metadata(store.read(lease, reserved.id)), "handle" to handle)
            }
            "list" -> { count(0); mapOf("records" to store.list(lease!!).map { metadata(it) }) }
            "read", "claim" -> {
                count(0)
                val record = store.read(lease!!, id)
                metadata(record) + if (op == "claim") mapOf("token" to record.token) else emptyMap()
            }
            "capture" -> {
                count(5)
                val record = store.read(lease!!, id)
                val checkout = record.checkout ?: throw RecoveryFailure("invalid_record")
                match(checkout, f)
                metadata(preserveConflict(f) { store.capture(lease, id, revision, f[0], f[1]) })
            }
            "late" -> {
                count(5)
                val bound = handles[id] ?: throw RecoveryFailure("invalid_handle")
                match(bound.checkout, f)
                preserveConflict(f) { store.captureLate(bound.handle, f[0], f[1]) }; emptyMap()
            }
            "quarantine" -> {
                count(6)
                store.quarantine(f[0], RecoveryObservation(f[2], f[3], f[4], f[1], f[5])); emptyMap()
            }
            "permit" -> {
                count(2)
                val next = f[1].toLongOrNull() ?: throw RecoveryFailure("invalid_record")
                if (next.toString() != f[1]) throw RecoveryFailure("invalid_record")
                metadata(store.permit(lease!!, id, revision, f[0], next))
            }
            "mark" -> { count(2); metadata(store.mark(lease!!, id, revision, f[0], f[1])) }
            else -> throw RecoveryFailure("invalid_record")
        }
    }

    private fun match(checkout: RecoveryCheckout, fields: Array<String>) {
        if (fields[1] !in setOf("PENDING", "PURCHASED")) throw RecoveryFailure("invalid_record")
        if (checkout.sku != fields[2] || checkout.accountBinding != fields[3] || checkout.profileId != fields[4]) {
            store.quarantine(fields[0], RecoveryObservation(fields[2].take(128), fields[3].take(128),
                fields[4].take(128), fields[1], "attribution_conflict"))
            throw RecoveryFailure("context_conflict")
        }
    }

    private fun <T> preserveConflict(fields: Array<String>, action: () -> T): T = try { action() }
    catch (failure: RecoveryFailure) {
        if (failure.code == "token_conflict") store.quarantine(fields[0],
            RecoveryObservation(fields[2], fields[3], fields[4], fields[1], "attribution_conflict"))
        throw failure
    }

    private fun metadata(r: RecoverySnapshot): Map<String, Any> = mapOf(
        "id" to r.id, "revision" to r.revision, "phase" to r.phase, "reason" to r.reason,
        "verifyCount" to r.submissions, "statusCount" to r.statusDispatches,
        "intentId" to (r.checkout?.intentId ?: ""), "sku" to (r.checkout?.sku ?: ""),
        "binding" to (r.checkout?.accountBinding ?: ""), "profile" to (r.checkout?.profileId ?: ""),
        "option" to (r.checkout?.purchaseOption ?: ""), "offer" to (r.checkout?.offerId ?: ""),
        "expiresAt" to (r.checkout?.expiresAt ?: ""))
}
