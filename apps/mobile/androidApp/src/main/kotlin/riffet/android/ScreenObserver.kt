package riffet.android

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Rect
import android.os.Build
import android.util.Base64
import android.view.accessibility.AccessibilityWindowInfo
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import riffet.contracts.DeviceCall
import riffet.contracts.DeviceCallOutcome
import riffet.contracts.DeviceFileUpload
import riffet.mobile.plugin.ForegroundPlace
import riffet.mobile.plugin.PluginSafetyRules
import riffet.mobile.plugin.RectPx
import riffet.shared.AppPolicy
import riffet.shared.RiffetApi
import riffet.shared.ScreenNode
import riffet.shared.ScreenRead
import riffet.shared.ScreenRefs
import riffet.shared.ScreenSnapshot
import riffet.shared.uploadDeviceCallFile
import java.io.ByteArrayOutputStream

internal suspend fun ScreenActionGate.observe(
    service: RiffetAccessibilityService,
    refs: ScreenRefs,
    call: DeviceCall,
    api: RiffetApi,
): DeviceCallOutcome {
    val explicit = call.bool("includeScreenshot") == true
    val auto = !explicit && call.bool("autoScreenshot") == true
    val revision = service.screenRevision.value
    var raw = AndroidScreen.read(service)
    if (!explicit) {
        val overlay = raw.windows.singleOrNull { it.type == "overlay" }
        val origin = raw.windows.singleOrNull { it.type == "app" && it.active }
        val pkg = origin?.packageName
        if (overlay != null && overlay.root == null && overlay.packageName == null && !overlay.active &&
            origin != null && pkg != null && service.awaitWatchRemoval(overlay.id)
        ) {
            try {
                currentCoroutineContext().ensureActive()
                checkControl(service, pkg)
                raw = AndroidScreen.read(service)
                currentCoroutineContext().ensureActive()
                checkControl(service, pkg)
                val current = raw.windows.singleOrNull { it.type == "app" && it.active }
                if (current?.id != origin.id || current.packageName != pkg) {
                    throw ConditionFailure("SCREEN_CHANGED", "Observe again")
                }
            } catch (failure: ConditionFailure) {
                refs.withheld()
                return DeviceCallOutcome.failure(failure.code, failure.message)
            }
            if (BuildConfig.BUILD_TYPE == "benchmark") {
                android.util.Log.i("ControlStep", "watchRead=${overlay.id} absent=${raw.windows.none { it.id == overlay.id }}")
            }
        }
        currentCoroutineContext().ensureActive()
    }
    val (snapshot, blocked) = snapshot(raw, refs)
    snapshot.foreground?.let(::touch)
    if (blocked) {
        refs.withheld()
        return DeviceCallOutcome.success(buildJsonObject {
            put("untrusted", true)
            put("blocked", true)
            snapshot.foreground?.let { put("package", it); appLabel(it)?.let { label -> put("app", label) } }
        })
    }
    var fileId: String? = null
    var secure = false
    var shotError: String? = null
    val place = if (auto && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
        canObserve(service, snapshot.foreground) && snapshot.windows.none { it.type == "app" && it.truncated } &&
        !PluginSafetyRules.hasIapPromptText(snapshot.elements.map { it.label })
    ) service.activePlaceNow() else null
    val area = place?.let { raw.autoScreenshotArea(it) }
    fun stillAllowed() = place != null && area != null && canObserve(service, place.packageName) &&
        service.activePlaceNow() == place && service.uncovered(place.windowId, area) && service.screenRevision.value == revision
    if (explicit || stillAllowed()) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            shotError = "Screenshots need Android 11 or later"
        } else {
            try {
                when (val shot = service.screenshot()) {
                    is RiffetAccessibilityService.Shot.Ok -> try {
                        val bitmap = shot.bitmap
                        val valid = explicit || (place != null && stillAllowed() && bitmap.width == raw.width &&
                            bitmap.height == raw.height && AndroidScreen.read(service).autoScreenshotArea(place) == area)
                        if (valid) {
                            if (nearlyBlack(bitmap, area)) secure = true
                            else {
                                val upload = withContext(Dispatchers.Default) { jpeg(bitmap, area) }
                                currentCoroutineContext().ensureActive()
                                if (explicit || stillAllowed()) fileId = api.uploadDeviceCallFile(call.callId, upload).fileId
                            }
                        }
                    } finally { shot.bitmap.recycle() }
                    RiffetAccessibilityService.Shot.Secure -> secure = true
                    is RiffetAccessibilityService.Shot.Failed -> shotError = shot.message
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (explicit) throw e
                // The optional image must not discard a valid control tree.
                shotError = "Automatic screenshot unavailable"
            }
        }
    }
    if (auto) {
        currentCoroutineContext().ensureActive()
        try {
            snapshot.foreground?.let { checkControl(service, it) }
        } catch (failure: ConditionFailure) {
            refs.withheld()
            return DeviceCallOutcome.failure(failure.code, failure.message)
        }
    }
    val observation = refs.observe(snapshot, call.string("since")) {
        snapshot.foreground?.let(::appLabel)?.let { put("app", it) }
        if (secure) put("secure", true)
        shotError?.let { put("screenshotError", it) }
        fileId?.let { put("fileIds", buildJsonArray { add(JsonPrimitive(it)) }) }
    }
    return DeviceCallOutcome.success(observation)
}

/** A read with the windows of blocked apps behind the front one left out; `blocked` when the app in front is one, whose nodes are then never sent. */
internal fun ScreenActionGate.read(service: RiffetAccessibilityService, refs: ScreenRefs) =
    snapshot(AndroidScreen.read(service), refs)

