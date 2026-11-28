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
    private val auth: FirebaseAuth? = initializeAuth()
    override val configured: Boolean get() = auth != null

    /** No Activity is retained after the engine detaches. */
    fun setActivity(value: Activity?) { activity = WeakReference(value) }
    override fun currentUid(): String? = auth?.currentUser?.takeIf { user ->
        user.providerData.any { it.providerId == GoogleAuthProvider.PROVIDER_ID }
    }?.uid
    // Legacy journal writes remain conservative checks, never a cold-start trust source.
    override fun allowRestoration(allowed: Boolean): Boolean = try {
        journal.edit().putBoolean("restore_allowed", allowed).commit()
    } catch (_: Exception) { false }

    override fun signIn(stillCurrent: () -> Boolean, completed: (String?) -> Unit) {
        val owner = activity.get()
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
                        exchangeCredential(result, stillCurrent, completed)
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

    private fun exchangeCredential(result: GetCredentialResponse, stillCurrent: () -> Boolean,
        completed: (String?) -> Unit) {
        try {
            val value = result.credential
            if (value !is CustomCredential || value.type != GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL) {
                completed("unsupported_credential"); return
            }
            val google = GoogleIdTokenCredential.createFrom(value.data)
            if (!stillCurrent()) { completed("cancelled"); return }
            // Google token remains here; Firebase owns refresh credentials and persistence.
            val credential = GoogleAuthProvider.getCredential(google.idToken, null)
            auth!!.signInWithCredential(credential).addOnCompleteListener(executor) {
                completed(if (it.isSuccessful) null else "sign_in_failed")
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
        if (project.isBlank() || appId.isBlank() || apiKey.isBlank() ||
            !webClientId.endsWith(".apps.googleusercontent.com")) return null
        return try {
            val options = FirebaseOptions.Builder().setProjectId(project).setApplicationId(appId).setApiKey(apiKey).build()
            val app = FirebaseApp.getApps(context).find { it.name == APP_NAME } ?:
                FirebaseApp.initializeApp(context, options, APP_NAME)
            if (app.options != options) null else FirebaseAuth.getInstance(app)
        } catch (_: Exception) { null }
    }

    private companion object { const val APP_NAME = "NoSpaceAccount" }
}
