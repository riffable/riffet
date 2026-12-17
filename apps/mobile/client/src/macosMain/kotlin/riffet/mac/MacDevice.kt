package riffet.mac

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import platform.Foundation.NSData
import riffet.contracts.DeviceCall
import riffet.contracts.DeviceCallOutcome
import riffet.contracts.DeviceCapability
import riffet.contracts.DeviceErrorCode
import riffet.contracts.DeviceFileUpload
import riffet.contracts.DeviceLease
import riffet.contracts.FILE_BUDGET_INLINE_ATTACHMENT_BYTES
import riffet.shared.AppLog
import riffet.shared.DeviceCallJournal
import riffet.shared.DeviceChannel
import riffet.shared.DeviceControl
import riffet.shared.DeviceExecutor
import riffet.shared.DeviceGate
import riffet.shared.DeviceLeaseScheduler
import riffet.shared.ForegroundAppearance
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.shared.createAppPreferences
import riffet.shared.deviceIdOf
import riffet.shared.reportDevice
import riffet.shared.uploadDeviceCallFile
import kotlin.io.encoding.Base64
import kotlin.io.encoding.ExperimentalEncodingApi

/*
 * The Mac as a device (docs/DEVICES.md「实现（Mac，T0）」). The app implements [MacDeviceActions] in
 * Swift; [MacDevice] decides when a call may reach it. Swift never sees a protocol envelope: it gets the
 * call's few typed arguments and answers through one [MacActionReply].
 */

/** One window as `window.capture` lists it; sizes are in points. */
class MacWindow(val id: Long, val app: String, val title: String, val width: Int, val height: Int, val onScreen: Boolean)

internal sealed interface MacOutcome {
    data object Done : MacOutcome
    data class Text(val value: String?) : MacOutcome
    data class Windows(val list: List<MacWindow>) : MacOutcome
    class Image(val bytes: NSData, val mimeType: String, val width: Int, val height: Int, val rung: Int) : MacOutcome
    data class Screen(val read: MacScreenRead) : MacOutcome
    data class Apps(val list: List<MacInstalledApp>) : MacOutcome
    data class Launched(val result: MacAppLaunchResult) : MacOutcome
    data class Confirmed(val approved: Boolean) : MacOutcome
    data class Error(val code: String, val message: String) : MacOutcome
    data class Failed(val message: String) : MacOutcome
}

/** The one answer to one action. Swift calls exactly one method, once; later calls are ignored. */
class MacActionReply internal constructor() {
    internal val outcome = CompletableDeferred<MacOutcome>()

    fun done() { outcome.complete(MacOutcome.Done) }
    fun text(value: String?) { outcome.complete(MacOutcome.Text(value)) }
    fun windows(list: List<MacWindow>) { outcome.complete(MacOutcome.Windows(list)) }
    fun image(bytes: NSData, mimeType: String, width: Int, height: Int, rung: Int) {
        outcome.complete(MacOutcome.Image(bytes, mimeType, width, height, rung))
    }
    fun screen(read: MacScreenRead) { outcome.complete(MacOutcome.Screen(read)) }
    fun apps(list: List<MacInstalledApp>) { outcome.complete(MacOutcome.Apps(list)) }
    fun launched(result: MacAppLaunchResult) { outcome.complete(MacOutcome.Launched(result)) }
    fun confirmed(approved: Boolean) { outcome.complete(MacOutcome.Confirmed(approved)) }

    /** Could not, or does not do this (`DEVICE_FAILED`); [message] tells the agent which. */
    fun failed(message: String) { outcome.complete(MacOutcome.Failed(message)) }

    /** Structured device error (`DEVICE_*` code, e.g. `DEVICE_CAPABILITY_MISSING`, `DEVICE_DENIED`). */
    fun failedWithCode(code: String, message: String) { outcome.complete(MacOutcome.Error(code, message)) }
}

/**
 * What the Mac does for the agent, implemented in Swift without `suspend` (like [SecretStore]). Each
 * method starts the work and returns; it answers through [MacActionReply], on any thread. [cancel] stops
 * the work for a call the server withdrew or whose deadline passed; a reply after that is ignored.
 */
interface MacDeviceActions {
    /** Device capability ids usable now: permission granted, preference on. Ignores the control switch. */
    fun capabilities(): List<String>

    /** Whether macOS Accessibility permission (`AXIsProcessTrusted()`) is currently granted. */
    fun accessibilityGranted(): Boolean

