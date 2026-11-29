package com.tugrahek.nospace.auth

/** Native-only accepted trust. Never constructed from engine-provided account metadata. */
internal data class RecoveryPrincipal(val owner: String, val generation: Long, val epoch: Long)

/** A lease is process-local and loses read/write authority on every native session fence. */
internal class RecoverySessionGate(private val accepted: () -> RecoveryPrincipal?) {
    class Lease internal constructor(internal val principal: RecoveryPrincipal) {
        override fun toString() = "RecoveryLease"
    }

    fun acquire(): Lease = Lease(current() ?: throw RecoveryFailure("not_authenticated"))
    fun check(lease: Lease) {
        if (current() != lease.principal) throw RecoveryFailure("stale_session")
    }
    private fun current(): RecoveryPrincipal? = try { accepted() }
    catch (_: Exception) { throw RecoveryFailure("session_unavailable") }
}

/** Sanitized failure only; underlying exceptions, paths, tokens and account IDs are discarded. */
internal class RecoveryFailure(val code: String) : RuntimeException(code, null, false, false)
