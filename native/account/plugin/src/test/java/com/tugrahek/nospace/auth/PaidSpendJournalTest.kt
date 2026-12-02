package com.tugrahek.nospace.auth

import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.Executors

internal class PaidFixture(val files: TestRecoveryFiles = TestRecoveryFiles(), val keys: TestRecoveryKeys = TestRecoveryKeys()) {
    val principal = AtomicReference<RecoveryPrincipal?>(RecoveryPrincipal("owner-a", 1, 1))
    val gate = RecoverySessionGate { principal.get() }
    var now = 100L
    val budget = RecoveryStorageBudget(listOf(files to 64))
    val crypto = RecoveryCrypto(keys)
    val journal = create()
    val lease get() = gate.acquire()
    fun create() = PaidSpendJournal("com.example.game", "disabled", gate, files, crypto, budget, PaidSpendRetryPolicy { now })
    fun prepare() = journal.prepare(lease, "character", "drag", 1)
    fun permit(r: PaidSpendSnapshot, endpoint: String = "paid_unlock", call: Long = 1, attempt: Long = 1,
        store: PaidSpendJournal = journal) = store.permit(lease, r.request.requestId, r.revision, r.request, endpoint, call, attempt, 1, 1)
    fun consume(g: PaidSpendJournal.Grant, endpoint: String = "paid_unlock", call: Long = 1, attempt: Long = 1) =
        journal.consume(lease, g.ticket, g.record.request, endpoint, call, attempt, 1, 1)
    fun advance() { now += 2_200_000 }
    fun fails(code: String? = null, action: () -> Unit) {
        val failure = assertThrows(RecoveryFailure::class.java, action)
        if (code != null) assertEquals(code, failure.code)
        assertNull(failure.cause)
    }
}

class PaidSpendJournalTest {
    @Test fun nativeIdentityEncryptionAndDuplicatePreparationPreserveOriginalPayload() {
        val f = PaidFixture(); val r = f.prepare()
        assertTrue(r.request.requestId.matches(Regex("[a-f0-9]{64}")))
        assertEquals(r, f.prepare())
        f.fails("spend_pending") { f.journal.prepare(f.lease, "arena", "ember", 2) }
        assertFalse(f.files.disk.values.any { String(it).contains("owner-a") || String(it).contains("drag") })
        assertEquals(r, f.create().read(f.lease, r.request.requestId))
    }

    @Test fun ciphertextAndAadCannotCrossPlayOwnerDeploymentOrRequestNamespaces() {
        val f = PaidFixture(); val r = f.prepare(); val envelope = f.files.disk.values.first()
        listOf(RecoveryCrypto.aad("com.example.game", "disabled", r.owner, r.request.requestId),
            PaidSpendCodec.aad("com.example.game", "other", r.owner, r.request.requestId),
            PaidSpendCodec.aad("com.example.game", "disabled", "other", r.request.requestId)).forEach { aad ->
            f.fails { f.crypto.open(envelope, aad) }
        }
        val second = f.crypto.seal(PaidSpendCodec.encode(r), PaidSpendCodec.aad("com.example.game", "disabled", r.owner, r.request.requestId), true)
        assertFalse(envelope.contentEquals(second))
    }

    @Test fun strictSchemaRejectsUnknownVersionTrailingBytesAndInvalidState() {
        val f = PaidFixture(); val r = f.prepare(); val bytes = PaidSpendCodec.encode(r)
        f.fails { PaidSpendCodec.decode(bytes + byteArrayOf(1)) }
        val version = bytes.clone(); version[7] = 2; f.fails { PaidSpendCodec.decode(version) }
        f.fails { PaidSpendCodec.encode(r.copy(posts = 6)) }
        f.fails { PaidSpendCodec.encode(r.copy(phase = "RESOLVED")) }
        f.fails { PaidSpendCodec.encode(r.copy(phase = "PREPARED", posts = 1)) }
        f.fails { f.journal.prepare(f.lease, "character", "ember", 1) }
    }

    @Test fun failedPreparationSyncRenameReadbackOrKeyLossNeverGrantsDispatch() {
        for (failure in listOf(TestRecoveryFiles.Failure.SYNC, TestRecoveryFiles.Failure.RENAME,
            TestRecoveryFiles.Failure.READBACK, TestRecoveryFiles.Failure.DISK_FULL)) {
            val f = PaidFixture(); f.files.failure = failure
            f.fails { f.prepare() }
            assertTrue(f.files.phases.none { it == "http" })
            f.files.failure = TestRecoveryFiles.Failure.NONE
            val records = f.create().list(f.lease)
            assertTrue(records.size <= 1)
            if (records.isNotEmpty()) assertEquals(records.first(), f.prepare())
        }
        val f = PaidFixture(); val r = f.prepare(); f.keys.missing = true
        val before = f.files.disk.mapValues { it.value.clone() }
        f.fails { f.journal.read(f.lease, r.request.requestId) }
        assertEquals(before.keys, f.files.disk.keys)
        before.forEach { (k, v) -> assertArrayEquals(v, f.files.disk[k]) }
    }