    /** Whether the Mac's screen is currently locked (`CGSSessionScreenIsLocked`). */
    fun screenLocked(): Boolean

    fun notify(callId: String, sessionId: String, title: String?, body: String, reply: MacActionReply)
    fun clipboardRead(callId: String, reply: MacActionReply)
    fun clipboardWrite(callId: String, text: String, reply: MacActionReply)
    fun openUrl(callId: String, url: String, reply: MacActionReply)
    fun listWindows(callId: String, reply: MacActionReply)

    /**
     * One window as an image. [attempt] counts up while the server refuses the previous one as too
     * large; Swift answers each with a smaller encoding and [MacActionReply.failed] once none is left.
     */
    fun captureWindow(callId: String, windowId: Long, attempt: Int, reply: MacActionReply)

    /** T1 (`screen.observe`): reads the AX tree of [windowId] (0 = frontmost window) without activating it. */
    fun observeScreen(callId: String, windowId: Long, maxNodes: Int, maxDepth: Int, reply: MacActionReply)

    /** T1 (`screen.act`): clicks [elementId] via AX or posts a CGEvent click at display point ([x], [y]). */
    fun performClick(callId: String, elementId: String?, x: Int, y: Int, longPress: Boolean, reply: MacActionReply)

    /** T1 (`screen.act`): sets or types [text] into [elementId] (or focused element), optionally pressing Return. */
    fun performType(callId: String, elementId: String?, text: String, submit: Boolean, reply: MacActionReply)

    /** T1 (`screen.act`): posts a validated keyboard shortcut via CGEvent. */
    fun performShortcut(callId: String, key: String, modifiers: List<String>, reply: MacActionReply)

    /** T1 (`screen.act`): posts a scroll wheel event at display point ([x], [y]) in [direction]. */
    fun performScroll(callId: String, x: Int, y: Int, direction: String, reply: MacActionReply)

    /** T1 (`screen.act`): asks the owner via Touch ID / login password before a sensitive operation. */
    fun confirmSensitiveAction(callId: String, reason: String, reply: MacActionReply)

    /** T1 (`app.launch`): lists installed GUI `.app` bundles, optionally filtered by [query]. */
    fun listApps(callId: String, query: String?, reply: MacActionReply)

    /** T1 (`app.launch`): opens an installed GUI app by [bundleId] or safe [appName] via NSWorkspace. */
    fun launchApp(callId: String, bundleId: String?, appName: String?, reply: MacActionReply)

    fun cancel(callId: String)

    /** Stops every action in progress, before returning: the control switch was turned off. */
    fun cancelAll()
}

private object NoLeases : DeviceLeaseScheduler {
    override fun schedule(lease: DeviceLease) = Unit
    override fun cancel(id: String) = Unit
    override fun held(): Set<String> = emptySet()
}

/**
 * The Mac's only device stream and report writer. `PUT /api/devices/me` replaces the capability list,
 * so `riffet.appearance` (served while the main window is in front, switch in [ForegroundAppearance])
 * and the T0 capabilities (served whenever connected, switch [controlAllowed]) are reported together
 * from here. [ForegroundAppearance] only says whether appearance is usable.
 *
 * `allowControl` is strictly the control switch; appearance is expressed only through
 * `riffet.appearance` in [capabilities]. The stream stays open for a registered, authorized Mac
 * even with both switches off, so the device keeps its online presence and reports
 * `allowControl = false` with its installation id instead of disappearing.
 *
 * Everything runs on the host's main-thread scope, so the state read by the channel's callbacks is
 * never raced.
 */
class MacDevice internal constructor(private val scope: CoroutineScope, private val appearance: ForegroundAppearance) {
    private class Target(val api: RiffetApi, val authorized: () -> Boolean)

    /**
     * What is served right now. [capabilities] is what is reported; the channel reads it, it is not
     * recomputed per call. [allowControl] is the report field and binds only to the control switch;
     * [serving] is whether the stream carries any call (T0 or appearance).
     */
    private class State(
        val pairId: String?,
        val live: Boolean,
        val control: Boolean,
        val appearance: DeviceExecutor?,
        val capabilities: List<String>,
    ) {
        val allowControl get() = control
        val serving get() = control || appearance != null
        fun withoutControl() = State(pairId, live, false, appearance, capabilities.filter { it == DeviceCapability.RIFFET_APPEARANCE })
    }

