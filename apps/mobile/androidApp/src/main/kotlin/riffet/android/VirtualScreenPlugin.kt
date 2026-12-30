package riffet.android

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import riffet.mobile.plugin.AppScope
import riffet.mobile.plugin.HostPermission
import riffet.mobile.plugin.MobilePlugin
import riffet.mobile.plugin.MobilePluginHost
import riffet.mobile.plugin.MobilePluginManifest
import riffet.mobile.plugin.PluginCallContext
import riffet.mobile.plugin.PluginCallResult
import riffet.mobile.t2.wireless.T2LocalClient
import riffet.shared.AppPolicy
import riffet.shared.DeviceControl
import java.io.IOException

/**
 * Untethered R4/T2 background VirtualDisplay relay plugin (`riffet.mobile.virtual-screen`).
 *
 * Bridges Riffet Server's `T2Bridge` (both `device_virtual_*` MCP tools and the Web right-sidebar
 * `VirtualScreenPanel`) to the phone's own loopback `riffet.t2.T2Daemon` over `DeviceChannel`
 * (`plugin.call`). That lets a real phone on 5G or home Wi-Fi run and stream its hidden background
 * virtual display without any USB cable or LAN ADB connection.
 *
 * Hard security invariants:
 * - Finance / payment packages (device `BLOCK` policies + Play Store) can never be launched.
 * - Only reachable while the owner's `允许 Agent 调用` switch is ON and this plugin is enabled.
 */
internal class VirtualScreenPlugin : MobilePlugin {
    @Volatile
    private var appContext: Context? = null

    /** Resolves the current server base URL + device token per stream start; never logs the token. */
    @Volatile
    private var connectionProvider: (suspend () -> VirtualStreamRelay.ServerConnection?)? = null

    fun attachContext(context: Context) {
        appContext = context.applicationContext
    }

    fun attachConnectionProvider(provider: suspend () -> VirtualStreamRelay.ServerConnection?) {
        connectionProvider = provider
    }

    override val manifest: MobilePluginManifest = MobilePluginManifest(
        id = PLUGIN_ID,
        name = "后台虚拟副屏",
        version = "1.0.0",
        defaultEnabled = true,
        permissions = setOf(HostPermission.SERVER_BRIDGE),
        appScope = AppScope.AllNonBlocked,
        ops = setOf(
            "status", "launch", "capture", "tap", "drag", "key", "text", "rotate", "action",
            "stream_start", "stream_stop", "list_apps", "stop",
        ),
    )

    override suspend fun onActivate(host: MobilePluginHost) {
        host.log("virtual-screen relay plugin activated")
    }

    override suspend fun onDeactivate() {
        VirtualStreamRelay.stop()
        WirelessAdbBootstrap.stopDaemon()
    }

    override suspend fun onRemoteCall(ctx: PluginCallContext): PluginCallResult {
        val context = appContext ?: return PluginCallResult.Error("DEVICE_FAILED", "VirtualScreenPlugin not initialized")
        val writesMain = targetOf(ctx.args) == "main" && when (ctx.op) {
            "launch", "tap", "drag", "key", "text", "rotate", "action" -> true
            else -> false
        }
        if (!writesMain) return dispatch(context, ctx)
        val owner = "$PLUGIN_ID:${ctx.callId}"
        val arbiter = HostArbiter.instance
        if (!withContext(NonCancellable) { arbiter.tryAcquireLease(owner) }) {
            return PluginCallResult.Error("DEVICE_BUSY", "The main display is already in use")
        }
        return try {
            currentCoroutineContext().ensureActive()
            dispatch(context, ctx)
        } finally {
            withContext(NonCancellable) { arbiter.releaseLease(owner) }
        }
    }

