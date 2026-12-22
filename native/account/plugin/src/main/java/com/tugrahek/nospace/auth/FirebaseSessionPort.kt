package com.tugrahek.nospace.auth

import android.app.Activity
import android.content.Context
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import androidx.credentials.ClearCredentialStateRequest
import androidx.credentials.CredentialManager
import androidx.credentials.CredentialManagerCallback
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import androidx.credentials.GetCredentialResponse
import androidx.credentials.exceptions.ClearCredentialException
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.NoCredentialException
import com.google.android.libraries.identity.googleid.GetGoogleIdOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseAuthException
import com.google.firebase.auth.GoogleAuthProvider
import java.lang.ref.WeakReference
import java.util.concurrent.Executor

/** Real SDK adapter only. Keeps application context; Activity references are weak and cancellable. */
internal class FirebaseSessionPort(private val context: Context) : SessionPort {
    private val handler = Handler(Looper.getMainLooper())
    private val executor = Executor { handler.post(it) }
    private val journal = context.getSharedPreferences("nospace_account_fence", Context.MODE_PRIVATE)
    private val manager = CredentialManager.create(context)
    private var activity = WeakReference<Activity>(null)
    private var cancellation: CancellationSignal? = null
    private val webClientId = resource("nospace_web_client_id")
    private val primary = initializeAuth()
    private val recovery = FirebaseIdentityRecovery(context, journal, primary, executor)
    private val auth: FirebaseAuth? get() = recovery.active()
    override val configured: Boolean get() = auth != null

    /** No Activity is retained after the engine detaches. */
    fun setActivity(value: Activity?) { activity = WeakReference(value) }
    override fun currentUid(): String? = auth?.currentUser?.takeIf { user ->
        user.isAnonymous || user.providerData.any { it.providerId == GoogleAuthProvider.PROVIDER_ID }
    }?.uid
    override fun identityLinked(): Boolean = auth?.currentUser?.providerData?.any {
        it.providerId == GoogleAuthProvider.PROVIDER_ID
    } == true

    /** A durable owner marker restores metadata only, never financial session authority. */
    override fun restoredIdentity(): String? = try {
        currentUid()?.takeIf { journal.getBoolean("restore_allowed", false) &&
            journal.getString("identity_owner", null) == it }
    } catch (_: Exception) { null }

    override fun persistIdentity(owner: String): Boolean = try {
        journal.edit().putString("identity_owner", owner).putBoolean("restore_allowed", true).commit()
    } catch (_: Exception) { false }

    override fun anonymous(completed: (String?) -> Unit) {
        val session = auth ?: run { completed("unavailable"); return }
        if (currentUid() != null) { completed(null); return }
        try {
            session.signInAnonymously().addOnCompleteListener(executor) {
                completed(if (it.isSuccessful) null else "identity_unavailable")
            }
        } catch (_: Exception) { completed("identity_unavailable") }
    }
    // Legacy journal writes remain conservative checks, never a cold-start trust source.
    override fun allowRestoration(allowed: Boolean): Boolean = try {
        journal.edit().putBoolean("restore_allowed", allowed).commit()
    } catch (_: Exception) { false }

    override fun signIn(stillCurrent: () -> Boolean, completed: (String?) -> Unit) {
        requestGoogle(false, stillCurrent, completed)
    }

    override fun linkGoogle(stillCurrent: () -> Boolean, completed: (String?) -> Unit) {
        requestGoogle(true, stillCurrent, completed)
    }

    override fun prepareRecovery(stillCurrent: () -> Boolean, completed: (String?, String?) -> Unit) {
        requestGoogle(false, stillCurrent, { completed(null, it) }) { credential ->
            recovery.prepare(credential, stillCurrent, completed)
        }
    }

    override fun confirmRecovery(candidate: String): Boolean = recovery.confirm(candidate)
    override fun cancelRecovery() = recovery.cancel()

