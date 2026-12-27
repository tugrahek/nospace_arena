package com.tugrahek.nospace.auth

import org.junit.Assert.*
import org.junit.Test

/** Identity proofs are deliberately independent from the financial token/recovery lane. */
class IdentityTokenTest {
    private class Port : SessionPort {
        override val configured = true
        var owner: String? = "identity-owner"
        var linked = true
        var calls = 0
        var completion: ((String?, String?) -> Unit)? = null
        override fun currentUid() = owner
        override fun restoredIdentity() = owner
        override fun identityLinked() = linked
        override fun allowRestoration(allowed: Boolean) = true
        override fun signIn(stillCurrent: () -> Boolean, completed: (String?) -> Unit) { completed("unsupported") }
        override fun cancelCredentialRequest() { }
        override fun signOut() { owner = null }
        override fun clearCredentials(completed: (Boolean) -> Unit) { completed(true) }
        override fun idToken(forceRefresh: Boolean, completed: (String?, String?) -> Unit) { calls++; completion = completed }
    }
    private class Fixture(val port: Port = Port()) {
        val events = mutableListOf<AccountEvent>()
        val controller = SessionController(port)
        var binding = controller.attach { events.add(it) }
        init { controller.restore(1, 1) }
    }

    @Test fun linkedMetadataGetsIdentityProofButNoFinancialAuthority() {
        val f = Fixture()
        f.controller.token(2, 1, false); assertEquals(0, f.port.calls)
        f.controller.identityToken(3, 1); assertEquals(1, f.port.calls)
        f.port.completion!!("synthetic-proof", null)
        assertEquals("identity_token_received", f.events.last().kind)
        assertEquals("identity-owner", f.events.last().uid)
        assertNull(f.controller.recoveryPrincipal())
        assertTrue(f.events.none { it.kind == "token_received" })
    }
    @Test fun anonymousIdentityCannotRequestSyncProof() {
        val f = Fixture(Port().apply { linked = false })
        f.controller.identityToken(2, 1)
        assertEquals(0, f.port.calls); assertEquals("not_signed_in", f.events.last().kind)
    }
    @Test fun logoutDropsLateProofWithoutRecoveringFinancialTrust() {
        val f = Fixture(); f.controller.identityToken(2, 1)
        val callback = f.port.completion!!
        f.controller.logout(3, 2); callback("late-proof", null)
        assertTrue(f.events.none { it.kind == "identity_token_received" })
        assertNull(f.controller.recoveryPrincipal())
    }
    @Test fun changedSdkOwnerDropsOldOwnerProof() {
        val f = Fixture(); f.controller.identityToken(2, 1)
        f.port.owner = "other-owner"; f.port.completion!!("late-proof", null)
        assertTrue(f.events.none { it.kind == "identity_token_received" })
    }
    @Test fun detachAndReattachFenceEarlierCallback() {
        val f = Fixture(); f.controller.identityToken(2, 1)
        val callback = f.port.completion!!; f.controller.detach(f.binding)
        f.binding = f.controller.attach { f.events.add(it) }; f.controller.restore(1, 1)
        callback("late-proof", null)
        assertTrue(f.events.none { it.kind == "identity_token_received" })
        f.controller.identityToken(2, 1); f.port.completion!!("new-proof", null)
        assertEquals("identity_token_received", f.events.last().kind)
    }
    @Test fun duplicateCallbacksAndOldGenerationCannotRepeatProof() {
        val f = Fixture(); f.controller.identityToken(2, 1)
        f.port.completion!!("proof", null); f.port.completion!!("proof", null)
        assertEquals(1, f.events.count { it.kind == "identity_token_received" })
        f.controller.identityToken(3, 0); assertEquals(1, f.port.calls)
    }
    @Test fun coldRestartRestoresLinkedIdentityButNotFinancialSession() {
        val port = Port(); Fixture(port)
        val restarted = Fixture(port)
        restarted.controller.identityToken(2, 1); port.completion!!("proof", null)
        assertEquals("identity_token_received", restarted.events.last().kind)
        restarted.controller.token(3, 1, false); assertEquals(1, port.calls)
        assertNull(restarted.controller.recoveryPrincipal())
    }
    @Test fun providerFailureReturnsSanitizedTokenUnavailable() {
        val f = Fixture(); f.controller.identityToken(2, 1)
        f.port.completion!!(null, "private-provider-detail")
        assertEquals("token_unavailable", f.events.last().kind)
        assertTrue(f.events.none { it.kind.contains("private") })
    }
}