    private suspend fun dispatch(context: Context, ctx: PluginCallContext): PluginCallResult {
        return when (ctx.op) {
            "status" -> handleStatus()
            "launch" -> handleLaunch(context, ctx.args)
            "capture" -> handleCapture(context, ctx.args, ctx.deadlineEpochMs)
            "tap" -> handleTap(context, ctx.args)
            "drag" -> handleDrag(context, ctx.args)
            "key" -> handleKey(context, ctx.args)
            "text" -> handleText(context, ctx.args)
            "rotate" -> handleRotate(context, ctx.args)
            "action" -> handleAction(context, ctx.args)
            "stream_start" -> handleStreamStart(context, ctx.args)
            "stream_stop" -> handleStreamStop()
            "list_apps" -> handleListApps(context)
            "stop" -> {
                VirtualStreamRelay.stop()
                WirelessAdbBootstrap.stopDaemon()
                PluginCallResult.Ok(buildJsonObject { put("stopped", true) })
            }
            else -> PluginCallResult.Error("INVALID_ARGUMENT", "Unsupported op '${ctx.op}'")
        }
    }

    /**
     * Strictly validates the optional wire `target`. Absent/empty resolves to the default
     * `"virtual"`; anything else (including typos) is rejected.
     */
    private fun targetOf(args: JsonObject): String? {
        val raw = (args["target"] as? JsonPrimitive)?.contentOrNull
        if (raw == null || raw.isEmpty()) return "virtual"
        return raw.takeIf { it == "main" || it == "virtual" }
    }

    private fun invalidTarget(): PluginCallResult =
        PluginCallResult.Error("INVALID_ARGUMENT", "target must be 'main' or 'virtual'")

    private suspend fun handleStatus(): PluginCallResult {
        val client = WirelessAdbBootstrap.activeClient()
        val pong = try {
            client?.request("ping")
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            null
        }
        WirelessAdbBootstrap.discardDisconnectedClient()
        val snap = WirelessAdbBootstrap.state.value
        val ready = client?.ready?.takeIf { pong != null && WirelessAdbBootstrap.activeClient() === client }
        val uptimeMs = (pong?.get("uptimeMs") as? JsonPrimitive)?.contentOrNull?.toLongOrNull()
        return PluginCallResult.Ok(
            buildJsonObject {
                put("running", ready != null)
                put("paired", snap.paired)
                put("phase", snap.phase.name)
                snap.pairingEndpoint?.port?.let { put("pairingPort", it) }
                snap.connectEndpoint?.port?.let { put("connectPort", it) }
                ready?.let { r ->
                    put("displayId", r.displayId)
                    put("width", r.width)
                    put("height", r.height)
                    put("dpi", r.dpi)
                    put("trusted", r.trusted)
                    put("ownFocus", r.ownFocus)
                    put("frameReady", r.frameReady)
                    put("inputReady", r.inputReady)
                }
                if (ready != null && uptimeMs != null) put("uptimeMs", uptimeMs)
                snap.detail?.let { put("detail", it) }
                snap.lastStage?.let { put("lastStage", it) }
                snap.lastRawError?.let { put("lastRawError", it) }
            },
        )
    }

