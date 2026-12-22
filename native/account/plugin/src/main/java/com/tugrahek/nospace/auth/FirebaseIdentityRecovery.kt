package com.tugrahek.nospace.auth

import android.content.Context
import android.content.SharedPreferences
import com.google.firebase.FirebaseApp
import com.google.firebase.auth.AuthCredential
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseAuthException
import com.google.firebase.auth.GoogleAuthProvider
import java.util.concurrent.Executor

/** An inactive SDK slot authenticates a candidate; only a confirmed durable selection changes metadata. */
internal class FirebaseIdentityRecovery(private val context: Context, private val journal: SharedPreferences,
    private val primary: FirebaseAuth?, private val executor: Executor) {
    private data class Choice(val slot: Int, val uid: String)
    private var secondary: FirebaseAuth? = null
    private var selected = try { journal.getInt("identity_slot", 0) } catch (_: Exception) { 0 }
    private var serial = 0L
    private var choice: Choice? = null

    fun active(): FirebaseAuth? = slot(selected)

    private fun slot(index: Int): FirebaseAuth? {
        if (index == 0) return primary
        if (index != 1) return null
        val base = primary ?: return null
        return try {
            secondary ?: run {
                val app = FirebaseApp.getApps(context).find { it.name == APP_NAME }
                    ?: FirebaseApp.initializeApp(context, base.app.options, APP_NAME)
                if (app.options != base.app.options) null else FirebaseAuth.getInstance(app).also { secondary = it }
            }
        } catch (_: Exception) { null }
    }

    /** Google/Firebase credentials stay native. A newly registered Firebase identity is not recovery. */
    fun prepare(credential: AuthCredential, stillCurrent: () -> Boolean, completed: (String?, String?) -> Unit) {
        val targetSlot = 1 - selected
        val target = slot(targetSlot) ?: run { completed(null, "identity_unavailable"); return }
        val stamp = ++serial
        choice = null
        try {
            target.signInWithCredential(credential).addOnCompleteListener(executor) { task ->
                if (stamp != serial || !stillCurrent()) {
                    if (target !== active()) target.signOut()
                    completed(null, "cancelled"); return@addOnCompleteListener
                }
                val user = task.resultIfSuccessful()?.user
                val existing = task.resultIfSuccessful()?.additionalUserInfo?.isNewUser == false
                if (!task.isSuccessful || !existing || user == null || user.isAnonymous ||
                    user.providerData.none { it.providerId == GoogleAuthProvider.PROVIDER_ID }) {
                    target.signOut()
                    val code = (task.exception as? FirebaseAuthException)?.errorCode
                    completed(null, if (task.isSuccessful) "recovery_not_found" else failure(code)); return@addOnCompleteListener
                }
                choice = Choice(targetSlot, user.uid)
                completed(user.uid, null)
            }
        } catch (_: Exception) { target.signOut(); completed(null, "recovery_failed") }
    }

    /** One preferences commit selects the SDK slot and owner; the previous guest SDK slot is retained. */
    fun confirm(expected: String): Boolean {
        val candidate = choice ?: return false
        val user = slot(candidate.slot)?.currentUser ?: return false
        if (candidate.uid != expected || user.uid != expected || user.isAnonymous ||
            user.providerData.none { it.providerId == GoogleAuthProvider.PROVIDER_ID }) return false
        val oldOwner = journal.getString("identity_owner", null)
        val oldAllowed = journal.getBoolean("restore_allowed", false)
        val stored = try { journal.edit().putInt("identity_slot", candidate.slot).putString("identity_owner", expected)
            .putBoolean("restore_allowed", true).commit() } catch (_: Exception) { false }
        if (!stored) {
            // SharedPreferences can change its in-memory view even when a disk write fails.
            try { journal.edit().putInt("identity_slot", selected).putString("identity_owner", oldOwner)
                .putBoolean("restore_allowed", oldAllowed).commit() } catch (_: Exception) { }
            return false
        }
        selected = candidate.slot
        choice = null
        serial++
        return true
    }

    /** Never clears the active slot, guest saves, purchase journals or an accepted financial owner. */
    fun cancel() {
        serial++
        choice?.let { if (it.slot != selected) slot(it.slot)?.signOut() }
        choice = null
    }

    private fun failure(code: String?): String = if (code in setOf("ERROR_CREDENTIAL_ALREADY_IN_USE",
        "ERROR_ACCOUNT_EXISTS_WITH_DIFFERENT_CREDENTIAL", "ERROR_EMAIL_ALREADY_IN_USE")) "account_conflict" else "recovery_failed"

    private fun com.google.android.gms.tasks.Task<com.google.firebase.auth.AuthResult>.resultIfSuccessful() =
        if (isSuccessful) result else null

    private companion object { const val APP_NAME = "NoSpaceExistingAccount" }
}
