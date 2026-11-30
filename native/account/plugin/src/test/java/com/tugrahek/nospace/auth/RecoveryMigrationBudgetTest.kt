package com.tugrahek.nospace.auth

import org.junit.Assert.*
import org.junit.Test

class RecoveryMigrationBudgetTest {
    private val f = RecoveryFixture()

    /** Encode the published v1 prefix without permitting production to write legacy records. */
    private fun legacy(): Pair<String, ByteArray> {
        val id = f.reserve().id
        val name = f.files.disk.keys.first()
        val old = RecoverySnapshot(id, "owner-a", 1, f.checkout(), RecoveryFixture.TOKEN, 5, 900)
        val encoded = RecoveryCodec.encode(old)
        val tail = 4 + old.phase.toByteArray().size + 4 + old.reason.toByteArray().size + 4 + 1
        val v1 = encoded.copyOf(encoded.size - tail); v1[7] = 1
        val envelope = f.crypto.seal(v1, RecoveryCrypto.aad("com.example.game", "disabled", "owner-a", id), true)
        f.files.disk[name] = envelope
        return id to envelope
    }
    @Test fun migrationAuthenticatesAndAtomicallyPreservesTokenAttributionAndBudget() {
        val (id, old) = legacy()
        val migrated = f.store.read(f.lease, id)
        assertEquals(2, migrated.sourceVersion); assertEquals(2L, migrated.revision)
        assertEquals("UNKNOWN", migrated.phase); assertEquals("legacy", migrated.reason)
        assertEquals(5, migrated.submissions); assertEquals(900L, migrated.nextAttemptAt)
        assertEquals(RecoveryFixture.TOKEN, migrated.token); assertEquals(f.checkout().profileId, migrated.checkout!!.profileId)
        assertTrue(f.files.disk.values.any { it.contentEquals(old) })
        f.expect("submission_blocked") { f.store.permit(f.lease, id, migrated.revision, "verify", 0) }
    }
    @Test fun failedMigrationPreservesOriginalEncryptedSnapshotAndCannotGrantLaunch() {
        val (id, old) = legacy()
        f.files.failure = TestRecoveryFiles.Failure.SYNC
        f.expect { f.store.read(f.lease, id) }
        assertEquals(1, f.files.disk.size); assertArrayEquals(old, f.files.disk.values.single())
        f.files.failure = TestRecoveryFiles.Failure.NONE
        val read = f.store.read(f.lease, id)
        f.expect("launch_blocked") { f.store.mark(f.lease, id, read.revision, "LAUNCH_UNKNOWN", "") }
    }
    @Test fun allVerifyAndStatusDispatchesAreDurablyCountedAcrossRestartAndDuplicates() {
        val reservation = f.reserve(); val id = reservation.id
        f.store.capture(f.lease, id, 1, RecoveryFixture.TOKEN, "PURCHASED")
        repeat(5) {
            val r = f.store.read(f.lease, id)
            f.store.permit(f.lease, id, r.revision, "verify", 0)
            f.store.captureLate(reservation.handle, RecoveryFixture.TOKEN, "PURCHASED")
        }
        repeat(10) { val r = f.store.read(f.lease, id); f.store.permit(f.lease, id, r.revision, "status", 0) }
        val next = RecoveryFixture(TestRecoveryFiles(f.files.disk), f.keys)
        val r = next.store.read(next.lease, id)
        assertEquals(5, r.submissions); assertEquals(10, r.statusDispatches)
        next.expect("submission_blocked") { next.store.permit(next.lease, id, r.revision, "verify", 0) }
        next.expect("submission_blocked") { next.store.permit(next.lease, id, r.revision, "status", 0) }
        next.expect("revision_conflict") { next.store.permit(next.lease, id, 1, "status", 0) }
    }
    @Test fun pendingAndAmbiguousLaunchNeverAuthorizeAnotherLaunchOrVerify() {
        val first = f.reserve()
        val armed = f.store.mark(f.lease, first.id, 1, "LAUNCH_UNKNOWN", "")
        f.store.capture(f.lease, first.id, armed.revision, RecoveryFixture.TOKEN, "PENDING")
        val r = f.store.read(f.lease, first.id)
        f.expect("submission_blocked") { f.store.permit(f.lease, first.id, r.revision, "verify", 0) }
        val other = f.reserve(2)
        f.expect("launch_blocked") { f.store.mark(f.lease, other.id, 1, "LAUNCH_UNKNOWN", "") }
    }
    @Test fun failedPermitAndMaximumTokenGrowthCannotOverrunReservedCapacity() {
        val id = f.reserve().id
        val maximum = "界".repeat(10922) + "aa" // 32768 bytes, below the UTF-16 limit.
        f.store.capture(f.lease, id, 1, maximum, "PURCHASED")
        val before = f.store.read(f.lease, id)
        f.files.failure = TestRecoveryFiles.Failure.RENAME
        f.expect { f.store.permit(f.lease, id, before.revision, "verify", 0) }
        assertEquals(0, f.store.read(f.lease, id).submissions)
        assertTrue(f.files.disk.values.all { it.size <= PurchaseRecoveryStore.SLOT_BYTES })
    }
    @Test fun quarantineObservationIsBoundedEncryptedAndDuplicateTokenDoesNotEvictEvidence() {
        val observation = RecoveryObservation("coins_500", "", "", "PENDING", "missing_attribution")
        f.store.quarantine(RecoveryFixture.TOKEN, observation)
        f.store.quarantine(RecoveryFixture.TOKEN, observation)
        assertEquals(1, f.files.disk.size); assertTrue(f.store.list(f.lease).isEmpty())
        assertFalse(f.files.disk.values.first().toString(Charsets.UTF_8).contains("missing_attribution"))
        f.expect { f.store.quarantine("other", RecoveryObservation("x".repeat(129), "", "", "UNKNOWN", "missing_context")) }
        assertEquals(1, f.files.disk.size)
    }

    @Test fun serverPendingObservationPreservesSpentBudgetAndBlocksFurtherVerifyUntilPurchased() {
        val id = f.reserve().id
        val purchased = f.store.capture(f.lease, id, 1, RecoveryFixture.TOKEN, "PURCHASED")
        val dispatched = f.store.permit(f.lease, id, purchased.revision, "verify", 0)
        val pending = f.store.mark(f.lease, id, dispatched.revision, "PENDING", "")
        assertEquals(1, pending.submissions)
        f.expect("submission_blocked") { f.store.permit(f.lease, id, pending.revision, "verify", 0) }
        val completed = f.store.capture(f.lease, id, pending.revision, RecoveryFixture.TOKEN, "PURCHASED")
        assertEquals(1, completed.submissions)
        assertEquals("PURCHASED", completed.phase)
    }
}