    private fun requestGoogle(link: Boolean, stillCurrent: () -> Boolean, completed: (String?) -> Unit,
        recoveredCredential: ((com.google.firebase.auth.AuthCredential) -> Unit)? = null) {
        val owner = activity.get()
        if (!webClientId.endsWith(".apps.googleusercontent.com")) { completed("provider_unavailable"); return }
        if (auth == null || owner == null || owner.isDestroyed || owner.isFinishing) {
            completed("activity_unavailable"); return
        }
        val signal = CancellationSignal()
        cancellation = signal
        val option = GetGoogleIdOption.Builder().setServerClientId(webClientId)
            .setFilterByAuthorizedAccounts(false).setAutoSelectEnabled(false).build()
        val request = GetCredentialRequest.Builder().addCredentialOption(option).build()
        try {
            manager.getCredentialAsync(owner, request, signal, executor,
                object : CredentialManagerCallback<GetCredentialResponse, GetCredentialException> {
                    override fun onResult(result: GetCredentialResponse) {
                        if (cancellation === signal) cancellation = null
                        if (!stillCurrent()) { completed("cancelled"); return }
                        exchangeCredential(result, link, stillCurrent, completed, recoveredCredential)
                    }
                    override fun onError(error: GetCredentialException) {
                        if (cancellation === signal) cancellation = null
                        completed(when (error) {
                            is GetCredentialCancellationException -> "cancelled"
                            is NoCredentialException -> "provider_unavailable"
                            else -> "sign_in_unavailable"
                        })
                    }
                })
        } catch (_: Exception) { cancellation = null; completed("sign_in_unavailable") }
    }

    private fun exchangeCredential(result: GetCredentialResponse, link: Boolean, stillCurrent: () -> Boolean,
        completed: (String?) -> Unit, recoveredCredential: ((com.google.firebase.auth.AuthCredential) -> Unit)? = null) {
        try {
            val value = result.credential
            if (value !is CustomCredential || value.type != GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL) {
                completed("unsupported_credential"); return
            }
            val google = GoogleIdTokenCredential.createFrom(value.data)
            if (!stillCurrent()) { completed("cancelled"); return }
            // Google token remains here; Firebase owns refresh credentials and persistence.
            val credential = GoogleAuthProvider.getCredential(google.idToken, null)
            if (recoveredCredential != null) { recoveredCredential(credential); return }
            val session = auth!!
            val user = session.currentUser
            val task = if (link) {
                if (user == null) { completed("identity_unavailable"); return }
                user.linkWithCredential(credential)
            } else session.signInWithCredential(credential)
            task.addOnCompleteListener(executor) {
                val code = (it.exception as? FirebaseAuthException)?.errorCode
                completed(when {
                    it.isSuccessful -> null
                    link && code in setOf("ERROR_CREDENTIAL_ALREADY_IN_USE", "ERROR_ACCOUNT_EXISTS_WITH_DIFFERENT_CREDENTIAL",
                        "ERROR_EMAIL_ALREADY_IN_USE") -> "account_conflict"
                    else -> if (link) "link_failed" else "sign_in_failed"
                })
            }
        } catch (_: Exception) { completed("sign_in_failed") }
    }

    override fun cancelCredentialRequest() { cancellation?.cancel(); cancellation = null }
    override fun signOut() { auth?.signOut() }
    override fun clearCredentials(completed: (Boolean) -> Unit) {
        try {
            manager.clearCredentialStateAsync(ClearCredentialStateRequest(), null, executor,
                object : CredentialManagerCallback<Void?, ClearCredentialException> {
                    override fun onResult(result: Void?) { completed(true) }
                    override fun onError(error: ClearCredentialException) { completed(false) }
                })
        } catch (_: Exception) { completed(false) }
    }

    override fun idToken(forceRefresh: Boolean, completed: (String?, String?) -> Unit) {
        val user = auth?.currentUser
        if (user == null) { completed(null, "not_signed_in"); return }
        try {
            user.getIdToken(forceRefresh).addOnCompleteListener(executor) {
                completed(if (it.isSuccessful) it.result?.token else null, if (it.isSuccessful) null else "token_unavailable")
            }
        } catch (_: Exception) { completed(null, "token_unavailable") }
    }

    private fun resource(name: String): String {
        val id = context.resources.getIdentifier(name, "string", context.packageName)
        return if (id == 0) "" else context.getString(id)
    }

    private fun initializeAuth(): FirebaseAuth? {
        val project = resource("nospace_firebase_project_id")
        val appId = resource("nospace_firebase_app_id")
        val apiKey = resource("nospace_firebase_api_key")
        if (project.isBlank() || appId.isBlank() || apiKey.isBlank()) return null
        return try {
            val options = FirebaseOptions.Builder().setProjectId(project).setApplicationId(appId).setApiKey(apiKey).build()
            val app = FirebaseApp.getApps(context).find { it.name == APP_NAME } ?:
                FirebaseApp.initializeApp(context, options, APP_NAME)
            if (app.options != options) null else FirebaseAuth.getInstance(app)
        } catch (_: Exception) { null }
    }

    private companion object { const val APP_NAME = "NoSpaceAccount" }
}
