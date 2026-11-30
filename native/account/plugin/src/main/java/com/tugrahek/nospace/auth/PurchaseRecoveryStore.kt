package com.tugrahek.nospace.auth

import java.security.MessageDigest
import java.util.IdentityHashMap
import java.util.UUID

/** No financial operations, network, timers, deletion or engine-facing UID arguments exist here. */
internal class PurchaseRecoveryStore(private val packageName: String, private val deployment: String,
    private val gate: RecoverySessionGate, private val files: RecoveryFiles, private val crypto: RecoveryCrypto) {
    class CheckoutHandle internal constructor() { override fun toString() = "CheckoutHandle" }
    class Reservation(val id: String, val handle: CheckoutHandle) { override fun toString() = "RecoveryReservation" }
    private class Capability(val original: ByteArray, val id: String, val owner: String)
    private val handles = IdentityHashMap<CheckoutHandle, Capability>()

    /** Full two-slot space is charged before launch, including token growth and quarantine records. */
    fun reserve(lease: RecoverySessionGate.Lease, checkout: RecoveryCheckout): Reservation = guarded {
        gate.check(lease)
        val owner = lease.principal.owner
        val snapshot = RecoverySnapshot(newId(), owner, 1, checkout, "", 0, 0, phase = "RESERVED")
        val original = RecoveryCodec.encode(snapshot)
        ensureCapacity()
        if (list(lease).any { it.checkout?.intentId == checkout.intentId }) throw RecoveryFailure("checkout_conflict")
        commit(snapshot, null)
        gate.check(lease)
        val handle = CheckoutHandle()
        handles[handle] = Capability(original, snapshot.id, owner)
        Reservation(snapshot.id, handle)
    }

    fun read(lease: RecoverySessionGate.Lease, id: String): RecoverySnapshot = guarded {
        gate.check(lease)
        val result = migrate(load(id, lease.principal.owner) ?: throw RecoveryFailure("not_found"))
        gate.check(lease)
        result
    }

    fun list(lease: RecoverySessionGate.Lease): List<RecoverySnapshot> = guarded {
        gate.check(lease)
        val owner = lease.principal.owner
        val prefix = ownerPrefix(owner) + "_"
        val values = recordNames().filter { it.startsWith(prefix) }.map {
            migrate(load(it.substringAfter('_'), owner) ?: throw RecoveryFailure("invalid_snapshot"))
        }
        gate.check(lease)
        values
    }

    /** Current-session persistence for owned-query recovery; revision prevents lost updates. */
    fun capture(lease: RecoverySessionGate.Lease, id: String, revision: Long, token: String, phase: String = "UNKNOWN"): RecoverySnapshot = guarded {
        gate.check(lease)
        val before = load(id, lease.principal.owner) ?: throw RecoveryFailure("not_found")
        checkRevision(before, revision)
        val after = capture(before, token, phase)
        gate.check(lease)
        after
    }

    /** Opaque native-issued capability: append one token to its immutable checkout, even after logout.
     * It cannot read, reassign, change checkout/evidence/retry data, or authorize any submission. */
    fun captureLate(handle: CheckoutHandle, token: String, phase: String = "UNKNOWN"): Unit = guarded {
        val capability = handles[handle] ?: throw RecoveryFailure("invalid_handle")
        val before = load(capability.id, capability.owner) ?: throw RecoveryFailure("not_found")
        val initial = RecoverySnapshot(before.id, before.owner, 1, before.checkout, "", 0, 0, phase = "RESERVED")
        if (!RecoveryCodec.encode(initial).contentEquals(capability.original)) throw RecoveryFailure("context_conflict")
        capture(before, token, phase)
        Unit
    }

    /** Consume the persistent retry unit before a future coordinator sends anything. No scheduler exists. */
    fun reserveSubmission(lease: RecoverySessionGate.Lease, id: String, revision: Long, nextAttemptAt: Long): RecoverySnapshot = guarded {
        gate.check(lease)
        val before = load(id, lease.principal.owner) ?: throw RecoveryFailure("not_found")
        checkRevision(before, revision)
        if (before.token.isEmpty() || before.submissions >= RecoveryCodec.MAX_SUBMISSIONS || before.evidence != null) {
            throw RecoveryFailure("submission_blocked")
        }
        val after = before.updated(submissions = before.submissions + 1, nextAttemptAt = nextAttemptAt)
        commit(after, before)
        gate.check(lease)
        after
    }

    /** Persist evidence for future server-validated cleanup. Evidence alone grants no deletion authority. */
    fun recordEvidence(lease: RecoverySessionGate.Lease, id: String, revision: Long, evidence: RecoveryEvidence): Unit = guarded {
        gate.check(lease)
        val before = load(id, lease.principal.owner) ?: throw RecoveryFailure("not_found")
        checkRevision(before, revision)
        commit(before.updated(evidence = evidence), before)
        gate.check(lease)
        Unit
    }

    /** Unattributed tokens remain ownerless and cannot be listed or reassigned through a session. */
    fun quarantine(token: String, observation: RecoveryObservation? = null): Unit = guarded {
        val prefix = ownerPrefix("") + "_"
        if (recordNames().filter { it.startsWith(prefix) }.any { load(it.substringAfter('_'), "")?.token == token }) return@guarded
        val snapshot = RecoverySnapshot(newId(), "", 1, null, token, 0, 0, phase = "REVIEW", observation = observation)
        RecoveryCodec.validate(snapshot)
        ensureCapacity()
        commit(snapshot, null)
        Unit
    }

    private fun capture(before: RecoverySnapshot, token: String, phase: String): RecoverySnapshot {
        if (phase !in setOf("UNKNOWN", "PENDING", "PURCHASED")) throw RecoveryFailure("invalid_record")
        if (before.checkout == null || token.isEmpty()) throw RecoveryFailure("invalid_record")
        if (before.token.isNotEmpty()) {
            if (before.token != token) throw RecoveryFailure("token_conflict")
            if (phase == "PURCHASED" && before.phase in setOf("UNKNOWN", "PENDING")) {
                return before.updated(phase = phase).also { commit(it, before) }
            }
            return before
        }
        val after = before.updated(token = token, phase = phase)
        commit(after, before)
        return after
    }

    /** Consumes an HTTP attempt, including a 401 recovery dispatch, before returning a permit. */
    fun permit(lease: RecoverySessionGate.Lease, id: String, revision: Long, kind: String, next: Long): RecoverySnapshot = guarded {
        gate.check(lease)
        val before = load(id, lease.principal.owner) ?: throw RecoveryFailure("not_found")
        checkRevision(before, revision)
        val after = when (kind) {
            "verify" -> {
                if (before.token.isEmpty() || before.submissions >= 5 || before.phase !in setOf("PURCHASED", "SUBMITTING", "AMBIGUOUS")) {
                    throw RecoveryFailure("submission_blocked")
                }
                before.updated(submissions = before.submissions + 1, phase = "SUBMITTING", nextAttemptAt = next)
            }
            "status" -> {
                if (before.checkout == null || before.statusDispatches >= 10) throw RecoveryFailure("submission_blocked")
                before.updated(statusDispatches = before.statusDispatches + 1)
            }
            else -> throw RecoveryFailure("invalid_record")
        }
        commit(after, before); gate.check(lease); after
    }

    /** Observations never grant credit, deletion, retry resets or automatic Billing relaunch. */
    fun mark(lease: RecoverySessionGate.Lease, id: String, revision: Long, phase: String, reason: String): RecoverySnapshot = guarded {
        gate.check(lease)
        val before = load(id, lease.principal.owner) ?: throw RecoveryFailure("not_found")
        checkRevision(before, revision)
        if (phase !in setOf("PENDING", "AMBIGUOUS", "PAUSED", "REVIEW", "CREDIT_OBSERVED", "CONSUMED_OBSERVED", "USER_CANCELLED", "LAUNCH_UNKNOWN")) {
            throw RecoveryFailure("invalid_record")
        }
        if (phase == "PENDING" && before.token.isEmpty()) throw RecoveryFailure("invalid_record")
        if (phase == "LAUNCH_UNKNOWN" && (before.phase != "RESERVED" || list(lease).any {
            it.id != id && it.phase !in setOf("USER_CANCELLED", "CONSUMED_OBSERVED")
        })) throw RecoveryFailure("launch_blocked")
        val after = before.updated(phase = phase, reason = reason)
        commit(after, before); gate.check(lease); after
    }

    private fun migrate(before: RecoverySnapshot): RecoverySnapshot {
        if (before.sourceVersion == 2) return before
        return before.updated(phase = "UNKNOWN", reason = "legacy").also { commit(it, before) }
    }

    private fun checkRevision(snapshot: RecoverySnapshot, revision: Long) {
        if (snapshot.revision != revision || revision >= RecoveryCodec.MAX_REVISION) throw RecoveryFailure("revision_conflict")
    }

    private fun commit(after: RecoverySnapshot, before: RecoverySnapshot?) {
        val records = recordNames()
        if (before == null && records.contains(ownerPrefix(after.owner) + "_" + after.id)) {
            throw RecoveryFailure("context_conflict")
        }
        val plain = RecoveryCodec.encode(after)
        if (before != null && (after.revision != before.revision + 1 || after.owner != before.owner || after.id != before.id)) {
            throw RecoveryFailure("revision_conflict")
        }
        val aad = aad(after.id, after.owner)
        val encoded = crypto.seal(plain, aad, files.names().isNotEmpty())
        if (encoded.size > SLOT_BYTES) throw RecoveryFailure("capacity_exceeded")
        val slot = slot(after.id, after.owner, after.revision)
        files.write(slot, encoded)
        val committed = files.read(slot) ?: throw RecoveryFailure("persistence_unconfirmed")
        if (!committed.contentEquals(encoded) || !crypto.open(committed, aad).contentEquals(plain)) {
            throw RecoveryFailure("persistence_unconfirmed")
        }
        val decoded = RecoveryCodec.decode(crypto.open(committed, aad))
        if (decoded.revision != after.revision || !RecoveryCodec.encode(decoded).contentEquals(plain)) {
            throw RecoveryFailure("persistence_unconfirmed")
        }
    }

    private fun load(id: String, owner: String): RecoverySnapshot? {
        if (!id.matches(Regex("[a-f0-9]{32}"))) throw RecoveryFailure("invalid_record")
        val prefix = ownerPrefix(owner) + "_" + id
        val versions = listOf("$prefix.a", "$prefix.b").mapNotNull { name ->
            files.read(name)?.let { bytes ->
                if (bytes.size > SLOT_BYTES) throw RecoveryFailure("invalid_envelope")
                RecoveryCodec.decode(crypto.open(bytes, aad(id, owner))).also {
                    if (it.id != id || it.owner != owner || slot(id, owner, it.revision) != name) {
                        throw RecoveryFailure("context_conflict")
                    }
                }
            }
        }.sortedBy { it.revision }
        if (versions.size == 2 && versions[1].revision != versions[0].revision + 1) throw RecoveryFailure("revision_conflict")
        return versions.lastOrNull()
    }

    private fun recordNames(): Set<String> {
        val names = files.names()
        if (names.any { !it.matches(Regex("[a-f0-9]{64}_[a-f0-9]{32}\\.[ab]")) }) {
            throw RecoveryFailure("storage_unavailable")
        }
        val records = names.map { it.substringBeforeLast('.') }.toSet()
        if (records.size > MAX_RECORDS || records.size.toLong() * RESERVATION_BYTES > MAX_BYTES) {
            throw RecoveryFailure("capacity_exceeded")
        }
        // Validate the global encrypted footprint, including other owners and quarantine, without decrypting it.
        if (names.any { (files.read(it) ?: throw RecoveryFailure("storage_unavailable")).size > SLOT_BYTES }) {
            throw RecoveryFailure("capacity_exceeded")
        }
        return records
    }

    private fun ensureCapacity() {
        val count = recordNames().size
        if (count >= MAX_RECORDS || (count + 1L) * RESERVATION_BYTES > MAX_BYTES) throw RecoveryFailure("capacity_exceeded")
    }

    private fun aad(id: String, owner: String) = RecoveryCrypto.aad(packageName, deployment, owner, id)
    private fun ownerPrefix(owner: String) = MessageDigest.getInstance("SHA-256")
        .digest(RecoveryCrypto.aad(packageName, deployment, owner, "partition")).joinToString("") { "%02x".format(it) }
    private fun slot(id: String, owner: String, revision: Long) = ownerPrefix(owner) + "_" + id + if (revision % 2 == 1L) ".a" else ".b"
    private fun newId() = UUID.randomUUID().toString().replace("-", "")

    private fun <T> guarded(action: () -> T): T = synchronized(LOCK) {
        try { action() } catch (failure: RecoveryFailure) { throw failure }
        catch (_: Exception) { throw RecoveryFailure("storage_unavailable") }
    }

    companion object {
        private val LOCK = Any()
        const val MAX_RECORDS = 256
        const val MAX_BYTES = 16L * 1024 * 1024
        const val SLOT_BYTES = 64 * 1024
        const val RESERVATION_BYTES = 2L * SLOT_BYTES
    }
}
