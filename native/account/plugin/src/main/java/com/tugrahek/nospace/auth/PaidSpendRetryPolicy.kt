package com.tugrahek.nospace.auth

import android.os.SystemClock

/** The native process owns deadlines. Owner switches and Activity recreation do not clear them. */
internal class PaidSpendRetryPolicy(private val clock: () -> Long = { SystemClock.elapsedRealtime() }) {
    private data class Deadline(val count: Int, val due: Long)
    private val deadlines = mutableMapOf<String, Deadline>()

    fun remaining(r: PaidSpendSnapshot): Long {
        val count = r.posts + r.lookups
        if (count == 0) return 0
        val key = r.owner + ":" + r.request.requestId
        val now = clock()
        val before = deadlines[key]
        // Recreated process or newly committed/lost-ack dispatch: wait the entire applicable interval.
        val deadline = if (before?.count == count) before else {
            val base = DELAYS[minOf(count - 1, DELAYS.lastIndex)]
            val jitter = 1 + (r.request.requestId.take(8).toLong(16) % (base / 5))
            Deadline(count, Math.addExact(now, base + jitter)).also { deadlines[key] = it }
        }
        return maxOf(0, deadline.due - now)
    }

    companion object { val DELAYS = longArrayOf(30_000, 120_000, 600_000, 1_800_000) }
}
