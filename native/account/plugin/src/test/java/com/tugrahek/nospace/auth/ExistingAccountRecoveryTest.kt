package com.tugrahek.nospace.auth

import org.junit.Assert.*
import org.junit.Test

/** Two durable SDK slots are modeled without credentials; no metadata operation may authorize money. */
class ExistingAccountRecoveryTest {
    private data class Disk(var active: String? = "guest-a", val guest: String = "guest-a", var candidate: String? = null)
    private class Port(val disk: Disk = Disk()) : SessionPort {
        override var configured = true
        var healthy = true
        var starts = 0
        var commits = 0
        var tokens = 0
        var callback: ((String?, String?) -> Unit)? = null
        var live: (() -> Boolean)? = null
        override fun currentUid() = disk.active
        override fun restoredIdentity() = disk.active
        override fun identityLinked() = disk.active != null && disk.active != disk.guest
        override fun persistIdentity(owner: String) = healthy
        override fun allowRestoration(allowed: Boolean) = healthy
        override fun prepareRecovery(stillCurrent: () -> Boolean, completed: (String?, String?) -> Unit) {
            starts++; live = stillCurrent; callback = completed
        }
        override fun confirmRecovery(candidate: String): Boolean {
            commits++
            if (!healthy || disk.candidate != candidate) return false
            disk.active = candidate; disk.candidate = null; return true
        }
        override fun cancelRecovery() { disk.candidate = null }
        override fun signIn(stillCurrent: () -> Boolean, completed: (String?) -> Unit) { fail("Legacy sign-in forbidden") }
        override fun cancelCredentialRequest() { }
        override fun signOut() { disk.active = null }
        override fun clearCredentials(completed: (Boolean) -> Unit) = completed(true)
        override fun idToken(forceRefresh: Boolean, completed: (String?, String?) -> Unit) { tokens++ }
        fun prepared(owner: String = "owner-a") { disk.candidate = owner; callback!!(owner, null) }
    }
    private val port = Port()
    private val events = mutableListOf<AccountEvent>()
    private val controller = SessionController(port)
    private val attachment = controller.attach { events.add(it) }
    private fun start() { controller.restore(1, 1); controller.prepareRecovery(2, 2) }
    private fun assertGuest() { assertEquals("guest-a", port.currentUid()); assertEquals("guest-a", port.disk.guest) }
    private fun assertNoFinance() {
        assertNull(controller.recoveryPrincipal())
        assertThrows(RecoveryFailure::class.java) { RecoverySessionGate(controller::recoveryPrincipal).acquire() }
    }

