package com.tugrahek.nospace.auth

import org.junit.Assert.*
import org.junit.Test

/** Guest persistence is metadata; the existing financial trust gate must stay closed. */
class GuestSessionControllerTest {
    private data class Disk(var owner: String? = null, var linked: Boolean = false)
    private class Port(val disk: Disk = Disk()) : SessionPort {
        override var configured = true
        var owner = disk.owner
        var linked = disk.linked
        var healthy = true
        var anonymousStarts = 0
        var googleStarts = 0
        var tokenStarts = 0
        var signOuts = 0
        var anonymousResult: ((String?) -> Unit)? = null
        var linkResult: ((String?) -> Unit)? = null
        var stillCurrent: (() -> Boolean)? = null
        override fun currentUid() = owner
        override fun identityLinked() = linked
        override fun restoredIdentity() = owner?.takeIf { healthy && disk.owner == it }
        override fun persistIdentity(owner: String): Boolean {
            if (!healthy) return false
            disk.owner = owner; disk.linked = linked; return true
        }
        override fun allowRestoration(allowed: Boolean): Boolean {
            if (healthy && !allowed) disk.owner = null
            return healthy
        }
        override fun anonymous(completed: (String?) -> Unit) { anonymousStarts++; anonymousResult = completed }
        override fun linkGoogle(stillCurrent: () -> Boolean, completed: (String?) -> Unit) {
            googleStarts++; this.stillCurrent = stillCurrent; linkResult = completed
        }
        override fun signIn(stillCurrent: () -> Boolean, completed: (String?) -> Unit) { fail("No account switching") }
        override fun cancelCredentialRequest() {}
        override fun signOut() { signOuts++; owner = null }
        override fun clearCredentials(completed: (Boolean) -> Unit) { completed(true) }
        override fun idToken(forceRefresh: Boolean, completed: (String?, String?) -> Unit) { tokenStarts++ }
        fun created() { owner = "guest-a"; anonymousResult!!(null) }
        fun linked() { linked = true; disk.linked = true; linkResult!!(null) }
    }
    private val port = Port()
    private val events = mutableListOf<AccountEvent>()
    private val controller = SessionController(port)
    private val attachment = controller.attach { events.add(it) }
    private fun guest() { controller.restore(1, 1); controller.ensureGuest(2, 1); port.created() }