    private val preferences by lazy { createAppPreferences() }
    private val journal by lazy { DeviceCallJournal(preferences) }
    private val screenGate by lazy { MacScreenGate(preferences) }
    private var actions: MacDeviceActions? = null
    private var appVersion = ""
    private var target: Target? = null
    private var supervisor: Job? = null
    /** The supervisor [clear] cancelled, kept so the next [install] opens its stream only after this one closed. */
    private var retiring: Job? = null
    private var channel: DeviceChannel? = null
    private var state = State(null, false, false, null, emptyList())
    private val wakes = Channel<Unit>(Channel.CONFLATED)

    init {
        appearance.hosted = ::wake
    }

    fun configure(appVersion: String, actions: MacDeviceActions) {
        this.appVersion = appVersion
        this.actions = actions
        wake()
    }

    fun install(api: RiffetApi, authorized: () -> Boolean) {
        val selected = Target(api, authorized)
        target = selected
        val previous = supervisor ?: retiring
        previous?.cancel()
        retiring = null
        supervisor = scope.launch {
            previous?.join()
            supervise(selected)
        }
    }

    fun clear() {
        target = null
        supervisor?.let { it.cancel(); retiring = it }
        supervisor = null
        actions?.cancelAll()
        channel = null
        state = State(null, false, false, null, emptyList())
    }

    /** Permissions or preferences changed (Swift calls this), or the appearance conditions did. */
    fun refresh() = wake()

    fun kick() {
        channel?.kick()
        wake()
    }

    private fun wake() {
        wakes.trySend(Unit)
    }

    /** The control switch for [api]'s pairing; false for any other server. */
    suspend fun controlAllowed(api: RiffetApi): Boolean {
        val selected = target?.takeIf { it.api === api && it.authorized() } ?: return false
        val id = api.readToken()?.let(::deviceIdOf) ?: return false
        return target === selected && id in controlIds()
    }

    /** Turning it on must follow the owner's verification, which the app does before calling. */
    suspend fun setControlAllowed(api: RiffetApi, enabled: Boolean): Boolean {
        val selected = target?.takeIf { it.api === api && it.authorized() } ?: return false
        val id = api.readToken()?.let(::deviceIdOf) ?: return false
        if (target !== selected) return false
        val ids = controlIds()
        val next = if (enabled) ids + id else ids - id
        if (next != ids) preferences.setString(CONTROL_KEY, next.joinToString(",").ifEmpty { null })
        // Off takes hold for calls already on their way, before the loop gets to run.
        if (!enabled && state.pairId == id) {
            state = state.withoutControl()
            actions?.cancelAll()
        }
        wake()
        return enabled
    }

    private fun controlIds(): Set<String> = preferences.string(CONTROL_KEY)?.split(',')?.filter { it.isNotEmpty() }?.toSet().orEmpty()

    private suspend fun snapshot(selected: Target): State {
        val id = selected.api.readToken()?.let(::deviceIdOf)
        val live = id != null && selected.authorized()
        val control = live && id in controlIds()
        val usableAppearance = if (live) appearance.usableExecutor() else null
        val capabilities = MacT1Validation.filterCapabilities(
            reported = actions?.capabilities().orEmpty(),
            control = control,
            accessibilityGranted = actions?.accessibilityGranted() == true,
            appearanceUsable = usableAppearance != null,
        )
        return State(id, live, control, usableAppearance, capabilities)
    }

    /**
     * Holds the device stream for as long as this pairing is live (token + authorization), so the Mac
     * stays online even with both switches off and reports `allowControl = false` plus its
     * installation id. Switch or capability changes are re-reported in place; only a pairing change
     * restarts the stream. Losing authorization closes it.
     */
    private suspend fun supervise(selected: Target) = coroutineScope {
        var serving: Job? = null
        var servingPair: String? = null
        var control = false
        try {
            while (true) {
                if (serving?.isActive == false) serving = null
                val next = snapshot(selected)
                state = next
                // Turning control off restarts the stream once so the gate's in-flight T0 jobs are
                // cancelled promptly; the replacement stream stays up in the new steady state.
                val controlTurnedOff = control && !next.control
                control = next.control
                if (next.live) {
                    if (serving != null && (servingPair != next.pairId || controlTurnedOff)) {
                        serving.cancelAndJoin()
                        serving = null
                    }
                    if (serving == null) {
                        servingPair = next.pairId
                        serving = launch {
                            try {
                                serve(selected)
                            } catch (cancellation: CancellationException) {
                                throw cancellation
                            } catch (failure: Throwable) {
                                AppLog.log("device", "mac stream ended ${failure::class.simpleName}: ${failure.message}")
                            }
                        }
                    } else {
                        channel?.reportIfChanged()
                    }
                } else if (serving != null) {
                    // Unauthorized or pairing gone: drop the stream; the server marks it offline.
                    serving.cancelAndJoin()
                    serving = null
                    servingPair = null
                }
                wakes.receive()
            }
        } finally {
            serving?.cancel()
        }
    }

