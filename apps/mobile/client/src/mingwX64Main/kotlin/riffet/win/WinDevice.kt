package riffet.win

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import riffet.contracts.DEVICE_BUDGET_PHOTO_MAX_BYTES
import riffet.contracts.DeviceCall
import riffet.contracts.DeviceCapability
import riffet.contracts.DeviceCallOutcome
import riffet.contracts.DeviceErrorCode
import riffet.contracts.DeviceFileUpload
import riffet.contracts.DeviceLease
import riffet.contracts.RiffetJson
import riffet.shared.AppLog
import riffet.shared.DeviceCallJournal
import riffet.shared.DeviceChannel
import riffet.shared.DeviceControl
import riffet.shared.DeviceExecutor
import riffet.shared.DeviceGate
import riffet.shared.DeviceLeaseScheduler
import riffet.shared.RiffetApi
import riffet.shared.createAppPreferences
import riffet.shared.deviceIdOf
import riffet.shared.uploadDeviceCallFile

/**
 * Host-supplied Windows device actions (T0 & T1), invoked across the C ABI.
 * All protocol framing, capability filtering, two-layer switch enforcement, and URL allowlisting
 * stay in Kotlin ([WinDevice]); C# only executes the native Win32/WinRT primitive.
 */
interface WinDeviceActions {
    fun capabilities(): List<String>
    fun screenLocked(): Boolean
    fun execute(callId: String, capability: String, argsJson: String): WinDeviceActionResult
}

@Serializable
data class WinDeviceActionResult(
    val ok: Boolean,
    val result: JsonObject? = null,
    val errorCode: String? = null,
    val errorMessage: String? = null,
)

/**
 * Windows as an Agent device (`platform = "windows"`, docs/WINDOWS.md & docs/DEVICES.md).
 * Enforces per-server two-layer owner gate and URL safety rules matching [riffet.mac.MacDevice].
 */
class WinDevice(private val scope: CoroutineScope) {
    private val preferences = createAppPreferences()
    private val journal = DeviceCallJournal(preferences)

    private var appVersion: String = "0.0.0"
    private var actions: WinDeviceActions? = null
    private var api: RiffetApi? = null
    private var isCurrent: () -> Boolean = { false }
    private var channelJob: Job? = null
    private var channel: DeviceChannel? = null
    private var installedBinding: String? = null

    // A new pairing at the same address must never inherit control or the previous owner's results.
    private suspend fun RiffetApi.binding(): String? =
        readToken()?.let(::deviceIdOf)?.let { "${baseUrl.trimEnd('/')}#$it" }

    private fun isAllowed(binding: String) = preferences.string("win.device.control.$binding") == "1"

    fun configure(appVersion: String, actions: WinDeviceActions) {
        this.appVersion = appVersion
        this.actions = actions
        restart()
    }

    fun install(api: RiffetApi, current: () -> Boolean) {
        installedBinding = null
        this.api = api
        this.isCurrent = current
        restart()
    }

    fun refresh() {
        val active = channel ?: return
        if (!isCurrent()) return
        scope.launch {
            if (channel !== active) return@launch
            active.reportIfChanged()
        }
    }

    fun kick() {
        channel?.kick()
    }

    fun clear() {
        api = null
        installedBinding = null
        isCurrent = { false }
        stopChannel()
    }

    suspend fun setControlAllowed(api: RiffetApi, enabled: Boolean): Boolean {
        check(this.api === api && isCurrent()) { "The selected device has changed." }
        val binding = api.binding() ?: error("No active device pairing.")
        check(this.api === api && isCurrent() && binding == installedBinding) { "The selected device has changed." }
        try {
            preferences.setString("win.device.control.$binding", if (enabled) "1" else null)
        } catch (_: IllegalStateException) {
            error(if (enabled) "无法保存设备授权。" else "本次已停用设备控制，但无法保存设置。")
        } finally {
            restart()
        }
        return enabled
    }

    private fun stopChannel() {
        channelJob?.cancel()
        channelJob = null
        channel = null
    }

