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
    fun restoredIdentity(): String? = null
    fun identityLinked(): Boolean = false
    fun persistIdentity(owner: String): Boolean = false
    fun anonymous(completed: (String?) -> Unit) { completed("unavailable") }
    fun linkGoogle(stillCurrent: () -> Boolean, completed: (String?) -> Unit) { completed("unavailable") }
    fun prepareRecovery(stillCurrent: () -> Boolean, completed: (String?, String?) -> Unit) { completed(null, "unavailable") }
    fun confirmRecovery(candidate: String): Boolean = false
    fun cancelRecovery() { }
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
    // Persistent identity is metadata only; it never establishes financial recovery trust.
    private var identityUid: String? = null
    @Volatile private var recoveryTrust: RecoveryPrincipal? = null
    private var mutation: Stamp? = null
    private data class RecoveryChoice(val stamp: Stamp, val owner: String?, val candidate: String)
    private var recoveryChoice: RecoveryChoice? = null
    private var recoveryMutation: Stamp? = null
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
        val retained = identityUid?.takeIf { port.currentUid() == it }
        identityUid = if (!clearing) retained ?: if (mutation == null) port.restoredIdentity() else null else null
        if ((uid == null && identityUid == null) || (mutation != null && identityUid == null) || clearing ||
            (uid != null && port.currentUid() != uid)) {
            uid = null
            identityUid = null
            port.signOut()
        }
        publishRecoveryTrust()
        event(request, if (identityUid == null) "initialized" else identityKind())
    }

    /** Background identity shares the mutation lane but cannot authorize tokens or recovery. */
    fun ensureGuest(request: Long, expectedGeneration: Long) {
        if (!accept(request, expectedGeneration)) return
        if (mutation != null || clearing) { event(request, "busy"); return }
        if (uid != null) { event(request, "identity_unavailable"); return }
        if (identityUid != null && port.currentUid() == identityUid) { event(request, identityKind()); return }
        val stamp = Stamp(epoch, generation, request)
        mutation = stamp
        port.anonymous { failure -> finishGuest(stamp, failure) }
    }

    private fun finishGuest(stamp: Stamp, failure: String?) {
        if (mutation != stamp) return
        mutation = null
        if (!current(stamp)) { port.signOut(); return }
        if (failure != null) { event(stamp.request, failure); return }
        val owner = port.currentUid()
        if (owner.isNullOrBlank() || !port.persistIdentity(owner)) {
            event(stamp.request, "storage_unavailable"); return
        }
        identityUid = owner
        event(stamp.request, identityKind())
    }

    /** Link only the accepted identity. A collision never signs in to another account. */
    fun linkGoogle(request: Long, nextGeneration: Long) {
        if (!initialized || request <= 0 || nextGeneration <= generation) return
        generation = nextGeneration
        invalidate()
        if (mutation != null || clearing) { event(request, "busy"); return }
        val owner = identityUid
        if (owner == null || port.currentUid() != owner) { event(request, "identity_unavailable"); return }
        if (port.identityLinked()) { event(request, "linked_ready"); return }
        val stamp = Stamp(epoch, generation, request)
        mutation = stamp
        port.linkGoogle({ current(stamp) && mutation == stamp && port.currentUid() == owner }) { failure ->
            finishLink(stamp, owner, failure)
        }
    }

    private fun finishLink(stamp: Stamp, owner: String, failure: String?) {
        if (mutation != stamp) return
        mutation = null
        if (!current(stamp)) return
        if (port.currentUid() != owner) {
            identityUid = null
            event(stamp.request, "identity_unavailable"); return
        }
        event(stamp.request, failure ?: if (port.identityLinked()) "linked_ready" else "link_failed")
    }

    private fun identityKind() = if (port.identityLinked()) "linked_ready" else "guest_ready"

    /** Authenticate an inactive candidate without replacing the guest or granting financial trust. */
    fun prepareRecovery(request: Long, nextGeneration: Long) {
        if (!initialized || request <= 0 || nextGeneration <= generation) return
        generation = nextGeneration
        invalidate()
        if (!port.configured) { event(request, "unavailable"); return }
        if (mutation != null || clearing) { event(request, "busy"); return }
        val owner = identityUid
        if (uid != null || port.currentUid() != owner || port.identityLinked()) { event(request, "identity_unavailable"); return }
        val stamp = Stamp(epoch, generation, request)
        mutation = stamp
        recoveryMutation = stamp
        port.prepareRecovery({ current(stamp) && mutation == stamp && port.currentUid() == owner }) { candidate, failure ->
            finishRecovery(stamp, owner, candidate, failure)
        }
    }

    private fun finishRecovery(stamp: Stamp, owner: String?, candidate: String?, failure: String?) {
        if (mutation != stamp) return
        mutation = null
        recoveryMutation = null
        if (!current(stamp)) { port.cancelRecovery(); return }
        if (failure != null || candidate.isNullOrBlank() || port.currentUid() != owner || candidate == owner) {
            port.cancelRecovery()
            event(stamp.request, failure ?: "recovery_failed"); return
        }
        recoveryChoice = RecoveryChoice(stamp, owner, candidate)
        sink?.invoke(AccountEvent(stamp.request, generation, "recovery_prepared", candidate))
    }

    /** A fresh explicit confirmation alone may select the prepared identity; no wallet/journal IO occurs. */
    fun confirmRecovery(request: Long, nextGeneration: Long) {
        if (!initialized || request <= 0 || nextGeneration <= generation) return
        val choice = recoveryChoice
        val valid = choice != null && current(choice.stamp) && port.currentUid() == choice.owner && uid == null
        recoveryChoice = null
        generation = nextGeneration
        invalidate()
        if (!valid || mutation != null || clearing) { port.cancelRecovery(); event(request, "recovery_failed"); return }
        val stored = try { port.confirmRecovery(choice!!.candidate) } catch (_: Exception) { false }
        if (!stored) { port.cancelRecovery(); event(request, "storage_unavailable"); return }
        identityUid = choice!!.candidate
        event(request, "recovered_ready")
    }

    /** Cancellation invalidates callbacks; an outstanding SDK mutation must still drain before reuse. */
    fun cancelRecovery(request: Long, nextGeneration: Long) {
        if (!initialized || request <= 0 || nextGeneration <= generation) return
        if (recoveryChoice == null && recoveryMutation == null) return
        generation = nextGeneration
        invalidate()
        port.cancelRecovery()
        event(request, "cancelled")
    }

    /** Explicit user action only. A second flow cannot overlap an old uncancellable mutation. */
    fun signIn(request: Long, expectedGeneration: Long) {
        if (!accept(request, expectedGeneration)) return
        if (mutation != null || clearing) { event(request, "busy"); return }
        if (identityUid != null) { event(request, "already_signed_in"); return }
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
        identityUid = null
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

    /** Linked metadata authorizes only identity proof, never financial/recovery session access. */
    fun identityToken(request: Long, expectedGeneration: Long) {
        if (!accept(request, expectedGeneration)) return
        val owner = identityUid
        if (owner == null || !port.identityLinked() || mutation != null || clearing || port.currentUid() != owner) {
            event(request, "not_signed_in"); return
        }
        val stamp = Stamp(epoch, generation, request)
        if (!tokens.add(stamp)) return
        port.idToken(false) { value, failure ->
            if (!tokens.remove(stamp) || !current(stamp) || identityUid != owner ||
                !port.identityLinked() || port.currentUid() != owner) return@idToken
            if (failure != null || value.isNullOrBlank()) { event(request, "token_unavailable"); return@idToken }
            sink?.invoke(AccountEvent(request, generation, "identity_token_received", owner, value))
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
    private fun event(request: Long, kind: String) {
        sink?.invoke(AccountEvent(request, generation, kind, (identityUid ?: uid).orEmpty()))
    }

    private fun invalidate() {
        recoveryTrust = null
        epoch++
        tokens.clear()
        if (recoveryChoice != null) { recoveryChoice = null; port.cancelRecovery() }
        if (mutation != null && identityUid == null) port.allowRestoration(false)
        port.cancelCredentialRequest()
    }
}