    @Test fun logoutAndOwnerSwitchCannotAdoptPendingRecordsOrReturnStalePreparation() {
        val f = PaidFixture(); val r = f.prepare(); val lease = f.lease
        f.principal.set(null); f.fails { f.journal.read(lease, r.request.requestId) }
        f.principal.set(RecoveryPrincipal("owner-b", 2, 2))
        assertTrue(f.journal.list(f.lease).isEmpty())
        f.fails("not_found") { f.journal.read(f.lease, r.request.requestId) }
        val other = f.prepare(); assertNotEquals(r.request.requestId, other.request.requestId)
        f.principal.set(RecoveryPrincipal("owner-a", 3, 3)); assertEquals(r, f.prepare())
        val g = PaidFixture(); g.files.duringWrite = { g.principal.set(null) }
        g.fails { g.prepare() }; g.files.duringWrite = null
        g.principal.set(RecoveryPrincipal("owner-a", 2, 2)); assertEquals(1, g.journal.list(g.lease).size)
    }

    @Test fun permitsAreSingleUseBoundToEveryDispatchFieldAndSurviveOnlyMatchingSession() {
        for (wrong in 0..6) {
            val f = PaidFixture(); val g = f.permit(f.prepare())
            f.fails("invalid_permit") {
                f.journal.consume(f.lease, g.ticket, if (wrong == 0) g.record.request.copy(catalogVersion = 2) else g.record.request,
                    if (wrong == 1) "paid_receipt" else "paid_unlock", if (wrong == 2) 2 else 1,
                    if (wrong == 3) 2 else 1, if (wrong == 4) 2 else 1, if (wrong == 5) 2 else 1)
                if (wrong == 6) f.consume(g)
            }
            f.fails("invalid_permit") { f.consume(g) }
            assertEquals(1, f.journal.read(f.lease, g.record.request.requestId).posts)
        }
    }

    @Test fun failedPermitPersistenceAndCrashCannotReuseBudgetOrSkipReceiptLookup() {
        val f = PaidFixture(); val r = f.prepare(); f.files.failure = TestRecoveryFiles.Failure.READBACK
        f.fails { f.permit(r) }; f.files.failure = TestRecoveryFiles.Failure.NONE
        val restarted = f.create(); val after = restarted.read(f.lease, r.request.requestId)
        assertEquals(1, after.posts)
        f.advance(); f.fails("backoff") { f.permit(after, store = restarted) }
        f.advance(); f.fails("submission_blocked") { f.permit(after, store = restarted) }
        assertNotNull(f.permit(after, "paid_receipt", store = restarted))
    }

    @Test fun postRefreshBudgetIsFiveDurableDispatchesAndNeverSix() {
        val f = PaidFixture(); var r = f.prepare()
        for (n in 1..5) {
            val g = f.permit(r, attempt = n.toLong()); f.consume(g, attempt = n.toLong())
            r = g.record; assertEquals(n, r.posts); f.advance()
        }
        f.fails("submission_blocked") { f.permit(r, attempt = 6) }
        val after = f.create().read(f.lease, r.request.requestId)
        assertEquals(5, after.posts); assertEquals("PAUSED", after.phase)
    }

    @Test fun receiptRefreshBudgetIsTenDurableDispatchesAndNeverEleven() {
        val f = PaidFixture(); var r = f.prepare()
        for (n in 1..10) {
            val g = f.permit(r, "paid_receipt", attempt = n.toLong())
            f.consume(g, "paid_receipt", attempt = n.toLong()); r = g.record; f.advance()
        }
        f.fails("submission_blocked") { f.permit(r, "paid_receipt", attempt = 11) }
        assertEquals(10, f.create().read(f.lease, r.request.requestId).lookups)
    }

    @Test fun monotonicBackoffRestartAndAccountSwitchNeverShortenDelay() {
        val f = PaidFixture(); val g = f.permit(f.prepare()); val r = g.record
        val delay = f.journal.waitMillis(f.lease, r); assertTrue(delay in 30_000..36_000)
        f.now += 1000; assertEquals(delay - 1000, f.journal.waitMillis(f.lease, r))
        f.principal.set(null); f.principal.set(RecoveryPrincipal("owner-a", 2, 2))
        assertEquals(delay - 1000, f.journal.waitMillis(f.lease, r))
        assertEquals(delay, f.create().waitMillis(f.lease, r))
        f.fails("backoff") { f.permit(r, "paid_receipt") }
    }

