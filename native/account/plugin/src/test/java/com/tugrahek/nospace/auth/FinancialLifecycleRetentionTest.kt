package com.tugrahek.nospace.auth

import org.junit.Assert.*
import org.junit.Test

/** Contract tests against existing native retention only; no relational runtime integration. */
class FinancialLifecycleRetentionTest {
    @Test fun consumedObservationAndRestartRetainTokenOwnerAndRetryConsumption() {
        val f = RecoveryFixture()
        val id = f.reserve().id
        f.store.capture(f.lease, id, 1, RecoveryFixture.TOKEN, "PURCHASED")
        val dispatched = f.store.permit(f.lease, id, 2, "verify", 1)
        f.store.recordEvidence(f.lease, id, dispatched.revision,
            RecoveryEvidence("c".repeat(64), 1, "consumed", "2026-12-14T00:00:00.000Z"))
        val restarted = RecoveryFixture(TestRecoveryFiles(f.files.disk), f.keys)
        val retained = restarted.store.read(restarted.lease, id)
        assertEquals(RecoveryFixture.TOKEN, retained.token)
        assertEquals("owner-a", retained.owner)
        assertEquals(1, retained.submissions)
        assertEquals("consumed", retained.evidence!!.consumption)
        assertEquals(1, restarted.store.list(restarted.lease).size)
        assertFalse(f.files.disk.values.any { it.toString(Charsets.UTF_8).contains(RecoveryFixture.TOKEN) })
    }

    @Test fun reviewAndAccountSwitchCannotEraseOrReassignOriginalFinancialEvidence() {
        val f = RecoveryFixture()
        val id = f.reserve().id
        val captured = f.store.capture(f.lease, id, 1, RecoveryFixture.TOKEN)
        f.store.mark(f.lease, id, captured.revision, "REVIEW", "server_review")
        f.principal.set(RecoveryPrincipal("owner-b", 2, 2))
        f.expect { f.store.read(f.lease, id) }
        f.principal.set(RecoveryPrincipal("owner-a", 3, 3))
        val retained = f.store.read(f.lease, id)
        assertEquals("REVIEW", retained.phase)
        assertEquals(RecoveryFixture.TOKEN, retained.token)
        assertEquals("owner-a", retained.owner)
        assertEquals(0, retained.submissions)
    }
}
