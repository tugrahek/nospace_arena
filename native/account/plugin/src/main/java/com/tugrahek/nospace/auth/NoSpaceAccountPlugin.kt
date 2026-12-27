package com.tugrahek.nospace.auth

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.view.View
import org.godotengine.godot.Godot
import org.godotengine.godot.plugin.GodotPlugin
import org.godotengine.godot.plugin.SignalInfo
import org.godotengine.godot.plugin.UsedByGodot
import java.util.concurrent.Executors
import java.util.concurrent.Executor
import org.json.JSONObject

/** Production-only v2 plugin; no test transport, fake session or credential logging path. */
class NoSpaceAccountPlugin(godot: Godot) : GodotPlugin(godot) {
    private val main = Handler(Looper.getMainLooper())
    private var binding = 0L
    @Volatile private var paidBinding = 0L
    @Volatile private var alive = false
    override fun getPluginName() = "NoSpaceAccount"
    override fun getPluginSignals() = setOf(SignalInfo("account_event", Long::class.javaObjectType,
        Long::class.javaObjectType, String::class.java, String::class.java, String::class.java),
        SignalInfo("recovery_event", Long::class.javaObjectType, Long::class.javaObjectType, String::class.java, String::class.java),
        SignalInfo("paid_spend_event", Long::class.javaObjectType, Long::class.javaObjectType, String::class.java, String::class.java))

    override fun onMainCreate(activity: Activity?): View? {
        if (activity == null) return null
        alive = true
        val port = Runtime.port ?: FirebaseSessionPort(activity.applicationContext).also { Runtime.port = it }
        val controller = Runtime.controller ?: SessionController(port).also { Runtime.controller = it }
        if (Runtime.recovery == null) {
            val gate = RecoverySessionGate(controller::recoveryPrincipal)
            val stores = AndroidRecoveryStore.create(activity.applicationContext, gate)
            Runtime.recovery = stores.purchase
            Runtime.recoveryController = RecoveryPluginController(Runtime.recovery!!, gate, Runtime.io, Executor { })
            Runtime.paidController = PaidSpendPluginController(stores.paid, gate, Runtime.io)
        }
        port.setActivity(activity)
        binding = controller.attach { event ->
            godot.runOnRenderThread {
                if (alive) emitSignal("account_event", event.request, event.generation, event.kind, event.uid, event.token)
            }
        }
        Runtime.recoveryController?.attach({ event ->
            if (alive) emitSignal("recovery_event", event.request, event.generation, event.kind, JSONObject(event.data).toString())
        }, Executor { command -> godot.runOnRenderThread { command.run() } })
        paidBinding = Runtime.paidController?.attach({ event ->
            if (alive) emitSignal("paid_spend_event", event.request, event.generation, event.kind, JSONObject(event.data).toString())
        }, Executor { command -> godot.runOnRenderThread { command.run() } }) ?: 0L
        return null
    }

    override fun onMainDestroy() {
        alive = false
        if (Runtime.controller?.detach(binding) == true) {
            Runtime.port?.setActivity(null)
            Runtime.recoveryController?.detach()
            Runtime.paidController?.detach()
        }
    }

    /** Reattaches only process-local accepted metadata, without showing credential UI. */
    @UsedByGodot fun initialize(request: Long, generation: Long) = onMain { it.restore(request, generation) }
    /** Background identity never grants native financial recovery authority. */
    @UsedByGodot fun ensureGuest(request: Long, generation: Long) = onMain { it.ensureGuest(request, generation) }
    /** Explicit same-UID link; collisions leave the current identity untouched. */
    @UsedByGodot fun linkGoogle(request: Long, generation: Long) = onMain { it.linkGoogle(request, generation) }
    /** Prepare an existing account without changing the active identity. */
    @UsedByGodot fun prepareRecovery(request: Long, generation: Long) = onMain { it.prepareRecovery(request, generation) }
    /** Settings confirmation selects metadata only; purchase recovery authority remains closed. */
    @UsedByGodot fun confirmRecovery(request: Long, generation: Long) = onMain { it.confirmRecovery(request, generation) }
    @UsedByGodot fun cancelRecovery(request: Long, generation: Long) = onMain { it.cancelRecovery(request, generation) }
    /** Must be invoked by a deliberate user action, never startup. */
    @UsedByGodot fun signIn(request: Long, generation: Long) = onMain { it.signIn(request, generation) }
    /** Advances generation before any asynchronous provider cleanup. */
    @UsedByGodot fun signOut(request: Long, generation: Long) = onMain { it.logout(request, generation) }
    /** Emits only a short-lived Firebase ID token; Google/refresh credentials stay native. */
    @UsedByGodot fun requestIdToken(request: Long, generation: Long, forceRefresh: Boolean) =
        onMain { it.token(request, generation, forceRefresh) }

    /** Identity proof only; financial token and recovery trust remain separate. */
    @UsedByGodot fun requestIdentityIdToken(request: Long, generation: Long) =
        onMain { it.identityToken(request, generation) }

    /** Fixed operations and string array fields; no owner or arbitrary filesystem/configuration arguments. */
    @UsedByGodot fun recovery(request: Long, generation: Long, operation: String, id: String, revision: Long, fields: Array<String>) {
        main.post { if (alive) Runtime.recoveryController?.submit(request, generation, operation, id, revision, fields) }
    }

    /** Paid journal has a separate typed protocol and event namespace. */
    @UsedByGodot fun paidSpend(request: Long, generation: Long, operation: String, id: String, revision: Long, fields: Array<String>) {
        main.post { if (alive) Runtime.paidController?.submit(request, generation, operation, id, revision, fields) }
    }

    /** Capture accepted native lease and payload synchronously, without journal IO or caller UID. */
    @UsedByGodot fun capturePaidSpend(generation: Long, kind: String, item: String, catalog: Long): String =
        if (alive) Runtime.paidController?.capture(generation, kind, item, catalog, paidBinding).orEmpty() else ""

    private fun onMain(action: (SessionController) -> Unit) {
        main.post { if (alive) Runtime.controller?.let(action) }
    }

    private object Runtime {
        // Process-local accepted trust and serialized recovery IO; deployment remains disabled.
        var recovery: PurchaseRecoveryStore? = null
        var recoveryController: RecoveryPluginController? = null
        @Volatile var paidController: PaidSpendPluginController? = null
        val io = Executors.newSingleThreadExecutor { task -> Thread(task, "NoSpaceRecovery").apply { isDaemon = true } }
        var port: FirebaseSessionPort? = null
        var controller: SessionController? = null
    }
}