    @Test fun resolvedObservationRetainsCiphertextAndOnlyExplicitPrepareCreatesNewIdentity() {
        val f = PaidFixture(); val g = f.permit(f.prepare()); f.consume(g)
        val r = f.journal.mark(f.lease, g.record.request.requestId, g.record.revision, g.record.request, "RESOLVED", "", "purchased")
        assertEquals("RESOLVED", f.create().read(f.lease, r.request.requestId).phase)
        f.fails { f.journal.mark(f.lease, r.request.requestId, r.revision, r.request, "AMBIGUOUS", "transport", "") }
        assertEquals(1, f.journal.list(f.lease).size)
        assertNotEquals(r.request.requestId, f.prepare().request.requestId)
        assertEquals(2, f.journal.list(f.lease).size)
    }

    @Test fun corruptedInactiveSlotIsPreservedAndNeverSilentlyRolledBack() {
        val f = PaidFixture(); val r = f.prepare(); val g = f.permit(r)
        f.files.disk.values.last()[20] = (f.files.disk.values.last()[20].toInt() xor 1).toByte()
        val before = f.files.disk.mapValues { it.value.clone() }
        f.fails { f.create().read(f.lease, g.record.request.requestId) }
        before.forEach { (k, v) -> assertArrayEquals(v, f.files.disk[k]) }
    }

    @Test fun concurrentPreparationAdmitsOneOriginalIdentity() {
        val f = PaidFixture(); val pool = Executors.newFixedThreadPool(4)
        try {
            val jobs = (1..12).map { pool.submit<PaidSpendSnapshot> { f.prepare() } }
            assertEquals(1, jobs.map { it.get().request.requestId }.toSet().size)
            assertEquals(1, f.journal.list(f.lease).size)
        } finally { pool.shutdownNow() }
    }

    @Test fun receiptAbsenceEnablesOnlyTheSameOriginalPayloadAndNeverAReplacementIdentity() {
        val f = PaidFixture(); val post = f.permit(f.prepare()); f.consume(post)
        var r = f.journal.mark(f.lease, post.record.request.requestId, post.record.revision, post.record.request, "AMBIGUOUS", "transport", "")
        f.advance(); f.fails("submission_blocked") { f.permit(r, call = 2) }
        f.fails("submission_blocked") { f.permit(r, call = 1, attempt = 2) }
        val lookup = f.permit(r, "paid_receipt", call = 2); f.consume(lookup, "paid_receipt", call = 2)
        r = f.journal.mark(f.lease, lookup.record.request.requestId, lookup.record.revision, lookup.record.request, "AMBIGUOUS", "receipt_unknown", "")
        assertEquals(post.record.request, f.prepare().request)
        f.advance(); val retry = f.permit(r, call = 3)
        assertEquals(post.record.request, retry.record.request); assertEquals(2, retry.record.posts)
        f.fails("context_conflict") {
            f.journal.permit(f.lease, r.request.requestId, retry.record.revision, r.request.copy(catalogVersion = 2), "paid_unlock", 4, 1, 1, 1)
        }
    }

    @Test fun oldSessionCapabilityIsBurnedAndReauthenticationCannotShortenItsDeadline() {
        val f = PaidFixture(); val g = f.permit(f.prepare())
        f.principal.set(RecoveryPrincipal("owner-a", 2, 2))
        f.fails("invalid_permit") { f.consume(g) }; f.fails("invalid_permit") { f.consume(g) }
        assertEquals(1, f.journal.read(f.lease, g.record.request.requestId).posts)
        assertTrue(f.journal.waitMillis(f.lease, g.record) >= 30000)
    }

    @Test fun eachNativeBackoffStageHasBoundedPositiveJitterAndNoCallerDeadlineInput() {
        val f = PaidFixture(); var r = f.prepare()
        val bases = longArrayOf(30_000, 120_000, 600_000, 1_800_000)
        for (i in bases.indices) {
            val g = f.permit(r, "paid_receipt", attempt = (i + 1).toLong())
            r = g.record; f.consume(g, "paid_receipt", attempt = (i + 1).toLong())
            val delay = f.journal.waitMillis(f.lease, r)
            assertTrue(delay in bases[i]..(bases[i] + bases[i] / 5)); f.advance()
        }
    }

    @Test fun callerCannotFabricateReceiptAbsenceFromPostOrResetPausedAndResolvedState() {
        val f = PaidFixture(); val g = f.permit(f.prepare()); f.consume(g)
        f.fails("invalid_record") { f.journal.mark(f.lease, g.record.request.requestId, g.record.revision, g.record.request, "AMBIGUOUS", "receipt_unknown", "") }
        val paused = f.journal.mark(f.lease, g.record.request.requestId, g.record.revision, g.record.request, "PAUSED", "storage", "")
        f.fails("invalid_record") { f.journal.mark(f.lease, paused.request.requestId, paused.revision, paused.request, "AMBIGUOUS", "transport", "") }
        assertEquals(1, f.create().read(f.lease, paused.request.requestId).posts)
    }
}
