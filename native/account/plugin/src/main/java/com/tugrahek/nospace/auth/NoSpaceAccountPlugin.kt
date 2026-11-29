package com.tugrahek.nospace.auth

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.view.View
import org.godotengine.godot.Godot
import org.godotengine.godot.plugin.GodotPlugin
import org.godotengine.godot.plugin.SignalInfo
import org.godotengine.godot.plugin.UsedByGodot

/** Production-only v2 plugin; no test transport, fake session or credential logging path. */
class NoSpaceAccountPlugin(godot: Godot) : GodotPlugin(godot) {
    private val main = Handler(Looper.getMainLooper())
    private var binding = 0L
    @Volatile private var alive = false
    override fun getPluginName() = "NoSpaceAccount"
    override fun getPluginSignals() = setOf(SignalInfo("account_event", Long::class.javaObjectType,
        Long::class.javaObjectType, String::class.java, String::class.java, String::class.java))

    override fun onMainCreate(activity: Activity?): View? {
        if (activity == null) return null
        alive = true
        val port = Runtime.port ?: FirebaseSessionPort(activity.applicationContext).also { Runtime.port = it }
        val controller = Runtime.controller ?: SessionController(port).also { Runtime.controller = it }
        if (Runtime.recovery == null) {
            Runtime.recovery = AndroidRecoveryStore.create(activity.applicationContext,
                RecoverySessionGate(controller::recoveryPrincipal))
        }
        port.setActivity(activity)
        binding = controller.attach { event ->
            godot.runOnRenderThread {
                if (alive) emitSignal("account_event", event.request, event.generation, event.kind, event.uid, event.token)
            }
        }
        return null
    }

    override fun onMainDestroy() {
        alive = false
        if (Runtime.controller?.detach(binding) == true) Runtime.port?.setActivity(null)
    }

    /** Reattaches only process-local accepted metadata, without showing credential UI. */
    @UsedByGodot fun initialize(request: Long, generation: Long) = onMain { it.restore(request, generation) }
    /** Must be invoked by a deliberate user action, never startup. */
    @UsedByGodot fun signIn(request: Long, generation: Long) = onMain { it.signIn(request, generation) }
    /** Advances generation before any asynchronous provider cleanup. */
    @UsedByGodot fun signOut(request: Long, generation: Long) = onMain { it.logout(request, generation) }
    /** Emits only a short-lived Firebase ID token; Google/refresh credentials stay native. */
    @UsedByGodot fun requestIdToken(request: Long, generation: Long, forceRefresh: Boolean) =
        onMain { it.token(request, generation, forceRefresh) }

    private fun onMain(action: (SessionController) -> Unit) {
        main.post { if (alive) Runtime.controller?.let(action) }
    }

    private object Runtime {
        // Native-only, disabled deployment namespace. No JNI store API or Billing/coordinator wiring yet.
        var recovery: PurchaseRecoveryStore? = null
        var port: FirebaseSessionPort? = null
        var controller: SessionController? = null
    }
}