    private fun restart() {
        val previous = channelJob
        stopChannel()
        val activeApi = api ?: return
        val hostActions = actions ?: return
        if (!isCurrent()) return
        channelJob = scope.launch {
            previous?.join()
            val binding = activeApi.binding() ?: return@launch
            ensureActive()
            if (api !== activeApi || !isCurrent() || (installedBinding != null && binding != installedBinding)) return@launch
            installedBinding = binding
            val owner = this
            fun allowed() = owner.isActive && api === activeApi && isCurrent() && isAllowed(binding)
            val executor = object : DeviceExecutor {
                override fun capabilities() = if (allowed()) hostActions.capabilities() else emptyList()
                override fun screenLocked() = hostActions.screenLocked()
                override suspend fun execute(call: DeviceCall, api: RiffetApi) =
                    runCall(call, api, hostActions) { allowed() && api.binding() == binding }
            }
            val gate = DeviceGate(activeApi, executor, journal.forBinding(binding), owner, allowed = ::allowed)
            val leases = object : DeviceLeaseScheduler {
                override fun schedule(lease: DeviceLease) = Unit
                override fun cancel(id: String) = Unit
                override fun held(): Set<String> = emptySet()
            }
            val next = DeviceChannel(
                api = activeApi,
                executor = executor,
                gate = gate,
                leases = leases,
                platform = "windows",
                appVersion = appVersion,
                allowed = ::allowed,
                installationId = { DeviceControl.installationId },
            )
            channel = next
            try {
                next.run()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                AppLog.log("win-device", "channel stopped: ${error::class.simpleName}")
            } finally {
                if (channel === next) channel = null
            }
        }
    }

    private suspend fun runCall(
        call: DeviceCall,
        activeApi: RiffetApi,
        hostActions: WinDeviceActions,
        allowed: suspend () -> Boolean,
    ): DeviceCallOutcome {
        suspend fun refused(): DeviceCallOutcome? {
            currentCoroutineContext().ensureActive()
            if (!allowed()) return DeviceCallOutcome.failure(DeviceErrorCode.NOT_ALLOWED, "Device control is disabled.")
            if (call.capability != DeviceCapability.NOTIFY && hostActions.screenLocked()) {
                return DeviceCallOutcome.failure(DeviceErrorCode.LOCKED, "Unlock Windows first.")
            }
            return null
        }
        refused()?.let { return it }
        if (call.capability == DeviceCapability.OPEN_URL) {
            val url = (call.args["url"] as? JsonPrimitive)?.contentOrNull.orEmpty().trim().lowercase()
            if (!url.startsWith("http://") && !url.startsWith("https://")) {
                return DeviceCallOutcome.failure(DeviceErrorCode.FAILED, "Only HTTP and HTTPS URLs are permitted.")
            }
        }
        val argsJson = RiffetJson.instance.encodeToString(JsonElement.serializer(), call.args)
        // PrintWindow, UI Automation and Windows Hello can block. Keep the host dispatcher available
        // to install a different server or revoke the current pairing while the platform call returns.
        val res = withContext(Dispatchers.Default) {
            hostActions.execute(call.callId, call.capability, argsJson)
        }
        if (!res.ok) return DeviceCallOutcome.failure(
            res.errorCode ?: DeviceErrorCode.FAILED, res.errorMessage ?: "Windows device action failed.",
        )
        refused()?.let { return it }
        val result = res.result ?: JsonObject(emptyMap())
        val observe = call.capability == DeviceCapability.SCREEN_OBSERVE
        if (!observe && call.capability != DeviceCapability.WINDOW_CAPTURE) return DeviceCallOutcome.success(result)

        // Only the call-scoped file upload is allowed to carry image bytes. Do not journal or return them.
        val fields = if (observe) {
            setOf("untrusted", "snapshotId", "app", "windows", "secure", "blocked", "screenshotError")
        } else setOf("windows")
        val metadata = JsonObject(result.filterKeys { it in fields })
        val listing = !observe && call.args["list"] == JsonPrimitive(true)
        if (listing || (observe && call.args["includeScreenshot"] != JsonPrimitive(true))) {
            return DeviceCallOutcome.success(metadata)
        }
        fun failed(): DeviceCallOutcome {
            val message = "Could not attach the window screenshot."
            return if (observe) DeviceCallOutcome.success(buildJsonObject {
                metadata.forEach { (name, value) -> put(name, value) }
                put("screenshotError", message)
            }) else DeviceCallOutcome.failure(DeviceErrorCode.FAILED, message)
        }
        if (observe && (result["secure"] == JsonPrimitive(true) || result["blocked"] == JsonPrimitive(true))) {
            return DeviceCallOutcome.success(metadata)
        }
        val png = result["imageBase64"]?.jsonPrimitive?.contentOrNull
        val width = result["width"]?.jsonPrimitive?.intOrNull
        val height = result["height"]?.jsonPrimitive?.intOrNull
        if (png.isNullOrBlank() || png.length > (DEVICE_BUDGET_PHOTO_MAX_BYTES + 2) / 3 * 4 ||
            width == null || width <= 0 || height == null || height <= 0) return failed()
        val file = try {
            activeApi.uploadDeviceCallFile(call.callId, DeviceFileUpload("window.png", "image/png", png, width, height))
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            return failed()
        }
        refused()?.let { return it }
        return DeviceCallOutcome.success(buildJsonObject {
            if (observe) metadata.forEach { (name, value) -> put(name, value) }
            put("fileIds", buildJsonArray { add(JsonPrimitive(file.fileId)) })
        })
    }
}