    private suspend fun handleLaunch(context: Context, args: JsonObject): PluginCallResult {
        val target = targetOf(args) ?: return invalidTarget()
        val pkg = (args["packageName"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
        val component = (args["component"] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
        if (pkg.isEmpty() && component == null) {
            return PluginCallResult.Error("INVALID_ARGUMENT", "packageName or component is required")
        }
        if (pkg.isNotEmpty() && !PACKAGE_RE.matches(pkg)) {
            return PluginCallResult.Error("INVALID_ARGUMENT", "packageName must be a valid Android package name")
        }
        // A component is `pkg/Activity`; cover it with the same finance/payment blocklist so the
        // guard cannot be bypassed by launching via an explicit component on either target.
        val componentPkg = component?.substringBefore('/')?.takeIf { it.isNotEmpty() }
        val blockedPkg = pkg.ifEmpty { componentPkg.orEmpty() }
        if (blockedPkg.isNotEmpty() && isBlockedPackage(blockedPkg)) {
            return PluginCallResult.Error("DEVICE_NOT_ALLOWED", "Launching finance/payment package '$blockedPkg' is blocked")
        }
        val width = (args["width"] as? JsonPrimitive)?.intOrNull ?: 1080
        val height = (args["height"] as? JsonPrimitive)?.intOrNull ?: 2400
        val dpi = (args["dpi"] as? JsonPrimitive)?.intOrNull ?: 420

        val client = ensureT2Client(context, width, height, dpi).getOrElse { err ->
            return PluginCallResult.Error("T2_ADB_UNAVAILABLE", err.message ?: "Virtual display unavailable")
        }
        return runDaemonOp {
            val resp = client.request("launch", buildMap {
                put("target", target)
                if (pkg.isNotEmpty()) put("packageName", pkg)
                if (component != null) put("component", component)
            })
            val displayId = (resp["displayId"] as? JsonPrimitive)?.intOrNull
                ?: if (target == "main") 0 else client.ready.displayId
            buildJsonObject {
                put("displayId", displayId)
                if (pkg.isNotEmpty()) put("packageName", pkg)
            }
        }
    }

    private suspend fun handleCapture(context: Context, args: JsonObject, deadlineMs: Long): PluginCallResult {
        val target = targetOf(args) ?: return invalidTarget()
        val maxEdge = ((args["maxEdge"] as? JsonPrimitive)?.intOrNull ?: 800).coerceIn(64, 1280)
        val quality = ((args["quality"] as? JsonPrimitive)?.intOrNull ?: 70).coerceIn(10, 90)
        val includeLuma = (args["includeLuma"] as? JsonPrimitive)?.booleanOrNull == true
        val sinceTimestampMs = (args["sinceTimestampMs"] as? JsonPrimitive)?.contentOrNull?.toLongOrNull() ?: 0L
        val cached = WirelessAdbBootstrap.activeClient()
        var client = cached ?: ensureT2Client(context).getOrElse { err ->
            return PluginCallResult.Error("T2_ADB_UNAVAILABLE", err.message ?: "Virtual display unavailable")
        }
        val options = buildMap<String, Any?> {
            put("target", target)
            put("maxEdge", maxEdge)
            put("quality", quality)
            put("includeLuma", includeLuma)
        }
        return runDaemonOp {
            val resp = try {
                client.request("capture", if (sinceTimestampMs > 0L) options + ("sinceTimestampMs" to sinceTimestampMs) else options)
            } catch (error: IOException) {
                // Only this read may be reissued. A new display needs a full frame and a new watermark.
                currentCoroutineContext().ensureActive()
                if (cached == null || System.currentTimeMillis() >= deadlineMs || !DeviceControl.allowed.value) throw error
                WirelessAdbBootstrap.bootstrapLocalDaemon(context, failedClient = cached).getOrThrow()
                if (System.currentTimeMillis() >= deadlineMs || !DeviceControl.allowed.value) throw error
                client = WirelessAdbBootstrap.activeClient() ?: throw error
                client.request("capture", options)
            }
            val respDisplayId = (resp["displayId"] as? JsonPrimitive)?.intOrNull
                ?: if (target == "main") 0 else client.ready.displayId
            if ((resp["unchanged"] as? JsonPrimitive)?.booleanOrNull == true) {
                buildJsonObject {
                    put("unchanged", true)
                    put("displayId", respDisplayId)
                    put(
                        "timestampMs",
                        (resp["timestampMs"] as? JsonPrimitive)?.contentOrNull?.toLongOrNull() ?: sinceTimestampMs,
                    )
                }
            } else {
                buildJsonObject {
                    put("unchanged", false)
                    put("width", (resp["width"] as? JsonPrimitive)?.intOrNull ?: client.ready.width)
                    put("height", (resp["height"] as? JsonPrimitive)?.intOrNull ?: client.ready.height)
                    put("jpegBase64", (resp["jpegBase64"] as? JsonPrimitive)?.contentOrNull.orEmpty())
                    (resp["lumaBase64"] as? JsonPrimitive)?.contentOrNull?.let { put("lumaBase64", it) }
                    (resp["lumaWidth"] as? JsonPrimitive)?.intOrNull?.let { put("lumaWidth", it) }
                    (resp["lumaHeight"] as? JsonPrimitive)?.intOrNull?.let { put("lumaHeight", it) }
                    put("timestampMs", (resp["timestampMs"] as? JsonPrimitive)?.contentOrNull?.toLongOrNull() ?: System.currentTimeMillis())
                    put("secure", (resp["secure"] as? JsonPrimitive)?.booleanOrNull == true)
                    put("displayId", respDisplayId)
                }
            }
        }
    }

    private suspend fun handleTap(context: Context, args: JsonObject): PluginCallResult {
        val target = targetOf(args) ?: return invalidTarget()
        val x = (args["x"] as? JsonPrimitive)?.intOrNull?.takeIf { it in 0..999 }
            ?: return PluginCallResult.Error("INVALID_ARGUMENT", "x must be an integer 0..999")
        val y = (args["y"] as? JsonPrimitive)?.intOrNull?.takeIf { it in 0..999 }
            ?: return PluginCallResult.Error("INVALID_ARGUMENT", "y must be an integer 0..999")
        val holdMs = ((args["holdMs"] as? JsonPrimitive)?.intOrNull ?: 50).coerceIn(0, 5000)
        val client = ensureT2Client(context).getOrElse { err ->
            return PluginCallResult.Error("T2_ADB_UNAVAILABLE", err.message ?: "Virtual display unavailable")
        }
        return runDaemonOp {
            client.request("tap", mapOf("target" to target, "x" to x, "y" to y, "holdMs" to holdMs))
            buildJsonObject { put("ok", true) }
        }
    }

    private suspend fun handleDrag(context: Context, args: JsonObject): PluginCallResult {
        val target = targetOf(args) ?: return invalidTarget()
        val points = args["points"] as? JsonArray
            ?: return PluginCallResult.Error("INVALID_ARGUMENT", "points array is required")
        if (points.size !in 2..64) {
            return PluginCallResult.Error("INVALID_ARGUMENT", "drag requires 2..64 points")
        }
        val durationMs = ((args["durationMs"] as? JsonPrimitive)?.intOrNull ?: 300).coerceIn(0, 10_000)
        val client = ensureT2Client(context).getOrElse { err ->
            return PluginCallResult.Error("T2_ADB_UNAVAILABLE", err.message ?: "Virtual display unavailable")
        }
        return runDaemonOp {
            client.request("drag", mapOf("target" to target, "points" to points, "durationMs" to durationMs))
            buildJsonObject { put("ok", true) }
        }
    }

    private suspend fun handleKey(context: Context, args: JsonObject): PluginCallResult {
        val target = targetOf(args) ?: return invalidTarget()
        val keyCode = (args["keyCode"] as? JsonPrimitive)?.intOrNull?.takeIf { it in 0..1000 }
            ?: return PluginCallResult.Error("INVALID_ARGUMENT", "keyCode must be an integer 0..1000")
        val client = ensureT2Client(context).getOrElse { err ->
            return PluginCallResult.Error("T2_ADB_UNAVAILABLE", err.message ?: "Virtual display unavailable")
        }
        return runDaemonOp {
            client.request("key", mapOf("target" to target, "keyCode" to keyCode))
            buildJsonObject { put("ok", true) }
        }
    }

    private suspend fun handleText(context: Context, args: JsonObject): PluginCallResult {
        val target = targetOf(args) ?: return invalidTarget()
        val text = (args["text"] as? JsonPrimitive)?.contentOrNull
        if (text == null || text.isEmpty() || text.length > 2000) {
            return PluginCallResult.Error("INVALID_ARGUMENT", "text must be 1..2000 characters")
        }
        val client = ensureT2Client(context).getOrElse { err ->
            return PluginCallResult.Error("T2_ADB_UNAVAILABLE", err.message ?: "Virtual display unavailable")
        }
        // Pure printable ASCII uses the daemon's fast `input text` path. Anything else (Chinese,
        // Emoji, Unicode) is injected via the clipboard + KEYCODE_PASTE, which needs no third-party IME.
        val printableAscii = text.all { it.code in 0x20..0x7E }
        if (printableAscii) {
            return runDaemonOp {
                client.request("text", mapOf("target" to target, "text" to text))
                buildJsonObject { put("ok", true) }
            }
        }
        return pasteTextViaClipboard(context, client, target, text)
    }

    /**
     * Writes [text] to the system clipboard on the main thread, waits for the ClipboardManager to
     * commit, sends KEYCODE_PASTE (279) through the daemon, then restores the owner's previous
     * clipboard entry after a short delay so the paste has time to read it. The prior clip is
     * preserved best-effort and never logged.
     */
    private suspend fun pasteTextViaClipboard(
        context: Context,
        client: T2LocalClient,
        target: String,
        text: String,
    ): PluginCallResult {
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            ?: return PluginCallResult.Error("T2_TEXT_FAILED", "Clipboard unavailable")

        val previousClip = withContext(Dispatchers.Main) {
            runCatching { clipboard.primaryClip }.getOrNull()
        }
        val written = withContext(Dispatchers.Main) {
            runCatching {
                clipboard.setPrimaryClip(ClipData.newPlainText("riffet", text))
                true
            }.getOrDefault(false)
        }
        if (!written) {
            return PluginCallResult.Error("T2_TEXT_FAILED", "Could not write clipboard")
        }
        // Let the clipboard commit before the paste key lands.
        delay(CLIPBOARD_COMMIT_MS)
        return try {
            client.request("key", mapOf("target" to target, "keyCode" to KEYCODE_PASTE))
            // Restore the user's clipboard asynchronously after the paste consumes it.
            Handler(Looper.getMainLooper()).postDelayed({
                runCatching {
                    when {
                        previousClip != null -> clipboard.setPrimaryClip(previousClip)
                        Build.VERSION.SDK_INT >= Build.VERSION_CODES.P -> clipboard.clearPrimaryClip()
                    }
                }
            }, CLIPBOARD_RESTORE_MS)
            PluginCallResult.Ok(
                buildJsonObject {
                    put("ok", true)
                    put("method", "clipboard_paste")
                },
            )
        } catch (e: T2LocalClient.T2LocalException) {
            PluginCallResult.Error(e.code, e.message)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            WirelessAdbBootstrap.discardDisconnectedClient()
            PluginCallResult.Error("T2_TEXT_FAILED", e.message ?: "Clipboard paste failed")
        }
    }

    private suspend fun handleRotate(context: Context, args: JsonObject): PluginCallResult {
        val target = targetOf(args) ?: return invalidTarget()
        val client = ensureT2Client(context).getOrElse { err ->
            return PluginCallResult.Error("T2_ADB_UNAVAILABLE", err.message ?: "Virtual display unavailable")
        }
        return runDaemonOp {
            val resp = client.request("rotate", mapOf("target" to target))
            buildJsonObject {
                put("ok", true)
                put("displayId", (resp["displayId"] as? JsonPrimitive)?.intOrNull ?: if (target == "main") 0 else client.ready.displayId)
                put("width", (resp["width"] as? JsonPrimitive)?.intOrNull ?: client.ready.width)
                put("height", (resp["height"] as? JsonPrimitive)?.intOrNull ?: client.ready.height)
            }
        }
    }

    private suspend fun handleAction(context: Context, args: JsonObject): PluginCallResult {
        val target = targetOf(args) ?: return invalidTarget()
        val name = (args["name"] as? JsonPrimitive)?.contentOrNull
        if (name != "notifications" && name != "quick_settings") {
            return PluginCallResult.Error("INVALID_ARGUMENT", "name must be 'notifications' or 'quick_settings'")
        }
        val client = ensureT2Client(context).getOrElse { err ->
            return PluginCallResult.Error("T2_ADB_UNAVAILABLE", err.message ?: "Virtual display unavailable")
        }
        return runDaemonOp {
            client.request("action", mapOf("target" to target, "name" to name))
            buildJsonObject { put("ok", true) }
        }
    }

    private suspend fun handleStreamStart(context: Context, args: JsonObject): PluginCallResult {
        val target = targetOf(args) ?: return invalidTarget()
        val maxEdge = ((args["maxEdge"] as? JsonPrimitive)?.intOrNull ?: 720).coerceIn(160, 1920)
        val fps = ((args["fps"] as? JsonPrimitive)?.intOrNull ?: 30).coerceIn(1, 60)
        val bitrate = ((args["bitrate"] as? JsonPrimitive)?.intOrNull ?: 1_500_000).coerceIn(100_000, 12_000_000)

        val connection = connectionProvider?.invoke()
            ?: return PluginCallResult.Error("T2_STREAM_FAILED", "No authenticated server connection")

        val client = ensureT2Client(context).getOrElse { err ->
            // Any daemon/codec inability is a stream-start failure so the server falls back to P1 JPEG.
            VirtualStreamRelay.stop()
            return PluginCallResult.Error("T2_STREAM_FAILED", err.message ?: "H.264 stream unavailable")
        }
        return try {
            val meta = VirtualStreamRelay.start(
                connection = connection,
                daemonPort = client.ready.port,
                daemonToken = client.token,
                target = target,
                maxEdge = maxEdge,
                fps = fps,
                bitrate = bitrate,
            )
            PluginCallResult.Ok(
                buildJsonObject {
                    put("streaming", true)
                    put("target", meta.target)
                    put("width", meta.width)
                    put("height", meta.height)
                    put("codec", meta.codec)
                    put("fps", meta.fps)
                    put("bitrate", meta.bitrate)
                },
            )
        } catch (e: T2LocalClient.T2LocalException) {
            VirtualStreamRelay.stop()
            PluginCallResult.Error(e.code, e.message)
        } catch (e: Throwable) {
            VirtualStreamRelay.stop()
            PluginCallResult.Error("T2_STREAM_FAILED", e.message ?: "H.264 stream unavailable")
        }
    }

    private fun handleStreamStop(): PluginCallResult {
        VirtualStreamRelay.stop()
        return PluginCallResult.Ok(buildJsonObject { put("stopped", true) })
    }

    /**
     * Lists launchable apps for the unified picker. Excludes this package and finance/payment
     * packages, de-duplicates by package, sorts by localized label, and caps at 200.
     */
    private fun handleListApps(context: Context): PluginCallResult {
        val pm = context.packageManager
        val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val resolved = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.queryIntentActivities(intent, PackageManager.ResolveInfoFlags.of(0))
        } else {
            @Suppress("DEPRECATION")
            pm.queryIntentActivities(intent, 0)
        }
        val apps = resolved
            .map { info ->
                val pkg = info.activityInfo.packageName
                val label = runCatching { info.loadLabel(pm).toString() }.getOrNull().orEmpty()
                    .ifEmpty { pkg }
                pkg to label
            }
            .filter { (pkg, _) -> pkg != context.packageName && !isBlockedPackage(pkg) }
            .distinctBy { it.first }
            .sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.second })
            .take(MAX_LIST_APPS)
        return PluginCallResult.Ok(
            buildJsonObject {
                put(
                    "apps",
                    buildJsonArray {
                        apps.forEach { (pkg, label) ->
                            add(
                                buildJsonObject {
                                    put("packageName", pkg)
                                    put("label", label)
                                },
                            )
                        }
                    },
                )
            },
        )
    }

    private suspend fun runDaemonOp(block: suspend () -> JsonObject): PluginCallResult = try {
        PluginCallResult.Ok(block())
    } catch (e: T2LocalClient.T2LocalException) {
        PluginCallResult.Error(e.code, e.message)
    } catch (e: CancellationException) {
        throw e
    } catch (e: Throwable) {
        WirelessAdbBootstrap.discardDisconnectedClient()
        PluginCallResult.Error("T2_DAEMON_FAILED", e.message ?: "Virtual display request failed")
    }

    private fun isBlockedPackage(pkg: String): Boolean =
        pkg in EXTRA_BLOCKED || DeviceControl.apps.policy(pkg) == AppPolicy.BLOCK

    companion object {
        const val PLUGIN_ID = "riffet.mobile.virtual-screen"
        private val PACKAGE_RE = Regex("^[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z][A-Za-z0-9_]*)+$")
        private val EXTRA_BLOCKED = setOf("com.android.vending")

        /** Android `KeyEvent.KEYCODE_PASTE`. */
        private const val KEYCODE_PASTE = 279
        private const val CLIPBOARD_COMMIT_MS = 40L
        private const val CLIPBOARD_RESTORE_MS = 400L
        private const val MAX_LIST_APPS = 200
    }
}
