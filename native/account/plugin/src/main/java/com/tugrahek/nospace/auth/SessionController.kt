package com.tugrahek.nospace.auth

/** Only sanitized codes cross this port. SDK credentials never enter the engine. */
internal interface SessionPort {
    val configured: Boolean
    fun currentUid(): String?
    fun allowRestoration(allowed: Boolean): Boolean
    fun signIn(stillCurrent: () -> Boolean, completed: (String?) -> Unit)
    fun cancelCredentialRequest()
    fun signOut()
    fun clearCredentials(completed: (Boolean) -> Unit)
    fun idToken(forceRefresh: Boolean, completed: (String?, String?) -> Unit)
}

internal class AccountEvent(val request: Long, val generation: Long, val kind: String,
    val uid: String = "", val token: String = "") {
    override fun toString() = "AccountEvent($kind)"
}

/** Main-thread confined process-wide lane. Non-cancellable Firebase mutations drain before reuse. */
internal class SessionController(private val port: SessionPort) {
    private data class Stamp(val epoch: Long, val generation: Long, val request: Long)
    private var sink: ((AccountEvent) -> Unit)? = null
    private var epoch = 0L
    private var attachment = 0L
    private var generation = 0L
    private var initialized = false
    // Volatile trust: only an accepted explicit sign-in in this process may set this UID.
    private var uid: String? = null
    @Volatile private var recoveryTrust: RecoveryPrincipal? = null
    private var mutation: Stamp? = null
    private var pendingClears = 0
    private val clearing: Boolean get() = pendingClears > 0
    private val tokens = mutableSetOf<Stamp>()

    /** Engine recreation replaces only the sink; it cannot reset the outstanding SDK lane. */
    fun attach(listener: (AccountEvent) -> Unit): Long {
        invalidate()
        sink = listener
        generation = 0
        initialized = false
        return ++attachment
    }

    /** Old Activity destruction cannot detach a newly attached engine. */
    fun detach(binding: Long): Boolean {
        if (binding != attachment) return false
        invalidate()
        sink = null
        return true
    }

    /** Reattach a process-local accepted session; never restore trust from SDK/journal disk state. */
    fun restore(request: Long, nextGeneration: Long) {
        if (initialized || nextGeneration <= 0 || request <= 0) return
        generation = nextGeneration
        initialized = true
        if (!port.configured) { event(request, "unavailable"); return }
        if (uid == null || mutation != null || clearing || port.currentUid() != uid) {
            uid = null
            port.signOut()
        }
        publishRecoveryTrust()
        event(request, "initialized")
    }

    /** Explicit user action only. A second flow cannot overlap an old uncancellable mutation. */
    fun signIn(request: Long, expectedGeneration: Long) {
        if (!accept(request, expectedGeneration)) return
        if (mutation != null || clearing) { event(request, "busy"); return }
        if (uid != null) { event(request, "already_signed_in"); return }
        if (!port.allowRestoration(false)) { event(request, "storage_unavailable"); return }
        val stamp = Stamp(epoch, generation, request)
        mutation = stamp
        port.signIn({ current(stamp) && mutation == stamp }) { failure ->
            if (mutation != stamp) return@signIn
            mutation = null
            if (!current(stamp)) { port.signOut(); return@signIn }
            if (failure != null) { port.signOut(); event(request, failure); return@signIn }
            val candidate = port.currentUid()
            if (candidate.isNullOrBlank() || !port.allowRestoration(true)) {
                port.signOut(); event(request, "session_unavailable"); return@signIn
            }
            uid = candidate
            publishRecoveryTrust()
            event(request, "signed_in")
        }
    }

    /** Invalidate process-local trust; safety never depends on journal or SDK cleanup durability. */
    fun logout(request: Long, nextGeneration: Long) {
        if (request <= 0 || nextGeneration <= generation) return
        recoveryTrust = null
        generation = nextGeneration
        val journalOk = port.allowRestoration(false)
        invalidate()
        uid = null
        port.signOut()
        if (!port.configured) { event(request, "logged_out"); return }
        pendingClears++
        val stamp = Stamp(epoch, generation, request)
        port.clearCredentials { success ->
            pendingClears--
            if (current(stamp)) event(request, if (success && journalOk) "logged_out" else "credential_clear_failed")
        }
    }

    /** UID and request/epoch fences discard tokens obtained for a previous session. */
    fun token(request: Long, expectedGeneration: Long, forceRefresh: Boolean) {
        if (!accept(request, expectedGeneration)) return
        val owner = uid
        if (owner == null || mutation != null || clearing) { event(request, "not_signed_in"); return }
        val stamp = Stamp(epoch, generation, request)
        if (!tokens.add(stamp)) return
        port.idToken(forceRefresh) { value, failure ->
            if (!tokens.remove(stamp) || !current(stamp) || uid != owner || port.currentUid() != owner) return@idToken
            if (failure != null || value.isNullOrBlank()) { event(request, "token_unavailable"); return@idToken }
            sink?.invoke(AccountEvent(request, generation, "token_received", owner, value))
        }
    }

    private fun accept(request: Long, expectedGeneration: Long): Boolean {
        if (request <= 0 || expectedGeneration != generation || !initialized) return false
        if (!port.configured) { event(request, "unavailable"); return false }
        return true
    }

    private fun current(stamp: Stamp) = stamp.epoch == epoch && stamp.generation == generation && sink != null
    /** Background storage reads only this volatile accepted stamp, never SDK cached identity alone. */
    fun recoveryPrincipal(): RecoveryPrincipal? = recoveryTrust?.takeIf { port.currentUid() == it.owner }

    private fun publishRecoveryTrust() {
        recoveryTrust = uid?.takeIf { initialized && sink != null && mutation == null && !clearing }
            ?.let { RecoveryPrincipal(it, generation, epoch) }
    }
    private fun event(request: Long, kind: String) { sink?.invoke(AccountEvent(request, generation, kind, uid.orEmpty())) }

    private fun invalidate() {
        recoveryTrust = null
        epoch++
        tokens.clear()
        if (mutation != null) port.allowRestoration(false)
        port.cancelCredentialRequest()
    }
}
