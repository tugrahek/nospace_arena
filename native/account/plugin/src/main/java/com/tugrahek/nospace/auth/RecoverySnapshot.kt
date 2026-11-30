package com.tugrahek.nospace.auth

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.nio.CharBuffer
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone

/** Immutable checkout input. Owner is deliberately absent and supplied only by the native gate. */
internal class RecoveryCheckout(val intentId: String, val sku: String, val accountBinding: String,
    val profileId: String, val purchaseOption: String, val offerId: String, val expiresAt: String) {
    override fun toString() = "RecoveryCheckout"
}

/** Evidence is preserved, not trusted: there is no caller-authorized terminal transition or delete API. */
internal class RecoveryEvidence(val purchaseId: String, val walletVersion: Long,
    val consumption: String, val serverTimestamp: String) {
    override fun toString() = "RecoveryEvidence"
}

/** Bounded untrusted observation, encrypted even when attribution is absent/conflicting. */
internal class RecoveryObservation(val sku: String, val binding: String, val profile: String,
    val state: String, val reason: String) { override fun toString() = "RecoveryObservation" }

internal class RecoverySnapshot(val id: String, val owner: String, val revision: Long,
    val checkout: RecoveryCheckout?, val token: String, val submissions: Int,
    val nextAttemptAt: Long, val evidence: RecoveryEvidence? = null,
    val phase: String = "UNKNOWN", val reason: String = "", val statusDispatches: Int = 0,
    val observation: RecoveryObservation? = null, val sourceVersion: Int = 2) {
    override fun toString() = "RecoverySnapshot"
    fun updated(token: String = this.token, submissions: Int = this.submissions,
        nextAttemptAt: Long = this.nextAttemptAt, evidence: RecoveryEvidence? = this.evidence,
        phase: String = this.phase, reason: String = this.reason, statusDispatches: Int = this.statusDispatches,
        observation: RecoveryObservation? = this.observation) =
        RecoverySnapshot(id, owner, revision + 1, checkout, token, submissions, nextAttemptAt, evidence,
            phase, reason, statusDispatches, observation)
}

/** Closed, bounded binary schema; no Java serialization, permissive JSON or implicit coercion. */
internal object RecoveryCodec {
    const val MAX_PLAIN = 60 * 1024
    const val MAX_SUBMISSIONS = 5
    const val MAX_STATUS = 10
    val PHASES = setOf("UNKNOWN", "RESERVED", "LAUNCH_UNKNOWN", "PENDING", "PURCHASED", "SUBMITTING",
        "AMBIGUOUS", "PAUSED", "REVIEW", "CREDIT_OBSERVED", "CONSUMED_OBSERVED", "USER_CANCELLED")
    val REASONS = setOf("", "legacy", "transport", "budget", "cancelled", "missing_attribution",
        "attribution_conflict", "missing_context", "invalid_purchase", "expired", "server_review", "storage")
    private const val MAGIC = 0x4E535231
    private val opaque = Regex("[a-f0-9]{64}")
    private val id = Regex("[a-f0-9]{32}")
    private val skus = setOf("coins_500", "coins_1500", "coins_4000")

    fun validate(value: RecoverySnapshot) {
        requireSafe(id.matches(value.id) && value.revision in 1..MAX_REVISION)
        requireSafe(value.submissions in 0..MAX_SUBMISSIONS && value.nextAttemptAt in 0..MAX_REVISION)
        requireSafe(value.sourceVersion in 1..2 && value.phase in PHASES && value.reason in REASONS && value.statusDispatches in 0..MAX_STATUS)
        requireSafe(value.token.length <= 16384 && value.token.toByteArray(Charsets.UTF_8).size <= 32768)
        requireSafe(value.token.none { it.code < 32 || it.code == 127 })
        requireSafe(value.submissions == 0 || value.token.isNotEmpty())
        if (value.checkout == null) {
            requireSafe(value.owner.isEmpty() && value.token.isNotEmpty() && value.submissions == 0 && value.evidence == null)
        } else {
            requireSafe(value.owner.isNotBlank() && value.owner.length <= 128 && value.owner.none { it.code < 32 })
            val c = value.checkout
            requireSafe(opaque.matches(c.intentId) && opaque.matches(c.accountBinding) && c.profileId == c.intentId)
            requireSafe(c.sku in skus && c.purchaseOption.isNotBlank() && c.purchaseOption.length <= 256 && c.offerId.length <= 256)
            requireSafe(timestamp(c.expiresAt))
        }
        value.evidence?.let {
            requireSafe(value.token.isNotEmpty() && opaque.matches(it.purchaseId) && it.walletVersion in 1..MAX_REVISION)
            requireSafe(it.consumption in setOf("pending", "consumed", "review_required") && timestamp(it.serverTimestamp))
        }
        value.observation?.let {
            requireSafe(listOf(it.sku, it.binding, it.profile).all { s -> s.length <= 128 && s.none { c -> c.code < 32 } })
            requireSafe(it.state in setOf("UNKNOWN", "PENDING", "PURCHASED") && it.reason in REASONS)
        }
    }

