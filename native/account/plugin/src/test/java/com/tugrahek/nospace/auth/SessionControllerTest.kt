package com.tugrahek.nospace.auth

import org.junit.Assert.*
import org.junit.Test

/** Pure controllable callbacks model the SDK's non-cancellable mutation semantics. */
class SessionControllerTest {
    private data class DiskState(var allowed: Boolean = false, var owner: String? = null)
    private class FakePort(val disk: DiskState = DiskState()) : SessionPort {
        override var configured = true
        var owner: String? = disk.owner
        var allowed = disk.allowed
        var journalHealthy = true
        var persistSignOut = true
        var starts = 0
        var tokenStarts = 0
        var signOuts = 0
        var cancellations = 0
        var forced = false
        var continuation: (() -> Boolean)? = null
        var signInResult: ((String?) -> Unit)? = null
        var tokenResult: ((String?, String?) -> Unit)? = null
        var clearResult: ((Boolean) -> Unit)? = null
        override fun currentUid() = owner
        override fun allowRestoration(allowed: Boolean): Boolean {
            // SharedPreferences changes RAM even when its disk commit fails.
            this.allowed = allowed
            if (!journalHealthy) return false
            disk.allowed = allowed
            return true
        }
        override fun signIn(stillCurrent: () -> Boolean, completed: (String?) -> Unit) {
            starts++; continuation = stillCurrent; signInResult = completed
        }
        override fun cancelCredentialRequest() { cancellations++ }
        override fun signOut() {
            signOuts++; owner = null
            if (persistSignOut) disk.owner = null
        }
        override fun clearCredentials(completed: (Boolean) -> Unit) { clearResult = completed }
        override fun idToken(forceRefresh: Boolean, completed: (String?, String?) -> Unit) {
            tokenStarts++; forced = forceRefresh; tokenResult = completed
        }
        fun succeedSignIn(uid: String) {
            owner = uid; disk.owner = uid; signInResult!!(null)
        }
    }
    private val port = FakePort()
    private val events = mutableListOf<AccountEvent>()
    private val session = SessionController(port)
    private val binding = session.attach { events.add(it) }

    private fun initialize() = session.restore(1, 1)
    private fun signIn() {
        initialize(); session.signIn(2, 1); port.succeedSignIn("owner-a")
    }

    @Test fun recoveryGateNeverAcceptsCachedColdStartIdentity() {
        port.owner = "stale-owner"; port.allowed = true; initialize()
        val gate = RecoverySessionGate(session::recoveryPrincipal)
        assertThrows(RecoveryFailure::class.java) { gate.acquire() }
        session.signIn(2, 1); port.succeedSignIn("owner-a")
        val lease = gate.acquire()
        assertEquals("owner-a", lease.principal.owner)
        port.owner = "replaced-sdk-user"
        assertThrows(RecoveryFailure::class.java) { gate.check(lease) }
    }

    @Test fun recoveryLeaseRevokesBeforeFailedLogoutJournalAndOverlappingCleanup() {
        signIn()
        val gate = RecoverySessionGate(session::recoveryPrincipal)
        val lease = gate.acquire()
        port.journalHealthy = false
        session.logout(3, 2)
        assertThrows(RecoveryFailure::class.java) { gate.check(lease) }
        assertThrows(RecoveryFailure::class.java) { gate.acquire() }
        port.clearResult!!(false)
        assertThrows(RecoveryFailure::class.java) { gate.acquire() }
    }

    @Test fun activityRecreationRetainsAccountButInvalidatesOldStorageLease() {
        signIn()
        val gate = RecoverySessionGate(session::recoveryPrincipal)
        val lease = gate.acquire()
        val signOuts = port.signOuts
        session.detach(binding)
        assertThrows(RecoveryFailure::class.java) { gate.check(lease) }
        session.attach { events.add(it) }; session.restore(1, 1)
        assertEquals("owner-a", gate.acquire().principal.owner)
        assertEquals(signOuts, port.signOuts)
        assertThrows(RecoveryFailure::class.java) { gate.check(lease) }
    }

