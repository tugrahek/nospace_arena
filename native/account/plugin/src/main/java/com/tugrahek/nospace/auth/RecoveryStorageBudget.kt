package com.tugrahek.nospace.auth

/** Both journals hold this monitor across scan, reservation and authenticated commit. */
internal class RecoveryStorageBudget(private val namespaces: List<Pair<RecoveryFiles, Int>>) {
    fun check(reserving: Boolean) {
        var count = 0L
        var bytes = 0L
        for ((files, length) in namespaces) {
            val names = files.names()
            val pattern = Regex("[a-f0-9]{64}_[a-f0-9]{$length}\\.[ab]")
            if (names.any { !pattern.matches(it) }) throw RecoveryFailure("storage_unavailable")
            val records = names.map { it.substringBeforeLast('.') }.toSet().size
            for (name in names) {
                if ((files.read(name) ?: throw RecoveryFailure("storage_unavailable")).size > SLOT_BYTES) {
                    throw RecoveryFailure("capacity_exceeded")
                }
            }
            count += records
            val actualOverhead = files.overheadBytes()
            val reservedOverhead = records * files.reservationOverheadBytes()
            if (actualOverhead < 0 || reservedOverhead < 0) throw RecoveryFailure("storage_unavailable")
            bytes = Math.addExact(bytes, Math.addExact(records * RESERVATION_BYTES, maxOf(reservedOverhead, actualOverhead)))
        }
        // Existing legacy reservations are honored even when the stricter metadata accounting is full.
        // No new record may overbook either namespace or consume an existing record's second slot.
        val overhead = namespaces.maxOfOrNull { it.first.reservationOverheadBytes() } ?: 0L
        if (count > MAX_RECORDS || count * RESERVATION_BYTES > MAX_BYTES || overhead < 0) {
            throw RecoveryFailure("capacity_exceeded")
        }
        if (reserving && (count >= MAX_RECORDS || bytes + RESERVATION_BYTES + overhead > MAX_BYTES)) {
            throw RecoveryFailure("capacity_exceeded")
        }
    }

    companion object {
        val LOCK = Any()
        const val MAX_RECORDS = 256
        const val MAX_BYTES = 16L * 1024 * 1024
        const val SLOT_BYTES = 64 * 1024
        const val RESERVATION_BYTES = 2L * SLOT_BYTES
        // Conservative metadata/headroom; actual allocated blocks are also scanned on Android.
        const val NEW_RECORD_OVERHEAD = 16L * 1024
        const val RESERVED_RECORD_OVERHEAD = 4 * NEW_RECORD_OVERHEAD
    }
}