internal fun ScreenActionGate.snapshot(raw: ScreenRead, refs: ScreenRefs): Pair<ScreenSnapshot, Boolean> {
    val foreground = raw.windows.firstOrNull { it.type == "app" && it.active }?.packageName ?: raw.windows.firstOrNull { it.type == "app" }?.packageName
    // Other blocked apps' windows are left out; the app in front stays, so steps judge the real foreground.
    val visible = raw.copy(windows = raw.windows.filter { it.packageName == foreground || it.type == "ime" || policies.policy(it.packageName) != AppPolicy.BLOCK })
    return refs.snapshot(visible) to (policies.policy(foreground) == AppPolicy.BLOCK)
}

internal fun ScreenActionGate.appLabel(pkg: String): String? = runCatching {
    val pm = context.packageManager
    @Suppress("DEPRECATION")
    pm.getApplicationInfo(pkg, 0).loadLabel(pm).toString()
}.getOrNull()

/** Apps the agent worked in, for the settings list; the launcher and Riffet itself are left out. */
internal fun ScreenActionGate.touch(pkg: String) {
    if (pkg == context.packageName || context.packageManager.getLaunchIntentForPackage(pkg) == null) return
    appLabel(pkg)?.let { policies.touch(pkg, it) }
}

/** Only a complete, unobstructed app tree can establish that the body lacks controls. */
internal fun ScreenRead.autoScreenshotArea(place: ForegroundPlace): RectPx? {
    if (place.displayId != 0 || place.windowId < 0 || width <= 0 || height <= 0 ||
        PluginSafetyRules.isPaymentSurface(place.packageName, place.activityName)) return null
    val window = windows.singleOrNull { it.type != "system" || it.active } ?: return null
    if (window.type != "app" || !window.active || window.truncated || window.id != place.windowId ||
        window.packageName != place.packageName) return null
    val root = window.root ?: return null
    fun ScreenNode.rect() = RectPx(left, top, right, bottom)
    fun ScreenNode.large() = left >= 0 && top >= 0 && right <= width && bottom <= height &&
        rect().let { it.width.toLong() * it.height > width.toLong() * height / 2 }
    fun body(node: ScreenNode): ScreenNode? {
        if (node.large() && (node.className == "android.webkit.WebView" ||
                node.className == "android.view.SurfaceView" || node.className == "android.view.TextureView")) return node
        return node.children.firstNotNullOfOrNull(::body)
    }
    val candidate = body(root) ?: root.takeIf { it.large() } ?: return null
    val area = candidate.rect()
    fun unsafe(node: ScreenNode): Boolean {
        if (node.password || (node.editable && node.focused)) return true
        val control = node.editable || node.checkable || node.clickable || node.longClickable ||
            !node.text.isNullOrBlank() || !node.desc.isNullOrBlank() || !node.hint.isNullOrBlank()
        if (control && (node.rect().isEmpty || (node.left < area.right && node.right > area.left &&
                node.top < area.bottom && node.bottom > area.top))) return true
        return node.children.any(::unsafe)
    }
    return area.takeUnless { unsafe(root) }
}

/** Check live, unfiltered windows too. A keyboard or overlay may have no readable root. */
private fun RiffetAccessibilityService.uncovered(id: Int, area: RectPx): Boolean {
    val content = Rect(area.left, area.top, area.right, area.bottom)
    val layers = windows
    if (layers.none { it.id == id }) return false
    return layers.all { layer ->
        val bounds = Rect().also(layer::getBoundsInScreen)
        if (layer.id == id) layer.isActive && layer.type == AccessibilityWindowInfo.TYPE_APPLICATION && bounds.contains(content)
        else layer.type == AccessibilityWindowInfo.TYPE_SYSTEM && !layer.isActive && !bounds.isEmpty && !Rect.intersects(bounds, content)
    }
}

private fun nearlyBlack(bitmap: Bitmap, area: RectPx?): Boolean {
    val bounds = area ?: RectPx(0, 0, bitmap.width, bitmap.height)
    for (i in 0 until 10) for (j in 0 until 10) {
        val pixel = bitmap.getPixel(bounds.left + (bounds.width - 1) * i / 9, bounds.top + (bounds.height - 1) * j / 9)
        if (((pixel shr 16) and 0xff) + ((pixel shr 8) and 0xff) + (pixel and 0xff) > 24) return false
    }
    return true
}

private fun jpeg(bitmap: Bitmap, area: RectPx?): DeviceFileUpload {
    val scale = minOf(1f, GATE_SHOT_EDGE.toFloat() / maxOf(bitmap.width, bitmap.height))
    val width = (bitmap.width * scale).toInt()
    val height = (bitmap.height * scale).toInt()
    // Keep the original coordinate system without exposing pixels outside the body.
    val scaled = when {
        area != null -> Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).apply {
            val source = Rect(area.left, area.top, area.right, area.bottom)
            Canvas(this).apply {
                scale(scale, scale)
                drawBitmap(bitmap, source, source, null)
            }
        }
        scale < 1f -> Bitmap.createScaledBitmap(bitmap, width, height, true)
        else -> bitmap
    }
    try {
        val out = ByteArrayOutputStream()
        scaled.compress(Bitmap.CompressFormat.JPEG, 80, out)
        return DeviceFileUpload("screen-${System.currentTimeMillis()}.jpg", "image/jpeg", Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP), scaled.width, scaled.height)
    } finally { if (scaled !== bitmap) scaled.recycle() }
}