    @Test fun missingConfigurationDoesNotStartAnyCredentialOperation() {
        port.configured = false; initialize(); session.signIn(2, 1)
        assertEquals("unavailable", events.last().kind); assertEquals(0, port.starts)
    }
    @Test fun cachedSessionAndOldTrueMarkerNeverRestoreColdStartTrust() {
        port.owner = "restored"; port.allowed = true; initialize()
        assertEquals("", events.last().uid); assertEquals(0, port.starts)
        session.token(2, 1, false)
        assertEquals(0, port.tokenStarts); assertEquals("not_signed_in", events.last().kind)
    }
    @Test fun suppressionSurvivesControllerRestart() {
        port.owner = "late-sdk-owner"; port.allowed = false; initialize()
        assertEquals("", events.last().uid); assertNull(port.owner)
    }
    @Test fun explicitSignInCommitsOnlyAfterSdkSuccess() {
        initialize(); session.signIn(2, 1)
        assertFalse(port.allowed); assertEquals("", events.last().uid)
        port.owner = "owner-a"; port.signInResult!!(null)
        assertTrue(port.allowed); assertEquals("signed_in", events.last().kind)
    }
    @Test fun cancelledAndUnavailableProvidersReturnSafeFailures() {
        initialize()
        for (failure in listOf("cancelled", "provider_unavailable", "sign_in_failed")) {
            session.signIn(2, 1); port.signInResult!!(failure)
            assertEquals(failure, events.last().kind); assertFalse(port.allowed)
        }
    }
    @Test fun concurrentSignInIsRejected() {
        initialize(); session.signIn(2, 1); session.signIn(3, 1)
        assertEquals(1, port.starts); assertEquals("busy", events.last().kind)
    }
    @Test fun logoutBeforeCredentialCallbackPreventsFirebaseDispatch() {
        initialize(); session.signIn(2, 1); session.logout(3, 2)
        assertFalse(port.continuation!!()); port.signInResult!!("cancelled")
        assertFalse(port.allowed); assertNull(port.owner)
    }
    @Test fun lateNonCancellableFirebaseSuccessIsSignedOutBeforeNextFlow() {
        initialize(); session.signIn(2, 1); session.logout(3, 2); port.clearResult!!(true)
        session.signIn(4, 2); assertEquals("busy", events.last().kind)
        port.owner = "late-owner"; port.signInResult!!(null)
        assertNull(port.owner); assertFalse(port.allowed)
        session.signIn(5, 2); assertEquals(2, port.starts)
    }
    @Test fun logoutDuringTokenRetrievalDropsSecret() {
        signIn(); session.token(3, 1, false); session.logout(4, 2)
        port.tokenResult!!("synthetic-Firebase-token", null)
        assertTrue(events.none { it.kind == "token_received" })
    }
    @Test fun tokenRetrievalAndExplicitForceRefreshAreDelegated() {
        signIn(); session.token(3, 1, true); assertTrue(port.forced)
        port.tokenResult!!("synthetic-Firebase-token", null)
        assertEquals("token_received", events.last().kind)
        assertFalse(events.last().toString().contains("synthetic-Firebase-token"))
        session.token(4, 1, false); assertFalse(port.forced)
        port.tokenResult!!(null, "private SDK error")
        assertEquals("token_unavailable", events.last().kind)
        assertFalse(events.last().toString().contains("private"))
    }
    @Test fun accountSwitchNeverForwardsOldAccountToken() {
        signIn(); session.token(3, 1, false); val oldToken = port.tokenResult!!
        session.logout(4, 2); port.clearResult!!(true)
        session.signIn(5, 2); port.owner = "owner-b"; port.signInResult!!(null)
        oldToken("old-account-token", null)
        assertEquals("owner-b", events.last().uid); assertTrue(events.none { it.token == "old-account-token" })
    }
    @Test fun recreationKeepsMutationLaneAndRejectsOldAttachmentDetach() {
        initialize(); session.signIn(2, 1); session.detach(binding)
        val newEvents = mutableListOf<AccountEvent>()
        session.attach { newEvents.add(it) }; assertFalse(session.detach(binding))
        session.restore(1, 1); session.signIn(2, 1); assertEquals("busy", newEvents.last().kind)
        port.owner = "late"; port.signInResult!!(null); assertNull(port.owner)
        session.signIn(3, 1); assertEquals(2, port.starts)
    }
    @Test fun validRestorationSurvivesActivityRecreation() {
        signIn(); session.logout(3, 2); port.clearResult!!(true)
        session.signIn(4, 2); port.owner = "owner-b"; port.signInResult!!(null)
        assertTrue(session.detach(binding))
        session.attach { events.add(it) }; session.restore(1, 1)
        assertEquals("owner-b", events.last().uid)
    }
    @Test fun persistenceFailurePreventsSignIn() {
        initialize(); port.journalHealthy = false; session.signIn(2, 1)
        assertEquals(0, port.starts); assertEquals("storage_unavailable", events.last().kind)
    }
    @Test fun successfulSdkSignInWithFailedJournalCommitNeverPublishesSession() {
        initialize(); session.signIn(2, 1)
        port.journalHealthy = false; port.persistSignOut = false
        port.succeedSignIn("unaccepted-owner")
        assertTrue(port.allowed); assertFalse(port.disk.allowed)
        assertEquals("unaccepted-owner", port.disk.owner); assertNull(port.owner)
        assertEquals("session_unavailable", events.last().kind)
        assertTrue(events.none { it.uid.isNotEmpty() || it.token.isNotEmpty() })
        session.token(3, 1, true); assertEquals(0, port.tokenStarts)
    }
    @Test fun failedLogoutJournalAndIncompleteSdkCleanupCannotRestoreAfterProcessDeath() {
        signIn(); assertTrue(port.disk.allowed); assertEquals("owner-a", port.disk.owner)
        port.journalHealthy = false; port.persistSignOut = false
        session.token(3, 1, false); val oldToken = port.tokenResult!!
        session.logout(4, 2)
        // Process death here: neither credential clear completion nor SDK disk deletion occurred.
        assertFalse(port.allowed); assertTrue(port.disk.allowed)
        assertNull(port.owner); assertEquals("owner-a", port.disk.owner)
        val restartedPort = FakePort(port.disk).apply { journalHealthy = false; persistSignOut = false }
        val restarted = SessionController(restartedPort)
        val nextEvents = mutableListOf<AccountEvent>()
        restarted.attach { nextEvents.add(it) }; restarted.restore(1, 1)
        restarted.token(2, 1, false)
        assertEquals(0, restartedPort.tokenStarts); assertEquals(0, restartedPort.starts)
        assertTrue(nextEvents.all { it.uid.isEmpty() && it.token.isEmpty() })
        assertTrue(port.disk.allowed); assertEquals("owner-a", port.disk.owner)
        oldToken("stale-secret", null)
        assertTrue(events.none { it.kind == "token_received" })
        port.clearResult!!(true)
        assertEquals("credential_clear_failed", events.last().kind)
        // Explicit reauthentication is possible once storage recovers; cached user was insufficient.
        restartedPort.journalHealthy = true
        restarted.signIn(3, 1); assertEquals(1, restartedPort.starts)
        assertEquals("", nextEvents.first().uid)
        restartedPort.succeedSignIn("owner-b")
        assertEquals("signed_in", nextEvents.last().kind); assertEquals("owner-b", nextEvents.last().uid)
        restarted.token(4, 1, true); restartedPort.tokenResult!!("fresh-secret", null)
        assertEquals("fresh-secret", nextEvents.last().token)
    }
    @Test fun newProcessRequiresExplicitAuthenticationEvenAfterCleanAcceptedSession() {
        signIn()
        val nextPort = FakePort(port.disk)
        val next = SessionController(nextPort)
        val nextEvents = mutableListOf<AccountEvent>()
        next.attach { nextEvents.add(it) }; next.restore(1, 1); next.token(2, 1, true)
        assertEquals(0, nextPort.starts); assertEquals(0, nextPort.tokenStarts)
        assertTrue(nextEvents.all { it.uid.isEmpty() && it.token.isEmpty() })
    }
    @Test fun activityRecreationPreservesAcceptedRamSessionWithoutJournalOrSdkLogout() {
        signIn(); val previousSignOuts = port.signOuts
        port.journalHealthy = false; port.allowed = false; port.disk.allowed = false
        session.token(3, 1, false); val oldToken = port.tokenResult!!
        assertTrue(session.detach(binding))
        val nextEvents = mutableListOf<AccountEvent>()
        session.attach { nextEvents.add(it) }; session.restore(1, 1)
        assertEquals("owner-a", nextEvents.last().uid); assertEquals(previousSignOuts, port.signOuts)
        oldToken("old-attachment-secret", null)
        assertTrue(nextEvents.none { it.kind == "token_received" })
        session.token(2, 1, false); port.tokenResult!!("same-process-secret", null)
        assertEquals("same-process-secret", nextEvents.last().token)
    }
    @Test fun sdkUidChangeCannotBecomeAcceptedThroughActivityRecreation() {
        signIn(); port.owner = "foreign-cached-owner"
        session.detach(binding); session.attach { events.add(it) }; session.restore(1, 1)
        assertEquals("", events.last().uid); assertNull(port.owner)
    }
    @Test fun clearFailureLeavesSessionSuppressed() {
        signIn(); session.logout(3, 2); port.clearResult!!(false)
        assertFalse(port.allowed); assertNull(port.owner); assertEquals("credential_clear_failed", events.last().kind)
    }
    @Test fun oldGenerationCannotRequestTokenOrSignIn() {
        initialize(); session.logout(2, 2); port.clearResult!!(true)
        val count = events.size; session.signIn(3, 1); session.token(4, 1, true)
        assertEquals(count, events.size); assertEquals(0, port.starts)
    }
    @Test fun repeatedLogoutCannotReleaseAnotherOutstandingCredentialClear() {
        initialize(); session.logout(2, 2); val first = port.clearResult!!
        session.logout(3, 3); val second = port.clearResult!!
        first(true); session.signIn(4, 3)
        assertEquals("busy", events.last().kind); assertEquals(0, port.starts)
        second(true); session.signIn(5, 3)
        assertEquals(1, port.starts)
    }
}
