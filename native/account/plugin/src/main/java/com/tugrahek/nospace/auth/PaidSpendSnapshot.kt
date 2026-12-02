package com.tugrahek.nospace.auth

import java.io.*
import java.nio.ByteBuffer
import java.nio.CharBuffer
import java.nio.charset.CodingErrorAction

internal data class PaidSpendRequest(val requestId: String, val itemKind: String, val itemId: String,
    val catalogVersion: Long) { override fun toString() = "PaidSpendRequest" }

/** Terminal observations are bookkeeping only; no delete, entitlement or counter-reset authority. */
internal data class PaidSpendSnapshot(val owner: String, val request: PaidSpendRequest, val revision: Long = 1,
    val phase: String = "PREPARED", val reason: String = "", val posts: Int = 0, val lookups: Int = 0,
    val outcome: String = "") {
    override fun toString() = "PaidSpendSnapshot"
    fun changed(phase: String = this.phase, reason: String = this.reason, posts: Int = this.posts,
        lookups: Int = this.lookups, outcome: String = this.outcome) =
        copy(revision = revision + 1, phase = phase, reason = reason, posts = posts, lookups = lookups, outcome = outcome)
}

/** Bounded canonical binary v1; rejects extra bytes, invalid UTF-8 and incompatible states. */
internal object PaidSpendCodec {
    const val MAX_REVISION = 9007199254740991L
    const val MAX_PLAIN = 4096
    val PHASES = setOf("PREPARED", "DISPATCHING", "AMBIGUOUS", "RECONCILING", "RESOLVED", "PAUSED", "REVIEW")
    val REASONS = setOf("", "transport", "budget", "storage", "authentication", "integrity", "offline", "receipt_unknown")
    val OUTCOMES = setOf("purchased", "already-owned", "insufficient-balance", "catalog-changed")

    fun validate(r: PaidSpendSnapshot) {
        requireSafe(r.owner.isNotBlank() && r.owner.length <= 128 && r.owner.none { it.code < 32 })
        validateRequest(r.request)
        requireSafe(r.revision in 1..MAX_REVISION && r.posts in 0..5 && r.lookups in 0..10)
        requireSafe(r.phase in PHASES && r.reason in REASONS)
        requireSafe((r.phase == "RESOLVED") == (r.outcome in OUTCOMES))
        requireSafe(r.outcome.isEmpty() || r.outcome in OUTCOMES)
        requireSafe(r.phase != "PREPARED" || (r.posts == 0 && r.lookups == 0 && r.reason.isEmpty()))
        requireSafe(r.phase != "DISPATCHING" || r.posts > 0)
        requireSafe(r.phase != "RECONCILING" || r.lookups > 0)
        requireSafe(r.reason != "receipt_unknown" || (r.phase == "AMBIGUOUS" && r.lookups > 0))
    }

    fun validateRequest(r: PaidSpendRequest) {
        requireSafe(r.requestId.matches(Regex("[a-f0-9]{64}")) && r.catalogVersion in 1..MAX_REVISION)
        requireSafe(when (r.itemId) {
            "drag", "halt" -> r.itemKind == "character"
            "ember", "frost" -> r.itemKind == "arena"
            else -> false
        })
    }

    fun encode(r: PaidSpendSnapshot): ByteArray {
        validate(r)
        val bytes = ByteArrayOutputStream()
        DataOutputStream(bytes).use { o ->
            o.writeInt(0x4E535031); o.writeInt(1); o.text(r.owner); o.text(r.request.requestId)
            o.text(r.request.itemKind); o.text(r.request.itemId); o.writeLong(r.request.catalogVersion)
            o.writeLong(r.revision); o.text(r.phase); o.text(r.reason)
            o.writeInt(r.posts); o.writeInt(r.lookups); o.text(r.outcome)
        }
        return bytes.toByteArray().also { requireSafe(it.size <= MAX_PLAIN) }
    }

    fun decode(bytes: ByteArray): PaidSpendSnapshot = try {
        requireSafe(bytes.size <= MAX_PLAIN)
        DataInputStream(ByteArrayInputStream(bytes)).use { i ->
            requireSafe(i.readInt() == 0x4E535031 && i.readInt() == 1)
            val owner = i.text()
            val request = PaidSpendRequest(i.text(), i.text(), i.text(), i.readLong())
            val r = PaidSpendSnapshot(owner, request, i.readLong(), i.text(), i.text(), i.readInt(), i.readInt(), i.text())
            requireSafe(i.available() == 0); validate(r); r
        }
    } catch (f: RecoveryFailure) { throw f }
    catch (_: Exception) { throw RecoveryFailure("invalid_snapshot") }

    fun aad(packageName: String, deployment: String, owner: String, id: String): ByteArray {
        val bytes = ByteArrayOutputStream()
        DataOutputStream(bytes).use { o ->
            listOf("nospace.paid-spend", "1", packageName, deployment, owner, id).forEach { o.text(it) }
        }
        return bytes.toByteArray()
    }

    private fun DataOutputStream.text(value: String) {
        val buffer = Charsets.UTF_8.newEncoder().onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT).encode(CharBuffer.wrap(value))
        val bytes = ByteArray(buffer.remaining()); buffer.get(bytes); writeInt(bytes.size); write(bytes)
    }
    private fun DataInputStream.text(): String {
        val length = readInt(); requireSafe(length in 0..512 && length <= available())
        val bytes = ByteArray(length); readFully(bytes)
        return Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes)).toString()
    }
    private fun requireSafe(value: Boolean) { if (!value) throw RecoveryFailure("invalid_snapshot") }
}
