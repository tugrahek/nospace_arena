package com.tugrahek.nospace.auth

import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.Callable
import java.util.concurrent.Executors

class PurchaseRecoveryStoreTest {
    private val f = RecoveryFixture()
    private val token = RecoveryFixture.TOKEN

    @Test fun reserveCaptureAndRestartPreserveOriginalOwnerAndContext() {
        val reservation = f.reserve()
        assertTrue(f.files.phases.containsAll(listOf("write", "sync", "rename", "committed")))
        assertEquals(1L, f.store.read(f.lease, reservation.id).revision)
        val record = f.store.capture(f.lease, reservation.id, 1, token)
        assertEquals(2L, record.revision)
        val restarted = RecoveryFixture(TestRecoveryFiles(f.files.disk), f.keys)
        assertEquals(token, restarted.store.read(restarted.lease, reservation.id).token)
        assertEquals(1, restarted.store.list(restarted.lease).size)
        assertFalse(f.files.disk.values.any { it.toString(Charsets.UTF_8).contains(token) })
    }
    @Test fun writesNeverTreatRamStagingOrFailedSyncAsCommitted() {
        for (failure in listOf(TestRecoveryFiles.Failure.DISK_FULL, TestRecoveryFiles.Failure.SYNC, TestRecoveryFiles.Failure.RENAME)) {
            val local = RecoveryFixture()
            val id = local.reserve().id
            val oldDisk = local.files.disk.mapValues { it.value.clone() }
            local.files.failure = failure
            local.expect { local.store.capture(local.lease, id, 1, token) }
            assertNotNull(local.files.staged)
            assertEquals(oldDisk.keys, local.files.disk.keys)
            oldDisk.forEach { (name, value) -> assertArrayEquals(value, local.files.disk[name]) }
            val restarted = RecoveryFixture(TestRecoveryFiles(local.files.disk), local.keys)
            assertEquals("", restarted.store.read(restarted.lease, id).token)
        }
    }
    @Test fun renameAndReadbackFailuresDoNotReportSuccessAndKeepPriorValidSlot() {
        val id = f.reserve().id
        val original = f.files.disk.mapValues { it.value.clone() }
        f.files.failure = TestRecoveryFiles.Failure.READBACK
        f.expect { f.store.capture(f.lease, id, 1, token) }
        original.forEach { (name, value) -> assertArrayEquals(value, f.files.disk[name]) }
        // Commit can have succeeded despite a lost readback; restart authenticates it, never assumes failure/unpaid.
        val restarted = RecoveryFixture(TestRecoveryFiles(f.files.disk), f.keys)
        assertEquals(token, restarted.store.read(restarted.lease, id).token)
    }
    @Test fun failedAuthenticatedReadbackPreservesCorruptAndPreviousEncryptedSlots() {
        val id = f.reserve().id
        val original = f.files.disk.mapValues { it.value.clone() }
        f.files.failure = TestRecoveryFiles.Failure.TAMPER
        f.expect { f.store.capture(f.lease, id, 1, token) }
        assertEquals(2, f.files.disk.size)
        original.forEach { (name, value) -> assertArrayEquals(value, f.files.disk[name]) }
        f.expect { f.store.read(f.lease, id) }
        assertEquals(2, f.files.disk.size)
    }
    @Test fun missingKeyNeverRegeneratesOverExistingData() {
        val id = f.reserve().id
        val before = f.files.disk.mapValues { it.value.clone() }
        f.keys.missing = true
        f.expect("key_unavailable") { f.store.read(f.lease, id) }
        f.expect("key_unavailable") { f.reserve(2) }
        before.forEach { (name, value) -> assertArrayEquals(value, f.files.disk[name]) }
    }
    @Test fun accountSwitchCannotReadWriteOrAdoptAnotherOwnersRecords() {
        val lease = f.lease
        val reservation = f.reserve()
        f.principal.set(RecoveryPrincipal("owner-b", 2, 2))
        f.expect("stale_session") { f.store.read(lease, reservation.id) }
        f.expect("not_found") { f.store.read(f.lease, reservation.id) }
        f.expect("not_found") { f.store.capture(f.lease, reservation.id, 1, token) }
        assertTrue(f.store.list(f.lease).isEmpty())
    }
    @Test fun logoutDuringWriteReturnsNoDataOrHandleButKeepsOriginalOwnerRecord() {
        val lease = f.lease
        f.files.duringWrite = { f.principal.set(null) }
        f.expect("stale_session") { f.store.reserve(lease, f.checkout()) }
        f.expect("not_authenticated") { f.gate.acquire() }
        assertEquals(1, f.files.disk.size)
        f.files.duringWrite = null
        f.principal.set(RecoveryPrincipal("owner-a", 3, 3))
        assertEquals(1, f.store.list(f.lease).size)
    }
    @Test fun logoutDuringCaptureAndRetryNeverDeliversTokenOrSubmissionAuthority() {
        val reservation = f.reserve()
        val lease = f.lease
        f.files.duringWrite = { f.principal.set(null) }
        f.expect("stale_session") { f.store.capture(lease, reservation.id, 1, token) }
        f.files.duringWrite = null
        f.principal.set(RecoveryPrincipal("owner-a", 3, 3))
        val nextLease = f.lease
        f.files.duringWrite = { f.principal.set(null) }
        f.expect("stale_session") { f.store.reserveSubmission(nextLease, reservation.id, 2, 30) }
        f.principal.set(RecoveryPrincipal("owner-a", 5, 5))
        assertEquals(1, f.store.read(f.lease, reservation.id).submissions)
    }
    @Test fun lateHandleOnlyAppendsOneOriginalTokenWithoutReadReassignmentOrRetryAuthority() {
        val reservation = f.reserve()
        f.principal.set(null)
        f.store.captureLate(reservation.handle, token)
        f.store.captureLate(reservation.handle, token) // Duplicate callback is idempotent.
        f.expect("token_conflict") { f.store.captureLate(reservation.handle, "other-token") }
        f.expect("invalid_handle") { f.store.captureLate(PurchaseRecoveryStore.CheckoutHandle(), token) }
        f.principal.set(RecoveryPrincipal("owner-b", 2, 2))
        assertTrue(f.store.list(f.lease).isEmpty())
        f.principal.set(RecoveryPrincipal("owner-a", 3, 3))
        val value = f.store.read(f.lease, reservation.id)
        assertEquals(token, value.token); assertEquals(0, value.submissions); assertNull(value.evidence)
        assertEquals(2L, value.revision)
        val restarted = RecoveryFixture(TestRecoveryFiles(f.files.disk), f.keys)
        restarted.expect("invalid_handle") { restarted.store.captureLate(reservation.handle, token) }
    }
    @Test fun duplicateCheckoutAndStaleRevisionFailClosed() {
        val reservation = f.reserve()
        f.expect("checkout_conflict") { f.reserve() }
        f.store.capture(f.lease, reservation.id, 1, token)
        f.expect("revision_conflict") { f.store.capture(f.lease, reservation.id, 1, token) }
        f.expect("token_conflict") { f.store.capture(f.lease, reservation.id, 2, "other") }
    }
    @Test fun retryBudgetIsPersistentAndBoundedAtFiveIncludingRestart() {
        val id = f.reserve().id
        f.store.capture(f.lease, id, 1, token)
        repeat(5) { index ->
            val current = f.store.read(f.lease, id)
            assertEquals(index + 1, f.store.reserveSubmission(f.lease, id, current.revision, 30L + index).submissions)
        }
        val restarted = RecoveryFixture(TestRecoveryFiles(f.files.disk), f.keys)
        val value = restarted.store.read(restarted.lease, id)
        assertEquals(5, value.submissions)
        restarted.expect("submission_blocked") { restarted.store.reserveSubmission(restarted.lease, id, value.revision, 99) }
    }
    @Test fun untrustedEvidenceNeverDeletesOrPrunesUnresolvedRecords() {
        val id = f.reserve().id
        f.store.capture(f.lease, id, 1, token)
        f.store.recordEvidence(f.lease, id, 2, RecoveryEvidence("c".repeat(64), 1, "consumed", "2000-01-01T00:00:00.000Z"))
        val value = f.store.read(f.lease, id)
        assertEquals(token, value.token); assertEquals("consumed", value.evidence!!.consumption)
        assertEquals(2, f.files.disk.size)
        f.expect("submission_blocked") { f.store.reserveSubmission(f.lease, id, value.revision, 0) }
    }
    @Test fun unattributedQuarantineIsEncryptedOwnerlessAndNeverAdopted() {
        f.store.quarantine(token)
        assertEquals(1, f.files.disk.size)
        assertTrue(f.store.list(f.lease).isEmpty())
        f.principal.set(RecoveryPrincipal("other", 2, 2))
        assertTrue(f.store.list(f.lease).isEmpty())
        assertFalse(f.files.disk.values.any { it.toString(Charsets.UTF_8).contains(token) })
        assertEquals(1, f.files.disk.size)
    }
    @Test fun globalReservedByteCapacityIncludesOtherOwnersAndQuarantine() {
        f.store.quarantine(token)
        val count = (PurchaseRecoveryStore.MAX_BYTES / PurchaseRecoveryStore.RESERVATION_BYTES).toInt()
        repeat(count - 1) { f.reserve(it + 1) }
        val before = f.files.disk.size
        f.principal.set(RecoveryPrincipal("owner-b", 2, 2))
        f.expect("capacity_exceeded") { f.reserve(1) }
        f.expect("capacity_exceeded") { f.store.quarantine("other") }
        assertEquals(before, f.files.disk.size)
        assertTrue(before <= PurchaseRecoveryStore.MAX_RECORDS)
    }
    @Test fun parallelReservationsAndRevisionWritesCannotBypassSerialization() {
        val executor = Executors.newFixedThreadPool(6)
        try {
            val results = executor.invokeAll((1..18).map { index -> Callable { f.reserve(index) } }).map { it.get() }
            assertEquals(18, results.map { it.id }.toSet().size)
            assertEquals(18, f.store.list(f.lease).size)
            val id = results.first().id
            val writes = executor.invokeAll((1..8).map { Callable {
                try { f.store.capture(f.lease, id, 1, token); true } catch (_: RecoveryFailure) { false }
            } }).map { it.get() }
            assertEquals(1, writes.count { it })
            assertEquals(2L, f.store.read(f.lease, id).revision)
        } finally { executor.shutdownNow() }
    }
    @Test fun concurrentReservationsAtCapacityAdmitExactlyOneAndPreserveEveryRecord() {
        val count = (PurchaseRecoveryStore.MAX_BYTES / PurchaseRecoveryStore.RESERVATION_BYTES).toInt()
        repeat(count - 1) { f.reserve(it + 1) }
        val executor = Executors.newFixedThreadPool(4)
        try {
            val admitted = executor.invokeAll((count..count + 5).map { index -> Callable {
                try { f.reserve(index); true } catch (failure: RecoveryFailure) {
                    assertEquals("capacity_exceeded", failure.code); false
                }
            } }).map { it.get() }
            assertEquals(1, admitted.count { it })
            assertEquals(count, f.store.list(f.lease).size)
        } finally { executor.shutdownNow() }
    }
    @Test fun interruptedInactiveSlotReplacementKeepsLastAuthenticatedRevisionRecoverable() {
        val id = f.reserve().id
        f.store.capture(f.lease, id, 1, token)
        // Process dies after old inactive revision1 is removed, before revision3 is committed.
        f.files.disk.remove(f.files.disk.keys.single { it.endsWith(".a") })
        val restarted = RecoveryFixture(TestRecoveryFiles(f.files.disk), f.keys)
        val value = restarted.store.read(restarted.lease, id)
        assertEquals(2L, value.revision); assertEquals(token, value.token)
        assertEquals(1, restarted.store.reserveSubmission(restarted.lease, id, 2, 30).submissions)
    }
    @Test fun authenticatedNonConsecutiveRevisionsAndSchemaChangesAreRejected() {
        val reservation = f.reserve()
        val firstName = f.files.disk.keys.first()
        val plain = f.crypto.open(f.files.disk[firstName]!!,
            RecoveryCrypto.aad("com.example.game", "disabled", "owner-a", reservation.id))
        val first = RecoveryCodec.decode(plain)
        val jump = RecoverySnapshot(first.id, first.owner, 4, first.checkout, token, 0, 0)
        f.files.disk[firstName.removeSuffix(".a") + ".b"] = f.crypto.seal(RecoveryCodec.encode(jump),
            RecoveryCrypto.aad("com.example.game", "disabled", "owner-a", reservation.id), true)
        f.expect("revision_conflict") { f.store.read(f.lease, reservation.id) }
    }
    @Test fun malformedAndOversizedEncryptedFilesArePreservedAndBlockNewReservations() {
        val reservation = f.reserve()
        val name = f.files.disk.keys.first()
        f.files.disk[name] = ByteArray(PurchaseRecoveryStore.SLOT_BYTES + 1)
        f.expect { f.store.read(f.lease, reservation.id) }
        f.expect { f.reserve(2) }
        assertEquals(PurchaseRecoveryStore.SLOT_BYTES + 1, f.files.disk[name]!!.size)
        f.files.disk["unexpected-ciphertext"] = byteArrayOf(1, 2)
        f.expect { f.store.list(f.lease) }
        assertTrue(f.files.disk.containsKey("unexpected-ciphertext"))
    }
    @Test fun globalCorruptionAlsoBlocksExistingRecordMutationsWithoutDestroyingEitherRecord() {
        val reservation = f.reserve()
        val before = f.files.disk.mapValues { it.value.clone() }
        f.files.disk["unrecognized-encrypted-record"] = byteArrayOf(1, 2)
        f.expect("storage_unavailable") { f.store.capture(f.lease, reservation.id, 1, token) }
        before.forEach { (name, value) -> assertArrayEquals(value, f.files.disk[name]) }
        assertEquals(before.size + 1, f.files.disk.size)
    }
    @Test fun diagnosticsCannotExposeCheckoutTokensOrUnderlyingExceptionMessages() {
        val reservation = f.reserve()
        f.store.capture(f.lease, reservation.id, 1, token)
        val value = f.store.read(f.lease, reservation.id)
        for (diagnostic in listOf(value, value.checkout!!, reservation, reservation.handle, f.lease)) {
            assertFalse(diagnostic.toString().contains(token))
            assertFalse(diagnostic.toString().contains("owner-a"))
        }
        f.files.failure = TestRecoveryFiles.Failure.DISK_FULL
        f.expect { f.store.reserveSubmission(f.lease, reservation.id, 2, 30) }
    }
}
