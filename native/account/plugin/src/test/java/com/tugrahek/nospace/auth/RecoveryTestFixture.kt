package com.tugrahek.nospace.auth

import java.util.concurrent.atomic.AtomicReference
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec
import org.junit.Assert.*

internal class TestRecoveryKeys : RecoveryKeyPort {
    var missing = false
    var created = false
    var key: SecretKey = SecretKeySpec(ByteArray(32) { (it + 11).toByte() }, "AES")
    override fun key(existingData: Boolean): SecretKey {
        if (missing) throw RecoveryFailure("key_unavailable")
        created = true
        return key
    }
}

/** RAM staging and committed disk are deliberately distinct, across recreated ports/controllers. */
internal class TestRecoveryFiles(val disk: MutableMap<String, ByteArray> = linkedMapOf()) : RecoveryFiles {
    enum class Failure { NONE, DISK_FULL, SYNC, RENAME, READBACK, TAMPER }
    var failure = Failure.NONE
    var staged: ByteArray? = null
    var committedReadFailure: String? = null
    var duringWrite: (() -> Unit)? = null
    val phases = mutableListOf<String>()
    override fun names(): Set<String> = disk.keys.toSet()
    override fun read(name: String): ByteArray? {
        if (committedReadFailure == name) {
            committedReadFailure = null
            throw java.io.IOException("synthetic-sensitive-path")
        }
        return disk[name]?.clone()
    }
    override fun write(name: String, bytes: ByteArray) {
        phases.add("write")
        staged = bytes.clone()
        duringWrite?.invoke()
        if (failure == Failure.DISK_FULL) throw java.io.IOException("synthetic-sensitive-token")
        phases.add("sync")
        if (failure == Failure.SYNC) throw java.io.IOException("synthetic-sensitive-token")
        phases.add("rename")
        if (failure == Failure.RENAME) return
        disk[name] = bytes.clone()
        if (failure == Failure.READBACK) committedReadFailure = name
        if (failure == Failure.TAMPER) disk[name]!![bytes.lastIndex] = (bytes.last().toInt() xor 1).toByte()
        phases.add("committed")
    }
}

internal class RecoveryFixture(val files: TestRecoveryFiles = TestRecoveryFiles(), val keys: TestRecoveryKeys = TestRecoveryKeys()) {
    val principal = AtomicReference<RecoveryPrincipal?>(RecoveryPrincipal("owner-a", 1, 1))
    val gate = RecoverySessionGate { principal.get() }
    val crypto = RecoveryCrypto(keys)
    val store = PurchaseRecoveryStore("com.example.game", "disabled", gate, files, crypto)
    val lease get() = gate.acquire()
    fun checkout(number: Int = 1) = RecoveryCheckout(number.toString(16).padStart(64, '0'), "coins_500",
        "b".repeat(64), number.toString(16).padStart(64, '0'), "buy", "", "2026-11-28T19:00:00.000Z")
    fun reserve(number: Int = 1) = store.reserve(lease, checkout(number))
    fun expect(code: String? = null, action: () -> Unit): RecoveryFailure {
        val failure = assertThrows(RecoveryFailure::class.java) { action() }
        if (code != null) assertEquals(code, failure.code)
        assertNull(failure.cause)
        assertFalse(failure.toString().contains(TOKEN))
        assertFalse(failure.toString().contains("synthetic-sensitive"))
        return failure
    }
    companion object { const val TOKEN = "synthetic-private-purchase-token-canary" }
}
