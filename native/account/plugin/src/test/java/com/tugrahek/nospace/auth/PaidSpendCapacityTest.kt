package com.tugrahek.nospace.auth

import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.Executors
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.atomic.AtomicReference

class PaidSpendCapacityTest {
    @Test fun reservationIncludesFutureMetadataAndSecondSlotWithoutBlockingExistingUpdates() {
        val f = PaidFixture()
        var actual = 0L
        val port = object : RecoveryFiles by f.files {
            override fun overheadBytes() = actual
            override fun reservationOverheadBytes() = RecoveryStorageBudget.RESERVED_RECORD_OVERHEAD
        }
        val budget = RecoveryStorageBudget(listOf(port to 64))
        val j = PaidSpendJournal("com.example.game", "disabled", f.gate, port, f.crypto, budget)
        // 85 * (128 KiB slots + 64 KiB overhead) fits; the 86th reservation cannot fit.
        for (i in 1..85) {
            f.principal.set(RecoveryPrincipal("owner-$i", i.toLong(), i.toLong()))
            j.prepare(f.lease, "character", "drag", 1)
        }
        f.principal.set(RecoveryPrincipal("owner-new", 100, 100))
        f.fails("capacity_exceeded") { j.prepare(f.lease, "character", "drag", 1) }
        actual = 85 * RecoveryStorageBudget.RESERVED_RECORD_OVERHEAD
        f.principal.set(RecoveryPrincipal("owner-1", 101, 101))
        val r = j.list(f.lease).single()
        val g = j.permit(f.lease, r.request.requestId, r.revision, r.request, "paid_unlock", 1, 1, 1, 1)
        assertEquals(1, g.record.posts)
        assertEquals(86, f.files.names().size) // 85 original slots plus the reserved second slot.
    }

    @Test fun sharedFullCapacityPreservesPlayAndPaidReservedUpdates() {
        val play = RecoveryFixture(); val paid = PaidFixture()
        val budget = RecoveryStorageBudget(listOf(play.files to 32, paid.files to 64))
        val purchase = PurchaseRecoveryStore("com.example.game", "disabled", play.gate, play.files, play.crypto, budget)
        val journal = PaidSpendJournal("com.example.game", "disabled", paid.gate, paid.files, paid.crypto, budget, PaidSpendRetryPolicy { paid.now })
        val spend = journal.prepare(paid.lease, "character", "drag", 1)
        val records = (1..127).map { purchase.reserve(play.lease, play.checkout(it)) }
        play.expect("capacity_exceeded") { purchase.reserve(play.lease, play.checkout(128)) }
        paid.principal.set(RecoveryPrincipal("owner-b", 2, 2))
        paid.fails("capacity_exceeded") { journal.prepare(paid.lease, "character", "drag", 1) }
        val before = purchase.read(play.lease, records[0].id)
        val captured = purchase.capture(play.lease, before.id, before.revision, RecoveryFixture.TOKEN, "PURCHASED")
        assertEquals(RecoveryFixture.TOKEN, captured.token)
        val allowed = purchase.permit(play.lease, captured.id, captured.revision, "verify", 0)
        assertEquals(1, allowed.submissions)
        paid.principal.set(RecoveryPrincipal("owner-a", 3, 3))
        assertEquals(1, journal.permit(paid.lease, spend.request.requestId, spend.revision, spend.request, "paid_unlock", 1, 1, 1, 1).record.posts)
        assertEquals(127, purchase.list(play.lease).size)
    }

    @Test fun globalQuarantineOtherOwnerAndActualOverheadAreChargedWithoutEviction() {
        val files = TestRecoveryFiles()
        val overhead = object : RecoveryFiles by files {
            override fun overheadBytes() = RecoveryStorageBudget.MAX_BYTES - RecoveryStorageBudget.RESERVATION_BYTES
            override fun reservationOverheadBytes() = 1L
        }
        val f = PaidFixture()
        val budget = RecoveryStorageBudget(listOf(overhead to 32, f.files to 64))
        val journal = PaidSpendJournal("com.example.game", "disabled", f.gate, f.files, f.crypto, budget)
        f.fails("capacity_exceeded") { journal.prepare(f.lease, "character", "drag", 1) }
        assertTrue(f.files.disk.isEmpty())
        val play = RecoveryFixture(); play.store.quarantine(RecoveryFixture.TOKEN)
        val shared = RecoveryStorageBudget(listOf(play.files to 32, f.files to 64))
        val p = PurchaseRecoveryStore("com.example.game", "disabled", play.gate, play.files, play.crypto, shared)
        (1..127).forEach { p.reserve(play.lease, play.checkout(it)) }
        val j = PaidSpendJournal("com.example.game", "disabled", f.gate, f.files, f.crypto, shared)
        f.fails("capacity_exceeded") { j.prepare(f.lease, "character", "drag", 1) }
        assertEquals(128, play.files.names().size)
    }

    @Test fun concurrentCrossNamespaceReservationsCannotTakeTheSameLastCapacity() {
        val play = RecoveryFixture(); val paid = PaidFixture()
        val budget = RecoveryStorageBudget(listOf(play.files to 32, paid.files to 64))
        val purchase = PurchaseRecoveryStore("com.example.game", "disabled", play.gate, play.files, play.crypto, budget)
        val journal = PaidSpendJournal("com.example.game", "disabled", paid.gate, paid.files, paid.crypto, budget)
        (1..127).forEach { purchase.reserve(play.lease, play.checkout(it)) }
        val barrier = CyclicBarrier(2); val pool = Executors.newFixedThreadPool(2)
        try {
            val jobs = listOf(pool.submit<Boolean> {
                barrier.await(); try { purchase.reserve(play.lease, play.checkout(128)); true } catch (_: RecoveryFailure) { false }
            }, pool.submit<Boolean> {
                barrier.await(); try { journal.prepare(paid.lease, "character", "drag", 1); true } catch (_: RecoveryFailure) { false }
            })
            assertEquals(1, jobs.count { it.get() })
            assertEquals(128, play.files.names().size + paid.files.names().size)
        } finally { pool.shutdownNow() }
    }

    @Test fun malformedPaidFootprintBlocksPlayMutationWithoutDestroyingEvidence() {
        val play = RecoveryFixture(); val paid = PaidFixture(); val r = play.reserve()
        paid.files.disk["invalid"] = byteArrayOf(1)
        val purchase = PurchaseRecoveryStore("com.example.game", "disabled", play.gate, play.files, play.crypto,
            RecoveryStorageBudget(listOf(play.files to 32, paid.files to 64)))
        play.expect("storage_unavailable") { purchase.capture(play.lease, r.id, 1, RecoveryFixture.TOKEN) }
        assertEquals(1, play.files.disk.size); assertEquals(1, paid.files.disk.size)
    }
}
