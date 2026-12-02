package com.tugrahek.nospace.auth

import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.Executor

class PaidSpendPluginControllerTest {
    private class Queue : Executor {
        val jobs = mutableListOf<Runnable>()
        override fun execute(command: Runnable) { jobs.add(command) }
        fun drain() { while (jobs.isNotEmpty()) jobs.removeAt(0).run() }
    }

    private fun capture(c: PaidSpendPluginController, generation: Long = 1, binding: Long = 1) =
        arrayOf("character", "drag", "1", c.capture(generation, "character", "drag", 1, binding).also { assertEquals(64, it.length) })

    @Test fun prepareProtocolHasNoOwnerAndLateDeliveryIsSessionFenced() {
        val f = PaidFixture(); val io = Queue(); val delivery = Queue()
        val c = PaidSpendPluginController(f.journal, f.gate, io)
        val events = mutableListOf<PaidSpendPluginController.Event>()
        c.attach({ events.add(it) }, delivery)
        c.submit(1, 1, "prepare", "", 0, capture(c))
        io.drain(); f.principal.set(null); delivery.drain()
        assertTrue(events.isEmpty())
        f.principal.set(RecoveryPrincipal("owner-a", 2, 2))
        assertEquals(1, f.journal.list(f.lease).size)
        c.submit(2, 2, "list", "", 0, emptyArray()); io.drain(); delivery.drain()
        assertEquals("ok", events.single().kind)
        assertFalse(events.single().data.toString().contains("owner-a"))
    }

    @Test fun detachBeforeIoOrDeliveryRejectsOldEngineAndPreservesOriginalRecords() {
        val f = PaidFixture(); val io = Queue(); val delivery = Queue(); val events = mutableListOf<PaidSpendPluginController.Event>()
        val c = PaidSpendPluginController(f.journal, f.gate, io)
        c.attach({ events.add(it) }, delivery)
        c.submit(1, 1, "prepare", "", 0, capture(c)); c.detach()
        io.drain(); delivery.drain(); assertTrue(f.journal.list(f.lease).isEmpty())
        c.attach({ events.add(it) }, delivery)
        c.submit(2, 1, "prepare", "", 0, capture(c, binding = 3)); io.drain()
        c.detach(); delivery.drain(); assertTrue(events.isEmpty()); assertEquals(1, f.journal.list(f.lease).size)
    }

    @Test fun malformedProtocolAndCallerSuppliedIdentityCannotCreateRecords() {
        val f = PaidFixture(); val io = Queue(); val delivery = Queue(); val events = mutableListOf<PaidSpendPluginController.Event>()
        val c = PaidSpendPluginController(f.journal, f.gate, io); c.attach({ events.add(it) }, delivery)
        c.submit(1, 1, "prepare", "", 0, arrayOf("owner-b", "character", "drag", "1"))
        c.submit(2, 1, "prepare", "", 0, arrayOf("character", "drag", "01"))
        io.drain(); delivery.drain()
        assertTrue(events.isEmpty()); assertTrue(f.files.phases.isEmpty())
        assertTrue(f.journal.list(f.lease).isEmpty())
    }

    @Test fun originalLeaseCannotBeReplacedAtMainThreadAuthorizationBySwitchLogoutOrReauthentication() {
        for (next in listOf(null, RecoveryPrincipal("owner-b", 2, 2), RecoveryPrincipal("owner-a", 2, 2),
            RecoveryPrincipal("owner-a", 1, 2), RecoveryPrincipal("owner-b", 1, 1))) {
            val f = PaidFixture(); val io = Queue(); val events = mutableListOf<PaidSpendPluginController.Event>()
            val c = PaidSpendPluginController(f.journal, f.gate, io); c.attach({ events.add(it) }, Executor { it.run() })
            val fields = capture(c); assertTrue(f.files.phases.isEmpty()); f.principal.set(next)
            c.submit(1, next?.generation ?: 1, "prepare", "", 0, fields); io.drain()
            assertTrue(f.files.disk.isEmpty()); assertTrue(events.isEmpty()); assertTrue(f.files.phases.isEmpty())
        }
    }

    @Test fun acceptedCaptureIsOneUseAndPayloadCannotBeReassignedOrReplayed() {
        val f = PaidFixture(); val io = Queue(); val events = mutableListOf<PaidSpendPluginController.Event>()
        val c = PaidSpendPluginController(f.journal, f.gate, io); c.attach({ events.add(it) }, Executor { it.run() })
        val fields = capture(c); val changed = fields.clone(); changed[1] = "halt"
        c.submit(1, 1, "prepare", "", 0, changed)
        c.submit(2, 1, "prepare", "", 0, fields); io.drain()
        assertTrue(f.files.disk.isEmpty()); assertTrue(events.isEmpty())
        val valid = capture(c); c.submit(3, 1, "prepare", "", 0, valid)
        c.submit(4, 1, "prepare", "", 0, valid); io.drain()
        assertEquals(1, events.size); assertEquals("ok", events.single().kind)
        val r = f.journal.list(f.lease).single()
        assertEquals("owner-a", r.owner); assertEquals("drag", r.request.itemId)
        assertEquals("PREPARED", r.phase); assertEquals(0, r.posts); assertEquals(0, r.lookups)
    }

