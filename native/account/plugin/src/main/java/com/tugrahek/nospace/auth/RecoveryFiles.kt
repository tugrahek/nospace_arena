package com.tugrahek.nospace.auth

import android.content.Context
import android.util.AtomicFile
import java.io.File

internal interface RecoveryFiles {
    fun names(): Set<String>
    fun read(name: String): ByteArray?
    fun write(name: String, bytes: ByteArray)
}

/** Caller holds the process-wide store lock. Only encrypted envelopes reach this port. */
internal class AndroidRecoveryFiles(context: Context) : RecoveryFiles {
    private val root by lazy { File(context.noBackupFilesDir, "purchase-recovery-v1") }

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
        if (!name.matches(Regex("[a-f0-9]{64}_[a-f0-9]{32}\\.[ab]"))) throw RecoveryFailure("invalid_record")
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
    fun create(context: Context, gate: RecoverySessionGate): PurchaseRecoveryStore = PurchaseRecoveryStore(
        context.packageName, "disabled", gate, AndroidRecoveryFiles(context.applicationContext),
        RecoveryCrypto(AndroidRecoveryKey("nospace.purchase-recovery.v1")))
}