    @Test fun offlineInitializationReturnsBeforeAnyNetworkCompletion() {
        controller.restore(1, 1)
        assertEquals("initialized", events.last().kind)
        assertEquals(0, port.anonymousStarts); assertEquals(0, port.googleStarts)
        controller.ensureGuest(2, 1)
        port.anonymousResult!!("identity_unavailable")
        assertEquals("identity_unavailable", events.last().kind)
        assertNull(controller.recoveryPrincipal())
    }
    @Test fun backgroundCreationPublishesOnlyMetadata() {
        guest()
        assertEquals("guest_ready", events.last().kind); assertEquals("guest-a", events.last().uid)
        controller.token(3, 1, true)
        assertEquals(0, port.tokenStarts); assertNull(controller.recoveryPrincipal())
        assertEquals("not_signed_in", events.last().kind)
    }
    @Test fun restartRestoresSameUidWithoutAnonymousOrCredentialNetworkCalls() {
        guest()
        val nextPort = Port(port.disk)
        val next = SessionController(nextPort)
        next.attach { events.add(it) }; next.restore(1, 1)
        assertEquals("guest-a", events.last().uid); assertEquals("guest_ready", events.last().kind)
        assertEquals(0, nextPort.anonymousStarts); assertEquals(0, nextPort.signOuts)
        assertNull(next.recoveryPrincipal())
    }
    @Test fun linkSuccessPreservesUidAndDoesNotAuthorizeFinancialRecovery() {
        guest(); controller.linkGoogle(3, 2)
        assertTrue(port.stillCurrent!!()); port.linked()
        assertEquals("linked_ready", events.last().kind); assertEquals("guest-a", events.last().uid)
        assertEquals(2L, events.last().generation); assertNull(controller.recoveryPrincipal())
        controller.token(4, 2, true); assertEquals(0, port.tokenStarts)
    }
    @Test fun linkedIdentityAlsoSurvivesColdRestartWithoutFinancialAuthority() {
        guest(); controller.linkGoogle(3, 2); port.linked()
        val next = SessionController(Port(port.disk))
        next.attach { events.add(it) }; next.restore(1, 1)
        assertEquals("linked_ready", events.last().kind); assertEquals("guest-a", events.last().uid)
        assertNull(next.recoveryPrincipal())
    }
    @Test fun collisionPreservesGuestDiskSessionAndAllowsSameUidRetry() {
        guest(); val signOuts = port.signOuts
        controller.linkGoogle(3, 2); port.linkResult!!("account_conflict")
        assertEquals("account_conflict", events.last().kind)
        assertEquals("guest-a", port.owner); assertEquals("guest-a", port.disk.owner)
        assertEquals(signOuts, port.signOuts); assertFalse(port.linked)
        controller.linkGoogle(4, 3); port.linked()
        assertEquals("guest-a", events.last().uid)
    }
    @Test fun cancellationAndNetworkFailurePreserveGuestAndRecoveryGate() {
        guest()
        for ((index, failure) in listOf("cancelled", "link_failed", "provider_unavailable").withIndex()) {
            controller.linkGoogle(3L + index, 2L + index); port.linkResult!!(failure)
            assertEquals("guest-a", port.owner); assertEquals(failure, events.last().kind)
            assertNull(controller.recoveryPrincipal())
        }
    }
    @Test fun concurrentGuestRequestsUseOneMutationLane() {
        controller.restore(1, 1); controller.ensureGuest(2, 1); controller.ensureGuest(3, 1)
        assertEquals(1, port.anonymousStarts); assertEquals("busy", events.last().kind)
        port.created(); assertEquals("guest_ready", events.last().kind)
    }
    @Test fun oldGenerationCannotStartIdentityOrCredentialWork() {
        guest(); controller.linkGoogle(3, 2); port.linked()
        controller.ensureGuest(4, 1); controller.linkGoogle(5, 1)
        assertEquals(1, port.anonymousStarts); assertEquals(1, port.googleStarts)
    }
    @Test fun logoutFencesLateAnonymousSuccess() {
        controller.restore(1, 1); controller.ensureGuest(2, 1); controller.logout(3, 2)
        port.created()
        assertNull(port.owner); assertNull(port.disk.owner)
        assertTrue(events.none { it.kind == "guest_ready" }); assertNull(controller.recoveryPrincipal())
    }
    @Test fun recreationKeepsUidAndRejectsStaleLinkCallback() {
        guest(); controller.linkGoogle(3, 2)
        controller.detach(attachment)
        controller.attach { events.add(it) }; controller.restore(1, 1)
        assertFalse(port.stillCurrent!!()); val count = events.size
        port.linked(); assertEquals(count, events.size)
        controller.ensureGuest(4, 1)
        assertEquals("guest-a", events.last().uid); assertNull(controller.recoveryPrincipal())
    }
    @Test fun wrongSdkOwnerCannotBePublishedAsLinkedGuest() {
        guest(); controller.linkGoogle(3, 2); port.owner = "foreign-owner"; port.linked()
        assertEquals("identity_unavailable", events.last().kind); assertEquals("", events.last().uid)
        assertNull(controller.recoveryPrincipal())
    }
    @Test fun failedPersistenceNeverPublishesGuest() {
        controller.restore(1, 1); controller.ensureGuest(2, 1); port.healthy = false; port.created()
        assertEquals("storage_unavailable", events.last().kind); assertEquals("", events.last().uid)
        assertNull(controller.recoveryPrincipal())
    }
    @Test fun sdkIdentityWithoutAcceptedMarkerDoesNotRestore() {
        port.owner = "unknown"; controller.restore(1, 1)
        assertEquals("", events.last().uid); assertNull(port.owner)
    }
    @Test fun alreadyLinkedSdkCompletionNeedsNoSecondCredentialChooser() {
        guest(); port.linked = true
        controller.linkGoogle(3, 2)
        assertEquals("linked_ready", events.last().kind)
        assertEquals(0, port.googleStarts); assertEquals("guest-a", events.last().uid)
    }
}
