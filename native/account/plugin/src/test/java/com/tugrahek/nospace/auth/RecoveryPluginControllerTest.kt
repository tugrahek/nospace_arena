package com.tugrahek.nospace.auth

import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.Executor

class RecoveryPluginControllerTest {
    private class Queue : Executor {
        val jobs = mutableListOf<Runnable>()
        override fun execute(command: Runnable) { jobs.add(command) }
        fun drain() { while (jobs.isNotEmpty()) jobs.removeAt(0).run() }
    }
    private val f = RecoveryFixture()
    private val io = Queue()
    private val delivery = Queue()
    private val events = mutableListOf<RecoveryPluginController.Event>()
    private val controller = RecoveryPluginController(f.store, f.gate, io, delivery).apply { attach({ events.add(it) }) }
    private var sequence = 0L
    private fun command(op: String, id: String = "", revision: Long = 0, fields: Array<String> = emptyArray()) {
        controller.submit(++sequence, 1, op, id, revision, fields); io.drain(); delivery.drain()
    }
    private fun reserve(): Map<String, Any> {
        val c = f.checkout()
        command("reserve", fields = arrayOf(c.intentId, c.sku, c.accountBinding, c.profileId, c.purchaseOption, c.offerId, c.expiresAt))
        assertEquals("ok", events.last().kind)
        return events.last().data
    }
    @Suppress("UNCHECKED_CAST") private fun record(value: Map<String, Any>) = value["record"] as Map<String, Any>
    private fun fields(token: String = RecoveryFixture.TOKEN) = arrayOf(token, "PURCHASED", "coins_500", "b".repeat(64), "1".padStart(64, '0'))

    @Test fun asyncReserveHasNoOwnerArgumentAndMetadataListNeverContainsTokens() {
        val reserved = reserve(); val id = record(reserved)["id"] as String
        command("capture", id, 1, fields())
        command("list")
        assertEquals("ok", events.last().kind)
        assertFalse(events.last().data.toString().contains(RecoveryFixture.TOKEN))
        command("claim", id)
        assertEquals(RecoveryFixture.TOKEN, events.last().data["token"])
        assertFalse(events.last().toString().contains(RecoveryFixture.TOKEN))
        command("reserve", fields = Array(8) { "forged-owner" })
        assertEquals("invalid_record", events.last().kind)
    }
    @Test fun logoutBeforeIoOrBeforeCallbackCannotDeliverAccountData() {
        val c = f.checkout()
        controller.submit(1, 1, "reserve", "", 0, arrayOf(c.intentId, c.sku, c.accountBinding, c.profileId, c.purchaseOption, c.offerId, c.expiresAt))
        f.principal.set(null); io.drain(); delivery.drain()
        assertTrue(events.isEmpty()); assertTrue(f.files.disk.isEmpty())
        f.principal.set(RecoveryPrincipal("owner-a", 1, 2)); val reserved = reserve()
        val id = record(reserved)["id"] as String
        events.clear()
        controller.submit(99, 1, "read", id, 0, emptyArray())
        io.drain(); f.principal.set(null); delivery.drain()
        assertTrue(events.isEmpty())
    }
    @Test fun narrowHandlePersistsLateOriginalTokenAfterLogoutWithoutDelivery() {
        val reserved = reserve(); val handle = reserved["handle"] as String
        val id = record(reserved)["id"] as String
        events.clear(); f.principal.set(null)
        command("late", handle, fields = fields())
        assertTrue(events.isEmpty())
        f.principal.set(RecoveryPrincipal("owner-a", 1, 3))
        assertEquals(RecoveryFixture.TOKEN, f.store.read(f.lease, id).token)
        command("late", "fabricated", fields = fields())
        assertEquals("invalid_handle", events.last().kind)
        command("permit", handle, 1, arrayOf("verify", "0"))
        assertNotEquals("ok", events.last().kind)
    }
    @Test fun conflictingLateAttributionIsQuarantinedWithoutRebindingCheckout() {
        val reserved = reserve(); val id = record(reserved)["id"] as String
        val wrong = fields(); wrong[3] = "c".repeat(64)
        command("late", reserved["handle"] as String, fields = wrong)
        assertEquals("context_conflict", events.last().kind)
        assertEquals("", f.store.read(f.lease, id).token)
        assertEquals(2, f.files.disk.size)
        assertEquals(1, f.store.list(f.lease).size)
    }
    @Test fun detachedEngineAndGenerationMismatchCannotDeliverLateResults() {
        reserve(); events.clear()
        controller.submit(20, 1, "list", "", 0, emptyArray())
        io.drain(); controller.detach(); controller.attach({ events.add(it) }, delivery); delivery.drain()
        assertTrue(events.isEmpty())
        f.principal.set(RecoveryPrincipal("owner-a", 2, 2))
        command("list")
        assertTrue(events.isEmpty())
    }
    @Test fun failedReservationNeverIssuesHandle() {
        f.files.failure = TestRecoveryFiles.Failure.SYNC
        val c = f.checkout()
        command("reserve", fields = arrayOf(c.intentId, c.sku, c.accountBinding, c.profileId, c.purchaseOption, c.offerId, c.expiresAt))
        assertNotEquals("ok", events.last().kind); assertTrue(events.last().data.isEmpty())
        assertTrue(f.files.disk.isEmpty())
    }

    @Test fun conflictingTokenAfterLogoutIsPreservedWithoutReplacingOriginal() {
        val reserved = reserve(); val id = record(reserved)["id"] as String
        command("capture", id, 1, fields())
        events.clear(); f.principal.set(null)
        command("late", reserved["handle"] as String, fields = fields("other-synthetic-token"))
        assertTrue(events.isEmpty())
        f.principal.set(RecoveryPrincipal("owner-a", 1, 5))
        assertEquals(RecoveryFixture.TOKEN, f.store.read(f.lease, id).token)
        assertEquals(3, f.files.disk.size) // Two original revisions plus ownerless encrypted quarantine.
        assertEquals(1, f.store.list(f.lease).size)
    }
}