    @Test fun replacedCaptureAndEngineAttachmentCannotRecoverOldPreparationAuthority() {
        val f = PaidFixture(); val io = Queue(); val events = mutableListOf<PaidSpendPluginController.Event>()
        val c = PaidSpendPluginController(f.journal, f.gate, io); c.attach({ events.add(it) }, Executor { it.run() })
        val replaced = capture(c); val current = capture(c)
        c.submit(1, 1, "prepare", "", 0, replaced)
        c.detach(); c.attach({ events.add(it) }, Executor { it.run() })
        c.submit(2, 1, "prepare", "", 0, current); io.drain()
        assertTrue(events.isEmpty()); assertTrue(f.files.disk.isEmpty())
    }

    @Test fun accountChangeAfterAuthorizationBeforeIoPreventsPreparation() {
        val f = PaidFixture(); val io = Queue(); val events = mutableListOf<PaidSpendPluginController.Event>()
        val c = PaidSpendPluginController(f.journal, f.gate, io); c.attach({ events.add(it) }, Executor { it.run() })
        c.submit(1, 1, "prepare", "", 0, capture(c)); f.principal.set(RecoveryPrincipal("owner-b", 2, 2))
        io.drain(); assertTrue(events.isEmpty()); assertTrue(f.files.phases.isEmpty()); assertTrue(f.files.disk.isEmpty())
        assertTrue(f.journal.list(f.lease).isEmpty())
    }

    @Test fun switchDuringEncryptionIsRejectedAgainAtPersistenceBoundary() {
        val f = PaidFixture(); val io = Queue(); val events = mutableListOf<PaidSpendPluginController.Event>()
        val keys = object : RecoveryKeyPort {
            override fun key(existingData: Boolean): javax.crypto.SecretKey {
                f.principal.set(RecoveryPrincipal("owner-b", 2, 2)); return f.keys.key(existingData)
            }
        }
        val journal = PaidSpendJournal("com.example.game", "disabled", f.gate, f.files, RecoveryCrypto(keys), f.budget)
        val c = PaidSpendPluginController(journal, f.gate, io); c.attach({ events.add(it) }, Executor { it.run() })
        c.submit(1, 1, "prepare", "", 0, capture(c)); io.drain()
        assertTrue(events.isEmpty()); assertTrue(f.files.phases.isEmpty()); assertTrue(f.files.disk.isEmpty())
    }

    @Test fun switchInsideAlreadyAuthorizedWriteRetainsOnlyOriginalOwnerWithoutDeliveryOrBudget() {
        val f = PaidFixture(); val io = Queue(); val events = mutableListOf<PaidSpendPluginController.Event>()
        val c = PaidSpendPluginController(f.journal, f.gate, io); c.attach({ events.add(it) }, Executor { it.run() })
        f.files.duringWrite = { f.principal.set(RecoveryPrincipal("owner-b", 2, 2)) }
        c.submit(1, 1, "prepare", "", 0, capture(c)); io.drain()
        assertTrue(events.isEmpty()); assertTrue(f.journal.list(f.lease).isEmpty())
        f.files.duringWrite = null; f.principal.set(RecoveryPrincipal("owner-a", 3, 3))
        val r = f.create().list(f.lease).single()
        assertEquals("owner-a", r.owner); assertEquals("PREPARED", r.phase)
        assertEquals(0, r.posts); assertEquals(0, r.lookups)
        f.principal.set(RecoveryPrincipal("owner-b", 4, 4))
        f.fails("not_found") { f.journal.read(f.lease, r.request.requestId) }
    }

    @Test fun captureWithoutAcceptedNativeSessionOrWithWrongGenerationOrPayloadIsUnavailable() {
        val f = PaidFixture(); val c = PaidSpendPluginController(f.journal, f.gate, Queue())
        c.attach({}, Executor { it.run() })
        assertEquals("", c.capture(2, "character", "drag", 1, 1))
        assertEquals("", c.capture(1, "owner-b", "drag", 1, 1))
        f.principal.set(null); assertEquals("", c.capture(1, "character", "drag", 1, 1))
        assertTrue(f.files.disk.isEmpty()); assertTrue(f.files.phases.isEmpty())
    }

    @Test fun oldPluginCannotCaptureNewAttachmentEvenWhenGenerationWasReused() {
        val f = PaidFixture(); val io = Queue(); val c = PaidSpendPluginController(f.journal, f.gate, io)
        val oldBinding = c.attach({}, Executor { it.run() })
        f.principal.set(RecoveryPrincipal("owner-b", 1, 2))
        val newBinding = c.attach({}, Executor { it.run() })
        assertEquals("", c.capture(1, "character", "drag", 1, oldBinding))
        assertTrue(f.files.phases.isEmpty()); assertTrue(f.files.disk.isEmpty())
        assertEquals(64, c.capture(1, "character", "drag", 1, newBinding).length)
    }
}
