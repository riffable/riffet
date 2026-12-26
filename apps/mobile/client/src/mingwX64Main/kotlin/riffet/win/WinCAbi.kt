@file:OptIn(ExperimentalForeignApi::class, ExperimentalNativeApi::class)

package riffet.win

import kotlinx.cinterop.ByteVar
import kotlinx.cinterop.CFunction
import kotlinx.cinterop.COpaquePointer
import kotlinx.cinterop.CPointer
import kotlinx.cinterop.ExperimentalForeignApi
import kotlinx.cinterop.addressOf
import kotlinx.cinterop.invoke
import kotlinx.cinterop.memScoped
import kotlinx.cinterop.readBytes
import kotlinx.cinterop.reinterpret
import kotlinx.cinterop.set
import kotlinx.cinterop.toKString
import kotlinx.cinterop.usePinned
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import platform.posix.free
import platform.posix.malloc
import platform.posix.memcpy
import riffet.cache.WindowsStorageRoot
import riffet.contracts.NativeInteractionResponse
import riffet.contracts.RiffetJson
import riffet.i18n.L10n
import riffet.shared.NativeMessageInput
import riffet.shared.NativeSessionCreateInput
import riffet.shared.SessionUpdate
import riffet.shared.WinPlatformBridge
import riffet.shared.browse
import riffet.shared.commit
import riffet.shared.createSession
import riffet.shared.createShellTerminal
import riffet.shared.files
import riffet.shared.gitDiff
import riffet.shared.gitStatus
import riffet.shared.preview
import riffet.shared.stage
import riffet.shared.unstage
import riffet.shared.updateSession
import riffet.ui.composer.newClientId
import riffet.ui.timeline.windowsIanaTimeZoneOverride
import kotlin.concurrent.AtomicLong
import kotlin.experimental.ExperimentalNativeApi
import kotlin.native.CName

private const val WIN_ABI_VERSION = 2

typealias WinEventCallback = CPointer<CFunction<(COpaquePointer?, CPointer<ByteVar>?, CPointer<ByteVar>?) -> Unit>>
typealias WinTerminalCallback = CPointer<CFunction<(COpaquePointer?, CPointer<ByteVar>?, CPointer<ByteVar>?, Int, Int, Int, Int) -> Unit>>
typealias WinSecretReadCallback = CPointer<CFunction<(COpaquePointer?, CPointer<ByteVar>?) -> CPointer<ByteVar>?>>
typealias WinSecretWriteCallback = CPointer<CFunction<(COpaquePointer?, CPointer<ByteVar>?, CPointer<ByteVar>?) -> Unit>>
typealias WinFreeHostStringCallback = CPointer<CFunction<(COpaquePointer?, CPointer<ByteVar>?) -> Unit>>
typealias WinDeviceCapabilitiesCallback = CPointer<CFunction<(COpaquePointer?) -> CPointer<ByteVar>?>>
typealias WinDeviceExecuteCallback = CPointer<CFunction<(COpaquePointer?, CPointer<ByteVar>?, CPointer<ByteVar>?, CPointer<ByteVar>?) -> CPointer<ByteVar>?>>
typealias WinScreenLockedCallback = CPointer<CFunction<(COpaquePointer?) -> Int>>
typealias WinBiometricCallback = CPointer<CFunction<(COpaquePointer?, CPointer<ByteVar>?) -> Int>>

@Serializable
private data class WinHostConfigDto(
    val dataDir: String? = null,
    val deviceName: String? = null,
    val appVersion: String = "0.16.0",
    val ianaTimeZone: String? = null,
)

private class HostCallbacks(
    val userData: COpaquePointer?,
    val onEvent: WinEventCallback?,
    val onTerminal: WinTerminalCallback?,
    val secretRead: WinSecretReadCallback?,
    val secretWrite: WinSecretWriteCallback?,
    val freeHostString: WinFreeHostStringCallback?,
    val deviceCapabilities: WinDeviceCapabilitiesCallback?,
    val deviceExecute: WinDeviceExecuteCallback?,
    val screenLocked: WinScreenLockedCallback?,
    val biometric: WinBiometricCallback?,
)

