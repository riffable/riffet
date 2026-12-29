package riffet.android

import android.graphics.Bitmap
import android.os.Build
import android.util.Base64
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
import riffet.shared.AppPolicy
import riffet.shared.RiffetApi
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
    var raw = AndroidScreen.read(service)
    if (call.bool("includeScreenshot") != true) {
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
    if (call.bool("includeScreenshot") == true) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            shotError = "Screenshots need Android 11 or later"
        } else {
            when (val shot = service.screenshot()) {
                is RiffetAccessibilityService.Shot.Ok -> {
                    if (nearlyBlack(shot.bitmap)) secure = true
                    else fileId = api.uploadDeviceCallFile(call.callId, withContext(Dispatchers.Default) { jpeg(shot.bitmap) }).fileId
                    shot.bitmap.recycle()
                }
                RiffetAccessibilityService.Shot.Secure -> secure = true
                is RiffetAccessibilityService.Shot.Failed -> shotError = shot.message
            }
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

private fun nearlyBlack(bitmap: Bitmap): Boolean {
    for (i in 0 until 10) for (j in 0 until 10) {
        val pixel = bitmap.getPixel((bitmap.width - 1) * i / 9, (bitmap.height - 1) * j / 9)
        if (((pixel shr 16) and 0xff) + ((pixel shr 8) and 0xff) + (pixel and 0xff) > 24) return false
    }
    return true
}

private fun jpeg(bitmap: Bitmap): DeviceFileUpload {
    val scale = minOf(1f, GATE_SHOT_EDGE.toFloat() / maxOf(bitmap.width, bitmap.height))
    val scaled = if (scale < 1f) Bitmap.createScaledBitmap(bitmap, (bitmap.width * scale).toInt(), (bitmap.height * scale).toInt(), true) else bitmap
    val out = ByteArrayOutputStream()
    scaled.compress(Bitmap.CompressFormat.JPEG, 80, out)
    val upload = DeviceFileUpload("screen-${System.currentTimeMillis()}.jpg", "image/jpeg", Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP), scaled.width, scaled.height)
    if (scaled !== bitmap) scaled.recycle()
    return upload
}
