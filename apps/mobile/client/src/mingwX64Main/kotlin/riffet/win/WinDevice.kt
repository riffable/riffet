package riffet.win

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import riffet.contracts.DeviceCall
import riffet.contracts.DeviceCallOutcome
import riffet.contracts.DeviceErrorCode
import riffet.contracts.DeviceFileUpload
import riffet.contracts.DeviceLease
import riffet.contracts.DeviceReport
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
import riffet.shared.reportDevice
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

    private fun controlPrefKey(baseUrl: String): String =
        "win.device.control." + baseUrl.trimEnd('/').lowercase()

    private fun isAllowed(baseUrl: String): Boolean =
        preferences.string(controlPrefKey(baseUrl)) == "1"

    fun configure(appVersion: String, actions: WinDeviceActions) {
        this.appVersion = appVersion
        this.actions = actions
        restart()
    }

    fun install(api: RiffetApi, current: () -> Boolean) {
        this.api = api
        this.isCurrent = current
        restart()
    }

    fun refresh() {
        val active = api ?: return
        if (!isCurrent()) return
        scope.launch {
            runCatching { reportNow(active) }
                .onFailure { AppLog.log("win-device", "refresh report failed: ${it.message}") }
        }
    }

    fun kick() {
        channel?.kick()
    }

    fun clear() {
        api = null
        isCurrent = { false }
        stopChannel()
    }

    fun controlAllowed(api: RiffetApi): Boolean = isAllowed(api.baseUrl)

    suspend fun setControlAllowed(api: RiffetApi, enabled: Boolean): Boolean {
        preferences.setString(controlPrefKey(api.baseUrl), if (enabled) "1" else "0")
        if (this.api === api && isCurrent()) {
            restart()
            runCatching { reportNow(api) }
        }
        return enabled
    }

    private fun stopChannel() {
        val old = channelJob
        channelJob = null
        channel = null
        if (old != null) {
            scope.launch { runCatching { old.cancelAndJoin() } }
        }
    }

    private fun restart() {
        stopChannel()
        val activeApi = api ?: return
        val hostActions = actions ?: return
        if (!isCurrent()) return

        val executor = object : DeviceExecutor {
            override fun capabilities(): List<String> =
                if (isAllowed(activeApi.baseUrl)) hostActions.capabilities() else emptyList()

            override fun screenLocked(): Boolean = hostActions.screenLocked()

            override suspend fun execute(call: DeviceCall, api: RiffetApi): DeviceCallOutcome =
                runCall(call, api, hostActions)
        }

        val gate = DeviceGate(
            api = activeApi,
            executor = executor,
            journal = journal,
            scope = scope,
            allowed = { isAllowed(activeApi.baseUrl) },
        )

        val noopScheduler = object : DeviceLeaseScheduler {
            override fun schedule(lease: DeviceLease) = Unit
            override fun cancel(id: String) = Unit
            override fun held(): Set<String> = emptySet()
        }

        val next = DeviceChannel(
            api = activeApi,
            executor = executor,
            gate = gate,
            leases = noopScheduler,
            platform = "windows",
            appVersion = appVersion,
            allowed = { isAllowed(activeApi.baseUrl) },
            installationId = { DeviceControl.installationId },
        )
        channel = next
        channelJob = scope.launch {
            try {
                next.run()
            } catch (_: CancellationException) {
                // Normal shutdown
            } catch (error: Throwable) {
                AppLog.log("win-device", "channel stopped: ${error.message}")
            }
        }
    }

    private suspend fun reportNow(activeApi: RiffetApi) {
        val hostActions = actions ?: return
        val allowed = isAllowed(activeApi.baseUrl)
        activeApi.reportDevice(
            DeviceReport(
                platform = "windows",
                appVersion = appVersion,
                capabilities = if (allowed) hostActions.capabilities() else emptyList(),
                allowControl = allowed,
                installationId = DeviceControl.installationId,
            ),
        )
    }

    private suspend fun runCall(call: DeviceCall, activeApi: RiffetApi, hostActions: WinDeviceActions): DeviceCallOutcome {
        // Security invariant (docs/guide/mac-scope.md §3.1): open_url strictly allows http/https only.
        if (call.capability == "open_url") {
            val url = call.args["url"]?.toString()?.trim('"').orEmpty()
            val lower = url.lowercase()
            if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
                return DeviceCallOutcome.failure(
                    DeviceErrorCode.FAILED,
                    "Only http and https URLs are permitted on Windows.",
                )
            }
        }

        val argsJson = RiffetJson.instance.encodeToString(JsonElement.serializer(), call.args)
        val res = runCatching { hostActions.execute(call.callId, call.capability, argsJson) }
            .getOrElse { err ->
                return DeviceCallOutcome.failure(
                    DeviceErrorCode.FAILED,
                    err.message ?: "Windows device action threw an exception.",
                )
            }

        if (!res.ok) {
            return DeviceCallOutcome.failure(
                res.errorCode ?: DeviceErrorCode.FAILED,
                res.errorMessage ?: "Windows device action failed.",
            )
        }

        val resultObj = res.result ?: buildJsonObject { put("ok", true) }

        // Upload inline PNG screenshots from window.capture to the server MCP file store and return fileIds.
        val pngBase64 = resultObj["pngBase64"]?.jsonPrimitive?.contentOrNull
        if (call.capability == "window.capture" && !pngBase64.isNullOrBlank()) {
            val width = resultObj["width"]?.jsonPrimitive?.intOrNull
            val height = resultObj["height"]?.jsonPrimitive?.intOrNull
            val uploaded = runCatching {
                activeApi.uploadDeviceCallFile(
                    call.callId,
                    DeviceFileUpload(
                        name = "window-capture.png",
                        mimeType = "image/png",
                        dataBase64 = pngBase64,
                        width = width,
                        height = height,
                    ),
                )
            }.getOrElse { err ->
                return DeviceCallOutcome.failure(
                    DeviceErrorCode.FAILED,
                    "Failed to upload captured window image: ${err.message}",
                )
            }
            return DeviceCallOutcome.success(
                buildJsonObject {
                    put("fileIds", buildJsonArray { add(kotlinx.serialization.json.JsonPrimitive(uploaded.fileId)) })
                    if (width != null) put("width", width)
                    if (height != null) put("height", height)
                },
            )
        }

        return DeviceCallOutcome.success(resultObj)
    }
}