private class HostSlot(
    val host: WinHost,
    var callbacks: HostCallbacks? = null,
    var appVersion: String = "0.16.0",
)

private val nextHandle = AtomicLong(1L)
private val hosts = LinkedHashMap<Long, HostSlot>()

private fun allocUtf8CString(text: String): CPointer<ByteVar>? {
    val bytes = text.encodeToByteArray()
    val raw = malloc((bytes.size + 1).toULong()) ?: return null
    val ptr = raw.reinterpret<ByteVar>()
    if (bytes.isNotEmpty()) {
        bytes.usePinned { pinned ->
            memcpy(ptr, pinned.addressOf(0), bytes.size.toULong())
        }
    }
    ptr[bytes.size] = 0
    return ptr
}

private fun okJson(data: JsonElement? = null): CPointer<ByteVar>? {
    val json = RiffetJson.instance.encodeToString(
        buildJsonObject {
            put("ok", true)
            if (data != null) put("data", data)
        },
    )
    return allocUtf8CString(json)
}

private fun errJson(code: String, message: String): CPointer<ByteVar>? {
    val json = RiffetJson.instance.encodeToString(
        buildJsonObject {
            put("ok", false)
            put("error", buildJsonObject {
                put("code", code)
                put("message", message)
            })
        },
    )
    return allocUtf8CString(json)
}

private fun readHostOwnedString(cbs: HostCallbacks, ptr: CPointer<ByteVar>?): String? {
    if (ptr == null) return null
    return try {
        ptr.toKString()
    } finally {
        cbs.freeHostString?.invoke(cbs.userData, ptr)
    }
}

@CName("riffet_win_abi_version")
fun riffetWinAbiVersion(): Int = WIN_ABI_VERSION

@CName("riffet_win_create")
fun riffetWinCreate(configJson: CPointer<ByteVar>?): Long {
    val config = configJson?.toKString()?.takeIf { it.isNotBlank() }?.let { raw ->
        runCatching { RiffetJson.instance.decodeFromString<WinHostConfigDto>(raw) }.getOrNull()
    } ?: WinHostConfigDto()

    config.dataDir?.takeIf { it.isNotBlank() }?.let { WindowsStorageRoot.baseDir = it }
    config.deviceName?.takeIf { it.isNotBlank() }?.let { WinPlatformBridge.deviceNameOverride = it }
    config.ianaTimeZone?.takeIf { it.isNotBlank() }?.let { windowsIanaTimeZoneOverride = it }

    val handle = nextHandle.addAndGet(1L)
    val fallbackSecrets = LinkedHashMap<String, String>()

    val secretStore = object : WinSecretStore {
        override fun read(account: String): String? {
            val cbs = hosts[handle]?.callbacks
            val reader = cbs?.secretRead
            if (cbs != null && reader != null) {
                return memScoped {
                    val accPtr = allocUtf8CString(account)
                    try {
                        readHostOwnedString(cbs, reader.invoke(cbs.userData, accPtr))
                    } finally {
                        if (accPtr != null) free(accPtr)
                    }
                }
            }
            return fallbackSecrets[account]
        }

        override fun write(account: String, value: String?) {
            val cbs = hosts[handle]?.callbacks
            val writer = cbs?.secretWrite
            if (cbs != null && writer != null) {
                val accPtr = allocUtf8CString(account)
                val valPtr = value?.let(::allocUtf8CString)
                try {
                    writer.invoke(cbs.userData, accPtr, valPtr)
                } finally {
                    if (accPtr != null) free(accPtr)
                    if (valPtr != null) free(valPtr)
                }
                return
            }
            if (value == null) fallbackSecrets.remove(account) else fallbackSecrets[account] = value
        }
    }

    val host = WinHost(
        secrets = secretStore,
        onEvent = { eventType, payloadJson ->
            val cbs = hosts[handle]?.callbacks ?: return@WinHost
            val fn = cbs.onEvent ?: return@WinHost
            val evPtr = allocUtf8CString(eventType)
            val dataPtr = allocUtf8CString(payloadJson)
            try {
                fn.invoke(cbs.userData, evPtr, dataPtr)
            } finally {
                if (evPtr != null) free(evPtr)
                if (dataPtr != null) free(dataPtr)
            }
        },
        onTerminalOutput = { terminalId, bytes, fresh, cols, rows ->
            val cbs = hosts[handle]?.callbacks ?: return@WinHost
            val fn = cbs.onTerminal ?: return@WinHost
            val idPtr = allocUtf8CString(terminalId)
            try {
                if (bytes.isEmpty()) {
                    fn.invoke(cbs.userData, idPtr, null, 0, if (fresh) 1 else 0, cols, rows)
                } else {
                    bytes.usePinned { pinned ->
                        fn.invoke(
                            cbs.userData,
                            idPtr,
                            pinned.addressOf(0),
                            bytes.size,
                            if (fresh) 1 else 0,
                            cols,
                            rows,
                        )
                    }
                }
            } finally {
                if (idPtr != null) free(idPtr)
            }
        },
    )

    hosts[handle] = HostSlot(host = host, appVersion = config.appVersion)
    return handle
}

