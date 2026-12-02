package com.tugrahek.nospace.auth

import android.content.Context
import android.util.AtomicFile
import java.io.File
import android.system.Os

internal interface RecoveryFiles {
    fun names(): Set<String>
    fun read(name: String): ByteArray?
    fun write(name: String, bytes: ByteArray)
    fun overheadBytes(): Long = 0
    fun reservationOverheadBytes(): Long = 0
}

/** Caller holds the process-wide store lock. Only encrypted envelopes reach this port. */
internal class AndroidRecoveryFiles(context: Context, private val paid: Boolean = false) : RecoveryFiles {
    private val root by lazy { File(context.noBackupFilesDir, if (paid) "paid-spend-v1" else "purchase-recovery-v1") }

    override fun overheadBytes(): Long {
        if (!root.exists()) return 0
        val entries = root.listFiles() ?: throw RecoveryFailure("storage_unavailable")
        // Account for allocated block padding, transient AtomicFile entries and directory blocks.
        val allocated = entries.sumOf { Os.stat(it.absolutePath).st_blocks * 512L }
        val logical = names().sumOf { name -> File(root, name).takeIf { it.exists() }?.length() ?: 0L }
        return Os.stat(root.absolutePath).st_blocks * 512L + maxOf(0L, allocated - logical) +
            (entries.size + 1L) * RecoveryStorageBudget.NEW_RECORD_OVERHEAD
    }
    override fun reservationOverheadBytes(): Long = RecoveryStorageBudget.RESERVED_RECORD_OVERHEAD

    override fun names(): Set<String> {
        if (!root.exists()) return emptySet()
        if (!root.isDirectory) throw RecoveryFailure("storage_unavailable")
        return (root.listFiles() ?: throw RecoveryFailure("storage_unavailable")).map {
            if (!it.isFile) throw RecoveryFailure("storage_unavailable")
            it.name.removeSuffix(".new").removeSuffix(".bak")
        }.toSet()
    }

    override fun read(name: String): ByteArray? {
        val file = target(name)
        if (!names().contains(name)) return null
        return AtomicFile(file).openRead().use { stream ->
            val bytes = stream.readBytesBounded()
            if (bytes.isEmpty()) throw RecoveryFailure("invalid_envelope")
            bytes
        }
    }

    override fun write(name: String, bytes: ByteArray) {
        if (bytes.size > PurchaseRecoveryStore.SLOT_BYTES) throw RecoveryFailure("capacity_exceeded")
        if (!root.isDirectory && !root.mkdirs()) throw RecoveryFailure("storage_unavailable")
        if (root.usableSpace < bytes.size + RecoveryStorageBudget.NEW_RECORD_OVERHEAD) {
            throw RecoveryFailure("capacity_exceeded")
        }
        val atomic = AtomicFile(target(name))
        // The other revision slot remains untouched. The store has authenticated both before replacement.
        atomic.delete()
        if (names().contains(name)) throw RecoveryFailure("persistence_unconfirmed")
        val stream = atomic.startWrite()
        try {
            stream.write(bytes)
            stream.flush()
            stream.fd.sync() // Unlike finishWrite, propagate sync failure to the caller.
        } catch (_: Exception) {
            atomic.failWrite(stream)
            throw RecoveryFailure("persistence_unconfirmed")
        }
        atomic.finishWrite(stream)
        // AtomicFile can swallow rename/sync failures. Both byte and AEAD/revision readback are mandatory.
        if (read(name)?.contentEquals(bytes) != true) throw RecoveryFailure("persistence_unconfirmed")
    }

    private fun target(name: String): File {
        val length = if (paid) 64 else 32
        if (!name.matches(Regex("[a-f0-9]{64}_[a-f0-9]{$length}\\.[ab]"))) throw RecoveryFailure("invalid_record")
        return File(root, name)
    }

    private fun java.io.InputStream.readBytesBounded(): ByteArray {
        val output = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(4096)
        while (true) {
            val count = read(buffer)
            if (count < 0) break
            if (output.size() + count > PurchaseRecoveryStore.SLOT_BYTES) throw RecoveryFailure("invalid_envelope")
            output.write(buffer, 0, count)
        }
        return output.toByteArray()
    }
}

/** Constructed natively only. No caller-controlled package, UID, root, key or crypto mode. */
internal object AndroidRecoveryStore {
    class Stores(val purchase: PurchaseRecoveryStore, val paid: PaidSpendJournal)
    fun create(context: Context, gate: RecoverySessionGate): Stores {
        val play = AndroidRecoveryFiles(context.applicationContext)
        val paid = AndroidRecoveryFiles(context.applicationContext, true)
        val budget = RecoveryStorageBudget(listOf(play to 32, paid to 64))
        return Stores(PurchaseRecoveryStore(context.packageName, "disabled", gate, play,
            RecoveryCrypto(AndroidRecoveryKey("nospace.purchase-recovery.v1")), budget),
            PaidSpendJournal(context.packageName, "disabled", gate, paid,
                RecoveryCrypto(AndroidRecoveryKey("nospace.paid-spend.v1")), budget))
    }
}