    private suspend fun serve(selected: Target) = coroutineScope {
        val router = Router(selected)
        val gate = DeviceGate(selected.api, router, journal, this, allowed = { state.serving })
        val next = DeviceChannel(
            selected.api, router, gate, NoLeases, platform = "mac", appVersion = appVersion,
            allowed = { state.allowControl }, installationId = { DeviceControl.installationId },
        )
        channel = next
        try {
            next.run()
        } finally {
            if (channel === next) channel = null
        }
    }

    /**
     * Routes a call the gate let through. The gate has already checked [State.serving] and that the
     * capability is reported; T0 is checked again here against the stored switch, so no T0 call reaches
     * [MacDeviceActions] unless the switch for this pairing is on right now.
     */
    private inner class Router(private val selected: Target) : DeviceExecutor {
        override fun capabilities(): List<String> = state.capabilities

        override fun screenLocked(): Boolean = actions?.screenLocked() == true

        override suspend fun execute(call: DeviceCall, api: RiffetApi): DeviceCallOutcome {
            if (call.capability == DeviceCapability.RIFFET_APPEARANCE) {
                return state.appearance?.execute(call, api) ?: refused("This Riffet workbench does not allow appearance calls")
            }
            val id = api.readToken()?.let(::deviceIdOf)
            val current = state
            val actions = actions
            if (actions == null || !current.control || id == null || id != current.pairId || id !in controlIds() || !selected.authorized()) {
                return refused("This Mac does not allow Agent control")
            }
            if (call.capability in MacT1Validation.T1) {
                return screenGate.execute(
                    call = call,
                    actions = actions,
                    awaitAction = { start -> await(call, actions, start) },
                    captureWindow = { windowId -> captureWindowById(call, windowId, api, actions) },
                )
            }
            return t0(call, api, actions)
        }

        private fun refused(message: String) = DeviceCallOutcome.failure(DeviceErrorCode.NOT_ALLOWED, message)
    }