    fun encode(value: RecoverySnapshot): ByteArray {
        validate(value)
        val bytes = ByteArrayOutputStream()
        DataOutputStream(bytes).use { out ->
            out.writeInt(MAGIC); out.writeInt(2); out.text(value.id); out.text(value.owner); out.writeLong(value.revision)
            out.writeBoolean(value.checkout != null)
            value.checkout?.let { c -> listOf(c.intentId, c.sku, c.accountBinding, c.profileId,
                c.purchaseOption, c.offerId, c.expiresAt).forEach { out.text(it) } }
            out.text(value.token); out.writeInt(value.submissions); out.writeLong(value.nextAttemptAt)
            out.writeBoolean(value.evidence != null)
            value.evidence?.let { out.text(it.purchaseId); out.writeLong(it.walletVersion); out.text(it.consumption); out.text(it.serverTimestamp) }
            out.text(value.phase); out.text(value.reason); out.writeInt(value.statusDispatches)
            out.writeBoolean(value.observation != null)
            value.observation?.let { listOf(it.sku, it.binding, it.profile, it.state, it.reason).forEach { s -> out.text(s) } }
        }
        return bytes.toByteArray().also { requireSafe(it.size <= MAX_PLAIN) }
    }

    fun decode(bytes: ByteArray): RecoverySnapshot = try {
        requireSafe(bytes.size <= MAX_PLAIN)
        DataInputStream(ByteArrayInputStream(bytes)).use { input ->
            requireSafe(input.readInt() == MAGIC)
            val version = input.readInt(); requireSafe(version in 1..2)
            val id = input.text(); val owner = input.text(); val revision = input.readLong()
            val checkout = if (input.flag()) RecoveryCheckout(input.text(), input.text(), input.text(), input.text(),
                input.text(), input.text(), input.text()) else null
            val token = input.text(); val attempts = input.readInt(); val next = input.readLong()
            val evidence = if (input.flag()) RecoveryEvidence(input.text(), input.readLong(), input.text(), input.text()) else null
            val phase = if (version == 2) input.text() else "UNKNOWN"
            val reason = if (version == 2) input.text() else "legacy"
            val statuses = if (version == 2) input.readInt() else 0
            val observation = if (version == 2 && input.flag()) RecoveryObservation(input.text(), input.text(), input.text(), input.text(), input.text()) else null
            requireSafe(input.available() == 0)
            RecoverySnapshot(id, owner, revision, checkout, token, attempts, next, evidence, phase, reason, statuses, observation, version).also { validate(it) }
        }
    } catch (failure: RecoveryFailure) { throw failure }
    catch (_: Exception) { throw RecoveryFailure("invalid_snapshot") }

    private fun DataOutputStream.text(value: String) {
        val encoded = Charsets.UTF_8.newEncoder().onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT).encode(CharBuffer.wrap(value))
        val bytes = ByteArray(encoded.remaining()); encoded.get(bytes); writeInt(bytes.size); write(bytes)
    }
    private fun DataInputStream.text(): String {
        val length = readInt(); requireSafe(length in 0..32768 && length <= available())
        val bytes = ByteArray(length); readFully(bytes)
        return Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes)).toString()
    }
    private fun DataInputStream.flag(): Boolean = when (readUnsignedByte()) {
        0 -> false; 1 -> true; else -> throw RecoveryFailure("invalid_snapshot")
    }
    private fun requireSafe(condition: Boolean) { if (!condition) throw RecoveryFailure("invalid_snapshot") }
    private fun timestamp(value: String): Boolean = try {
        if (!value.matches(Regex("[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z"))) false
        else SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT).run {
            isLenient = false; timeZone = TimeZone.getTimeZone("UTC")
            val parsed = parse(value)
            parsed != null && format(parsed) == value
        }
    } catch (_: Exception) { false }
    const val MAX_REVISION = 9007199254740991L
}