@CName("riffet_win_set_callbacks")
fun riffetWinSetCallbacks(
    handle: Long,
    userData: COpaquePointer?,
    onEvent: WinEventCallback?,
    onTerminal: WinTerminalCallback?,
    secretRead: WinSecretReadCallback?,
    secretWrite: WinSecretWriteCallback?,
    freeHostString: WinFreeHostStringCallback?,
    deviceCapabilities: WinDeviceCapabilitiesCallback?,
    deviceExecute: WinDeviceExecuteCallback?,
    screenLocked: WinScreenLockedCallback?,
    biometric: WinBiometricCallback?,
): Int {
    val slot = hosts[handle] ?: return 0
    val cbs = HostCallbacks(
        userData = userData,
        onEvent = onEvent,
        onTerminal = onTerminal,
        secretRead = secretRead,
        secretWrite = secretWrite,
        freeHostString = freeHostString,
        deviceCapabilities = deviceCapabilities,
        deviceExecute = deviceExecute,
        screenLocked = screenLocked,
        biometric = biometric,
    )
    slot.callbacks = cbs

    if (biometric != null) {
        WinPlatformBridge.biometricAuthenticator = { reason ->
            val ptr = allocUtf8CString(reason)
            try {
                biometric.invoke(userData, ptr) != 0
            } finally {
                if (ptr != null) free(ptr)
            }
        }
    }

    if (deviceCapabilities != null && deviceExecute != null) {
        slot.host.device.configure(
            appVersion = slot.appVersion,
            actions = object : WinDeviceActions {
                override fun capabilities(): List<String> {
                    val raw = readHostOwnedString(cbs, deviceCapabilities.invoke(userData)) ?: return emptyList()
                    return runCatching { RiffetJson.instance.decodeFromString<List<String>>(raw) }.getOrDefault(emptyList())
                }

                override fun screenLocked(): Boolean = screenLocked?.invoke(userData) == 1

                override fun execute(callId: String, capability: String, argsJson: String): WinDeviceActionResult {
                    val cidPtr = allocUtf8CString(callId)
                    val capPtr = allocUtf8CString(capability)
                    val argsPtr = allocUtf8CString(argsJson)
                    val raw = try {
                        readHostOwnedString(cbs, deviceExecute.invoke(userData, cidPtr, capPtr, argsPtr))
                    } finally {
                        if (cidPtr != null) free(cidPtr)
                        if (capPtr != null) free(capPtr)
                        if (argsPtr != null) free(argsPtr)
                    }
                    if (raw == null) {
                        return WinDeviceActionResult(ok = false, errorCode = "DEVICE_FAILED", errorMessage = "Null host reply")
                    }
                    return runCatching { RiffetJson.instance.decodeFromString<WinDeviceActionResult>(raw) }
                        .getOrElse { WinDeviceActionResult(ok = false, errorCode = "DEVICE_FAILED", errorMessage = it.message) }
                }
            },
        )
    }

    return 1
}