    private fun DeviceCall.string(key: String): String? = (args[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotBlank() }

    private fun invalid(message: String) = DeviceCallOutcome.failure(DeviceErrorCode.FAILED, message)

    private suspend fun t0(call: DeviceCall, api: RiffetApi, actions: MacDeviceActions): DeviceCallOutcome = when (call.capability) {
        DeviceCapability.NOTIFY -> {
            val body = call.string("body")
            if (body == null) invalid("body is required") else answer(call, actions) { actions.notify(call.callId, call.sessionId, call.string("title"), body, it) }
        }
        DeviceCapability.CLIPBOARD_READ -> answer(call, actions) { actions.clipboardRead(call.callId, it) }
        DeviceCapability.CLIPBOARD_WRITE -> {
            // Text may be empty (clearing the clipboard to nothing is still a write), so no blank check.
            val text = (call.args["text"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            if (text == null) invalid("text is required") else answer(call, actions) { actions.clipboardWrite(call.callId, text, it) }
        }
        DeviceCapability.OPEN_URL -> {
            val url = call.string("url")
            if (url == null) invalid("url is required") else answer(call, actions) { actions.openUrl(call.callId, url.trim(), it) }
        }
        DeviceCapability.WINDOW_CAPTURE -> window(call, api, actions)
        else -> DeviceCallOutcome.failure(DeviceErrorCode.CAPABILITY_MISSING, "${call.capability} is not available on this device")
    }

    private suspend fun window(call: DeviceCall, api: RiffetApi, actions: MacDeviceActions): DeviceCallOutcome {
        if ((call.args["list"] as? JsonPrimitive)?.booleanOrNull == true) return answer(call, actions) { actions.listWindows(call.callId, it) }
        val windowId = (call.args["windowId"] as? JsonPrimitive)?.longOrNull?.takeIf { it in 1..UInt.MAX_VALUE.toLong() }
            ?: return invalid("windowId must be a window id")
        return captureWindowById(call, windowId, api, actions)
    }

    private suspend fun captureWindowById(call: DeviceCall, windowId: Long, api: RiffetApi, actions: MacDeviceActions): DeviceCallOutcome {
        var attempt = 0
        while (true) {
            val outcome = await(call, actions) { actions.captureWindow(call.callId, windowId, attempt, it) }
            if (outcome !is MacOutcome.Image) return outcome(outcome)
            // Swift already walked the ladder to a budget-fitting rung; the rung it actually used
            // keeps the next attempt monotonic. This check is the upload-boundary backstop.
            if (!WindowCaptureBudget.fits(outcome.bytes.length.toLong())) {
                attempt = outcome.rung + 1
                continue
            }
            try {
                val file = api.uploadDeviceCallFile(call.callId, upload(outcome))
                return DeviceCallOutcome.success(buildJsonObject { put("fileIds", buildJsonArray { add(JsonPrimitive(file.fileId)) }) })
            } catch (failure: RiffetHttpException) {
                // The server's size limit is its own; ask for the next smaller rung until it takes one.
                if (failure.status != 413) throw failure
                attempt = outcome.rung + 1
            }
        }
    }

    @OptIn(ExperimentalEncodingApi::class)
    private fun upload(image: MacOutcome.Image): DeviceFileUpload {
        val extension = if (image.mimeType == "image/png") "png" else "jpg"
        return DeviceFileUpload("window.$extension", image.mimeType, Base64.encode(byteArrayFromData(image.bytes)), image.width, image.height)
    }

    private suspend fun answer(call: DeviceCall, actions: MacDeviceActions, start: (MacActionReply) -> Unit): DeviceCallOutcome =
        outcome(await(call, actions, start))

    /** Starts [start] and waits for its reply; a cancelled wait tells Swift to stop. */
    private suspend fun await(call: DeviceCall, actions: MacDeviceActions, start: (MacActionReply) -> Unit): MacOutcome {
        val reply = MacActionReply()
        start(reply)
        try {
            return reply.outcome.await()
        } catch (cancellation: CancellationException) {
            actions.cancel(call.callId)
            throw cancellation
        }
    }

    private fun outcome(result: MacOutcome): DeviceCallOutcome = when (result) {
        MacOutcome.Done -> DeviceCallOutcome.success()
        is MacOutcome.Text -> DeviceCallOutcome.success(buildJsonObject { result.value?.let { put("text", it) } })
        is MacOutcome.Windows -> DeviceCallOutcome.success(buildJsonObject {
            put("windows", buildJsonArray {
                result.list.forEach { window ->
                    add(buildJsonObject {
                        put("id", window.id)
                        put("app", window.app)
                        put("title", window.title)
                        put("width", window.width)
                        put("height", window.height)
                        put("onScreen", window.onScreen)
                    })
                }
            })
        })
        is MacOutcome.Image -> invalid("An image was not expected")
        is MacOutcome.Screen -> invalid("A screen snapshot was not expected")
        is MacOutcome.Apps -> invalid("An app list was not expected")
        is MacOutcome.Launched -> invalid("An app launch result was not expected")
        is MacOutcome.Confirmed -> invalid("A confirmation result was not expected")
        is MacOutcome.Error -> DeviceCallOutcome.failure(result.code, result.message)
        is MacOutcome.Failed -> invalid(result.message)
    }

    private companion object {
        const val CONTROL_KEY = "mac.device-control.allowed-devices"
    }
}

/**
 * Local admission for one window-capture encoding before it is base64-JSON uploaded. The shared
 * [FILE_BUDGET_INLINE_ATTACHMENT_BYTES] is the ceiling the server applies to inline attachments;
 * base64 expands the encoded bytes by 4/3 and the JSON envelope (field names, file name, mime,
 * dimensions) adds a little framing, so the estimate is the encoded request size plus a reserve.
 * A rung over the ceiling is descended locally instead of being sent and rejected (the server's
 * 413 remains the fallback for stricter or older servers).
 */
internal object WindowCaptureBudget {
    /** Comfortably above the fixed JSON envelope around the base64 payload. */
    const val ENVELOPE_RESERVE_BYTES: Long = 256L

    fun base64Length(rawBytes: Long): Long = (rawBytes + 2L) / 3L * 4L

    fun estimatedRequestBytes(rawBytes: Long): Long = base64Length(rawBytes) + ENVELOPE_RESERVE_BYTES

    fun fits(rawBytes: Long): Boolean = estimatedRequestBytes(rawBytes) <= FILE_BUDGET_INLINE_ATTACHMENT_BYTES
}