    @Test fun startupDoesNotStartRecoveryAndGuestRemainsAvailableOffline() {
        controller.restore(1, 1)
        assertEquals("guest_ready", events.last().kind); assertEquals(0, port.starts); assertGuest(); assertNoFinance()
    }
    @Test fun selectionOnlyPreparesAndNeverChangesIdentityBeforeConfirmation() {
        start(); assertTrue(port.live!!()); port.prepared()
        assertEquals("recovery_prepared", events.last().kind); assertEquals("owner-a", events.last().uid)
        assertEquals(0, port.commits); assertGuest(); assertNoFinance()
    }
    @Test fun chooserCancelConflictOfflineAndUnknownAccountPreserveGuest() {
        controller.restore(1, 1)
        for ((i, code) in listOf("cancelled", "account_conflict", "recovery_failed", "recovery_not_found").withIndex()) {
            controller.prepareRecovery(2L + i, 2L + i); port.callback!!(null, code)
            assertEquals(code, events.last().kind); assertGuest(); assertNoFinance()
        }
        assertEquals(0, port.commits)
    }
    @Test fun explicitCancelDropsPreparedCandidateWithoutSwitch() {
        start(); port.prepared(); controller.cancelRecovery(3, 3)
        assertEquals("cancelled", events.last().kind); assertNull(port.disk.candidate)
        controller.confirmRecovery(4, 4); assertEquals("recovery_failed", events.last().kind)
        assertEquals(0, port.commits); assertGuest()
    }
    @Test fun onlyFreshConfirmationSelectsExistingUidAndKeepsGuestSlot() {
        start(); port.prepared(); controller.confirmRecovery(3, 3)
        assertEquals("recovered_ready", events.last().kind); assertEquals("owner-a", events.last().uid)
        assertEquals("owner-a", port.currentUid()); assertEquals("guest-a", port.disk.guest)
        assertEquals(1, port.commits); assertNoFinance()
        controller.token(4, 3, true); assertEquals(0, port.tokens)
    }
    @Test fun failedSelectionPersistencePreservesGuestAndNeverPublishesSuccess() {
        start(); port.prepared(); port.healthy = false; controller.confirmRecovery(3, 3)
        assertEquals("storage_unavailable", events.last().kind); assertGuest(); assertNoFinance()
        assertTrue(events.none { it.kind == "recovered_ready" })
    }
    @Test fun processRestartBeforeConfirmationRestoresGuestAndDoesNotResumeChoice() {
        start(); port.prepared()
        val next = SessionController(Port(port.disk)); next.attach { events.add(it) }; next.restore(1, 1)
        assertEquals("guest_ready", events.last().kind); assertEquals("guest-a", events.last().uid)
        next.confirmRecovery(2, 2); assertEquals("recovery_failed", events.last().kind); assertGuest()
    }
    @Test fun processRestartAfterConfirmationRestoresExactRecoveredIdentityWithoutAuthority() {
        start(); port.prepared(); controller.confirmRecovery(3, 3)
        val nextPort = Port(port.disk); val next = SessionController(nextPort)
        next.attach { events.add(it) }; next.restore(1, 1)
        assertEquals("linked_ready", events.last().kind); assertEquals("owner-a", events.last().uid)
        assertEquals(0, nextPort.starts); assertNull(next.recoveryPrincipal())
    }
    @Test fun cancellationDrainsOldMutationAndStaleSuccessCannotReplaceGuest() {
        start(); val old = port.callback!!; controller.cancelRecovery(3, 3)
        assertFalse(port.live!!()); controller.prepareRecovery(4, 4)
        assertEquals("busy", events.last().kind); assertEquals(1, port.starts)
        old("owner-a", null); assertGuest(); assertNull(port.disk.candidate)
        controller.prepareRecovery(5, 5); assertEquals(2, port.starts)
    }
    @Test fun activityRecreationInvalidatesOldChoiceAndLateCallbacks() {
        start(); controller.detach(attachment); controller.attach { events.add(it) }; controller.restore(1, 1)
        val before = events.size; port.prepared()
        assertEquals(before, events.size); assertGuest(); assertNull(port.disk.candidate)
        controller.confirmRecovery(2, 2); assertEquals("recovery_failed", events.last().kind)
    }
    @Test fun detachDropsAlreadyPreparedChoiceAndCannotConfirmItLater() {
        start(); port.prepared(); controller.detach(attachment)
        controller.attach { events.add(it) }; controller.restore(1, 1); controller.confirmRecovery(2, 2)
        assertEquals(0, port.commits); assertGuest()
    }
    @Test fun logoutFencesRecoverySuccessAndDoesNotReviveGuestOrFinancialTrust() {
        start(); controller.logout(3, 3); val before = events.size; port.prepared()
        assertEquals(before, events.size); assertNull(port.currentUid()); assertNull(port.disk.candidate); assertNoFinance()
    }
    @Test fun wrongGuestOwnerAtConfirmationRejectsCandidateWithoutOverwritingNewOwner() {
        start(); port.prepared(); port.disk.active = "foreign-identity"; controller.confirmRecovery(3, 3)
        assertEquals("recovery_failed", events.last().kind); assertEquals(0, port.commits)
        assertEquals("foreign-identity", port.currentUid()); assertNoFinance()
    }
    @Test fun oldGenerationCannotPrepareOrConfirmAndSameUidIsNotRecovery() {
        start(); controller.prepareRecovery(3, 1); assertEquals(1, port.starts)
        port.prepared("guest-a"); assertEquals("recovery_failed", events.last().kind)
        controller.confirmRecovery(4, 1); assertEquals(0, port.commits); assertGuest()
    }
    @Test fun pendingPurchaseBytesAndOriginalOwnerSurviveIdentityRecovery() {
        val f = RecoveryFixture()
        f.principal.set(RecoveryPrincipal("guest-a", 1, 1))
        val reserved = f.reserve(); f.store.capture(f.lease, reserved.id, 1, RecoveryFixture.TOKEN)
        val before = f.files.disk.mapValues { it.value.clone() }
        start(); port.prepared(); controller.confirmRecovery(3, 3); assertNoFinance()
        assertEquals(before.keys, f.files.disk.keys)
        before.forEach { (name, bytes) -> assertArrayEquals(bytes, f.files.disk[name]) }
        assertEquals("guest-a", f.store.read(f.lease, reserved.id).owner)
    }
    @Test fun alreadyLinkedIdentityDoesNotAllowRecoveryToOverwriteAnActiveSdkSlot() {
        port.disk.active = "linked-owner"; controller.restore(1, 1); controller.prepareRecovery(2, 2)
        assertEquals("identity_unavailable", events.last().kind); assertEquals(0, port.starts)
    }
}