@CName("riffet_win_destroy")
fun riffetWinDestroy(handle: Long) {
    val slot = hosts.remove(handle) ?: return
    slot.callbacks = null
    slot.host.close()
}

@CName("riffet_win_dispatch")
fun riffetWinDispatch(handle: Long, commandJson: CPointer<ByteVar>?): CPointer<ByteVar>? {
    val slot = hosts[handle] ?: return errJson("INVALID_HANDLE", "Unknown WinHost handle")
    val raw = commandJson?.toKString() ?: return errJson("INVALID_ARGS", "Missing command JSON")
    val obj = runCatching { RiffetJson.instance.parseToJsonElement(raw).jsonObject }.getOrElse {
        return errJson("INVALID_JSON", it.message ?: "Malformed command JSON")
    }
    val cmd = obj["cmd"]?.jsonPrimitive?.contentOrNull ?: return errJson("MISSING_CMD", "Missing cmd field")
    val host = slot.host

    return try {
        when (cmd) {
            "installDetached" -> {
                host.installDetached()
                okJson()
            }
            "connect" -> {
                val baseUrl = obj["baseUrl"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing baseUrl")
                host.install(baseUrl)
                okJson()
            }
            "disconnect" -> {
                host.uninstall()
                okJson()
            }
            "hasToken" -> {
                val baseUrl = obj["baseUrl"]?.jsonPrimitive?.contentOrNull.orEmpty()
                okJson(buildJsonObject { put("hasToken", host.hasToken(baseUrl)) })
            }
            "saveToken" -> {
                val baseUrl = obj["baseUrl"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing baseUrl")
                val token = obj["token"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing token")
                host.saveToken(baseUrl, token)
                okJson()
            }
            "forgetToken" -> {
                val baseUrl = obj["baseUrl"]?.jsonPrimitive?.contentOrNull.orEmpty()
                host.forgetToken(baseUrl)
                okJson()
            }
            "pair" -> {
                val baseUrl = obj["baseUrl"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing baseUrl")
                val code = obj["code"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing code")
                val deviceName = obj["deviceName"]?.jsonPrimitive?.contentOrNull ?: "Windows"
                val issued = runBlocking { host.pair(baseUrl, code, deviceName) }
                okJson(buildJsonObject {
                    put("deviceId", issued.device.id)
                    put("token", issued.token)
                })
            }
            "createPairingCode" -> {
                val code = runBlocking { host.requestPairingCode() }
                    ?: return errJson("NOT_CONNECTED", "No active server connection")
                okJson(buildJsonObject { put("code", code) })
            }
            "setForeground" -> {
                host.foreground = obj["foreground"]?.jsonPrimitive?.booleanOrNull ?: true
                okJson()
            }
            "refreshLists" -> {
                host.poke()
                okJson()
            }
            "selectSession" -> {
                val sessionId = obj["sessionId"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing sessionId")
                val found = host.storeCommand(obj["baseUrl"]?.jsonPrimitive?.contentOrNull) { store, _ ->
                    val session = store.list.value.sessions.firstOrNull { it.id == sessionId }
                    if (session != null) store.select(session)
                    session != null
                }
                if (found) okJson() else errJson("NOT_FOUND", L10n.uiText("composer.error.sessionMissing"))
            }
            "sendMessage", "stopSession", "replyFor" -> {
                val reply = cmd == "replyFor"
                val stop = cmd == "stopSession"
                val sessionId = obj["sessionId"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing sessionId")
                val text = obj["text"]?.jsonPrimitive?.contentOrNull.orEmpty()
                if (!stop && text.isBlank()) return errJson("INVALID_ARGS", L10n.uiText("composer.error.sendIncomplete"))
                val interrupt = obj["interrupt"]?.jsonPrimitive?.booleanOrNull ?: false
                val failure = host.storeCommand(obj["baseUrl"]?.jsonPrimitive?.contentOrNull, sessionId.takeUnless { reply }) { store, _ ->
                    val accepted = when {
                        reply -> {
                            store.replyFor(sessionId, text)
                            true
                        }
                        stop -> store.interruptFor(sessionId)
                        else -> store.send(text = text, interrupt = interrupt)
                    }
                    val state = store.openSession.value
                    if (accepted) null else state.takeIf { it.sessionId == sessionId }?.sendState?.let { it.error ?: it.notice }
                        ?: L10n.uiText(if (stop) "composer.error.stop" else "composer.error.sendIncomplete")
                }
                if (failure == null) okJson() else errJson(if (stop) "STOP_FAILED" else "SEND_FAILED", failure)
            }
            "createSession" -> {
                val projectId = obj["projectId"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                val prompt = obj["prompt"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                if (prompt.isBlank()) return errJson("INVALID_ARGS", L10n.uiText("composer.error.sendIncomplete"))
                val submissionId = obj["submissionId"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                    ?: return errJson("INVALID_ARGS", "Missing submissionId")
                val created = host.storeCommand(obj["baseUrl"]?.jsonPrimitive?.contentOrNull) { store, api ->
                    val result = api.createSession(
                        NativeSessionCreateInput(
                            clientSessionId = submissionId,
                            projectId = projectId,
                            projectless = if (projectId == null) true else null,
                            initialMessage = NativeMessageInput(commandId = "initial-$submissionId", text = prompt),
                        ),
                    )
                    if (store === host.store.value) {
                        store.applySession(result.session)
                        store.refresh()
                    }
                    result.session
                }
                okJson(buildJsonObject {
                    put("sessionId", created.id)
                    put("promptAccepted", true)
                })
            }
            "updateSession" -> {
                val api = host.api ?: return errJson("NOT_CONNECTED", "No active server connection")
                val sessionId = obj["sessionId"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing sessionId")
                val update = SessionUpdate(
                    title = obj["title"]?.jsonPrimitive?.contentOrNull,
                    archived = obj["archived"]?.jsonPrimitive?.booleanOrNull,
                    pinned = obj["pinned"]?.jsonPrimitive?.booleanOrNull,
                    toolGroups = (obj["toolGroups"] as? JsonArray)?.mapNotNull { it.jsonPrimitive.contentOrNull },
                )
                runBlocking { api.updateSession(sessionId, update) }
                host.store.value?.refresh()
                okJson()
            }
            "deleteSession" -> {
                val store = host.store.value ?: return errJson("NOT_CONNECTED", "No active store")
                val sessionId = obj["sessionId"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing sessionId")
                runBlocking { store.deleteSession(sessionId, listOf(sessionId)) }
                okJson()
            }
            "respondInteraction" -> {
                val store = host.store.value ?: return errJson("NOT_CONNECTED", "No active store")
                val sessionId = obj["sessionId"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing sessionId")
                val interactionId = obj["interactionId"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing interactionId")
                val revision = obj["revision"]?.jsonPrimitive?.contentOrNull ?: "1"
                val action = obj["action"]?.jsonPrimitive?.contentOrNull ?: "approve"
                val selectedIds = (obj["selectedIds"] as? JsonArray)?.mapNotNull { it.jsonPrimitive.contentOrNull }
                val otherText = obj["otherText"]?.jsonPrimitive?.contentOrNull
                val result = runBlocking {
                    store.respondToInteraction(
                        sessionId,
                        NativeInteractionResponse(
                            interactionId = interactionId,
                            revision = revision,
                            requestId = newClientId(),
                            action = action,
                            selectedIds = selectedIds,
                            otherText = otherText,
                        ),
                    )
                }
                okJson(RiffetJson.instance.encodeToJsonElement(riffet.contracts.NativeInteractionResult.serializer(), result))
            }
            "setModel", "setApproval" -> {
                val sessionId = obj["sessionId"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing sessionId")
                val field = if (cmd == "setModel") "model" else "approval"
                val value = obj[field]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                    ?: return errJson("INVALID_ARGS", "Missing $field")
                host.storeCommand(obj["baseUrl"]?.jsonPrimitive?.contentOrNull, sessionId) { store, _ ->
                    store.configureSelected(sessionId, value.takeIf { field == "model" }, value.takeIf { field == "approval" })
                }
                okJson()
            }
            "gitStatus" -> {
                val api = host.api ?: return errJson("NOT_CONNECTED", "No active server connection")
                val projectId = obj["projectId"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing projectId")
                val fresh = obj["fresh"]?.jsonPrimitive?.booleanOrNull ?: false
                val status = runBlocking { api.gitStatus(projectId, fresh) }
                okJson(RiffetJson.instance.encodeToJsonElement(riffet.contracts.GitStatus.serializer(), status))
            }
            "gitDiff" -> {
                val api = host.api ?: return errJson("NOT_CONNECTED", "No active server connection")
                val projectId = obj["projectId"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing projectId")
                val path = obj["path"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing path")
                val staged = obj["staged"]?.jsonPrimitive?.booleanOrNull ?: false
                val diff = runBlocking { api.gitDiff(projectId, path, staged) }
                okJson(RiffetJson.instance.encodeToJsonElement(riffet.contracts.GitDiff.serializer(), diff))
            }
            "gitStage" -> {
                val api = host.api ?: return errJson("NOT_CONNECTED", "No active server connection")
                val projectId = obj["projectId"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing projectId")
                val paths = (obj["paths"] as? JsonArray)?.mapNotNull { it.jsonPrimitive.contentOrNull }.orEmpty()
                runBlocking { api.stage(projectId, paths) }
                okJson()
            }
            "gitUnstage" -> {
                val api = host.api ?: return errJson("NOT_CONNECTED", "No active server connection")
                val projectId = obj["projectId"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing projectId")
                val paths = (obj["paths"] as? JsonArray)?.mapNotNull { it.jsonPrimitive.contentOrNull }.orEmpty()
                runBlocking { api.unstage(projectId, paths) }
                okJson()
            }
            "gitCommit" -> {
                val api = host.api ?: return errJson("NOT_CONNECTED", "No active server connection")
                val projectId = obj["projectId"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing projectId")
                val message = obj["message"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing message")
                runBlocking { api.commit(projectId, message) }
                okJson()
            }
            "filesList" -> {
                val api = host.api ?: return errJson("NOT_CONNECTED", "No active server connection")
                val projectId = obj["projectId"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing projectId")
                val path = obj["path"]?.jsonPrimitive?.contentOrNull ?: ""
                val listing = runBlocking { api.files(projectId, path) }
                okJson(
                    RiffetJson.instance.encodeToJsonElement(
                        kotlinx.serialization.builtins.ListSerializer(riffet.contracts.FileEntry.serializer()),
                        listing,
                    ),
                )
            }
            "filesRead" -> {
                val api = host.api ?: return errJson("NOT_CONNECTED", "No active server connection")
                val projectId = obj["projectId"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing projectId")
                val path = obj["path"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing path")
                val filePreview = runBlocking { api.preview(projectId, path) }
                okJson(RiffetJson.instance.encodeToJsonElement(riffet.contracts.FilePreview.serializer(), filePreview))
            }
            "browseDirectory" -> {
                val api = host.api ?: return errJson("NOT_CONNECTED", "No active server connection")
                val path = obj["path"]?.jsonPrimitive?.contentOrNull
                val result = runBlocking { api.browse(path) }
                okJson(RiffetJson.instance.encodeToJsonElement(riffet.contracts.BrowseResult.serializer(), result))
            }
            "openDirectory" -> {
                val store = host.store.value ?: return errJson("NOT_CONNECTED", "No active store")
                val path = obj["path"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing path")
                val project = runBlocking { store.openDirectory(path) }
                okJson(buildJsonObject {
                    put("id", project.id)
                    put("name", project.name)
                    put("path", project.cwd)
                })
            }
            "createShellTerminal" -> {
                val api = host.api ?: return errJson("NOT_CONNECTED", "No active server connection")
                val projectId = obj["projectId"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing projectId")
                val title = obj["title"]?.jsonPrimitive?.contentOrNull
                val info = runBlocking { api.createShellTerminal(projectId, title) }
                okJson(buildJsonObject {
                    put("id", info.id)
                    put("title", info.title.orEmpty())
                })
            }
            "openTerminal" -> {
                val terminalId = obj["terminalId"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing terminalId")
                val clientId = obj["clientId"]?.jsonPrimitive?.contentOrNull ?: "win-terminal"
                val opened = host.openTerminal(terminalId, clientId)
                okJson(buildJsonObject { put("opened", opened) })
            }
            "resizeTerminal" -> {
                val terminalId = obj["terminalId"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing terminalId")
                val cols = obj["cols"]?.jsonPrimitive?.intOrNull ?: 100
                val rows = obj["rows"]?.jsonPrimitive?.intOrNull ?: 40
                okJson(buildJsonObject { put("resized", host.resizeTerminal(terminalId, cols, rows)) })
            }
            "closeTerminal" -> {
                val terminalId = obj["terminalId"]?.jsonPrimitive?.contentOrNull
                    ?: return errJson("INVALID_ARGS", "Missing terminalId")
                okJson(buildJsonObject { put("closed", host.closeTerminal(terminalId)) })
            }
            "setDeviceControl" -> {
                val enabled = obj["enabled"]?.jsonPrimitive?.booleanOrNull ?: false
                val api = host.api ?: return errJson("NOT_CONNECTED", "No active server connection")
                val result = runBlocking { host.device.setControlAllowed(api, enabled) }
                okJson(buildJsonObject { put("enabled", result) })
            }
            "refreshDevice" -> {
                host.device.refresh()
                okJson()
            }
            else -> errJson("UNKNOWN_CMD", "Unsupported WinHost command: $cmd")
        }
    } catch (error: Throwable) {
        errJson("HOST_EXCEPTION", error.message ?: error::class.simpleName.orEmpty())
    }
}

@CName("riffet_win_query")
fun riffetWinQuery(handle: Long, queryJson: CPointer<ByteVar>?): CPointer<ByteVar>? {
    val slot = hosts[handle] ?: return errJson("INVALID_HANDLE", "Unknown WinHost handle")
    val raw = queryJson?.toKString() ?: "{}"
    val obj = runCatching { RiffetJson.instance.parseToJsonElement(raw).jsonObject }.getOrNull() ?: JsonObject(emptyMap())
    val query = obj["query"]?.jsonPrimitive?.contentOrNull ?: "summary"
    return when (query) {
        "summary" -> allocUtf8CString(slot.host.snapshotSummaryJson())
        else -> errJson("UNKNOWN_QUERY", "Unsupported WinHost query: $query")
    }
}

@CName("riffet_win_terminal_send")
fun riffetWinTerminalSend(
    handle: Long,
    terminalId: CPointer<ByteVar>?,
    bytes: CPointer<ByteVar>?,
    len: Int,
): Int {
    val slot = hosts[handle] ?: return 0
    val tid = terminalId?.toKString() ?: return 0
    if (bytes == null || len <= 0) return 0
    val payload = bytes.readBytes(len)
    return if (slot.host.sendTerminalBytes(tid, payload)) 1 else 0
}

@CName("riffet_win_free_string")
fun riffetWinFreeString(ptr: CPointer<ByteVar>?) {
    if (ptr != null) free(ptr)
}
