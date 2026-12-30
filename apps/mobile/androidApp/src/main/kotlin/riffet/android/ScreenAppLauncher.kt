package riffet.android

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import riffet.contracts.DeviceCall
import riffet.contracts.DeviceCallOutcome
import riffet.contracts.DeviceCapability
import riffet.contracts.DeviceErrorCode
import riffet.shared.AppPolicy
import riffet.shared.ScreenRefs
import java.net.URI
import java.net.URISyntaxException

private val applicationId = Regex("[a-zA-Z][a-zA-Z0-9_]*(?:\\.[a-zA-Z][a-zA-Z0-9_]*)+")

/** A bad link must never turn into an app-only launch, a name lookup or a default-handler launch. */
internal fun JsonObject.validOpenTarget(): Boolean {
    if (keys.any { it != "package" && it != "url" && it != "observe" }) return false
    val pkg = this["package"] as? JsonPrimitive ?: return false
    if (!pkg.isString || pkg.content.length > 255 || !applicationId.matches(pkg.content)) return false
    if ("observe" in this && this["observe"] != JsonPrimitive(true) && this["observe"] != JsonPrimitive(false)) return false
    if ("url" !in this) return true
    val url = this["url"] as? JsonPrimitive ?: return false
    return url.isString && webAddress(url.content) != null
}

internal fun webAddress(text: String): URI? {
    val uri = try { URI(text) } catch (_: URISyntaxException) { return null }
    if (uri.scheme != "https" && uri.scheme != "http") return null
    val host = uri.host ?: return null
    if (uri.rawUserInfo != null || (uri.port != -1 && uri.port !in 1..65535)) return null
    val authority = if (uri.port == -1) host else "$host:${uri.port}"
    return uri.takeIf { it.rawAuthority == authority }
}

internal suspend fun ScreenActionGate.launch(
    service: RiffetAccessibilityService,
    refs: ScreenRefs,
    call: DeviceCall,
): DeviceCallOutcome {
    val directed = call.capability == DeviceCapability.APP_OPEN
    if (directed && !call.args.validOpenTarget()) return invalid("Expected an exact package and an optional HTTP(S) URL")
    val name = call.string("name")
    val pkg = call.string("package")
        ?: name?.let { n ->
            val apps = launchable()
            (apps.firstOrNull { it.second.equals(n, ignoreCase = true) } ?: apps.firstOrNull { it.second.contains(n, ignoreCase = true) })?.first
        }
        ?: return invalid(if (name != null) "No app named $name; list the apps" else "package or name is required")
    if (policies.policy(pkg) == AppPolicy.BLOCK) return DeviceCallOutcome.failure(DeviceErrorCode.NOT_ALLOWED, "The owner blocks control of ${appLabel(pkg) ?: pkg} on this device")
    val pm = context.packageManager
    val launcher = pm.getLaunchIntentForPackage(pkg)
        ?: return invalid("$pkg is not installed or cannot be opened")
    if (directed && (pkg == context.packageName || launcher.component?.packageName != pkg)) {
        return invalid("The target package cannot be opened")
    }
    val url = if (directed) call.string("url") else null
    val intent = if (url == null) launcher else {
        val view = Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE).setPackage(pkg)
        if (view.resolveActivity(pm)?.packageName != pkg) return invalid("The selected app cannot open this link")
        view
    }
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    // A bound accessibility service may start activities from the background.
    refs.withheld()
    try {
        withContext(Dispatchers.Main) {
            ensureActive()
            checkControl(service, pkg)
            service.startActivity(intent)
        }
    } catch (failure: ConditionFailure) {
        return DeviceCallOutcome.failure(failure.code, failure.message)
    } catch (_: ActivityNotFoundException) {
        return invalid("The target app is no longer available")
    } catch (_: SecurityException) {
        return DeviceCallOutcome.failure(DeviceErrorCode.NOT_ALLOWED, "Android blocked the launch")
    }
    val end = SystemClock.uptimeMillis() + GATE_LAUNCH_MILLIS
    var front = false
    while (SystemClock.uptimeMillis() < end) {
        delay(200)
        if (service.rootInActiveWindow?.packageName?.toString() == pkg) {
            front = true
            break
        }
    }
    val settleUntil = SystemClock.uptimeMillis() + GATE_SETTLE_MAX_MILLIS
    val quiet = front && waitQuiet(GATE_SETTLE_QUIET_MILLIS, GATE_SETTLE_MAX_MILLIS)
    // An app that shows for a moment and closes again (or a chooser such as a dual-app picker in
    // front of it) is not in front: judge after settling, and say what is.
    val label = appLabel(pkg) ?: pkg
    if (pkg != context.packageName) policies.touch(pkg, label)
    val changes = service.screenRevision
    val readStart = SystemClock.uptimeMillis()
    var attempts = 0
    var revision = changes.value
    val snapshot = if (quiet && call.bool("observe") == true) {
        // A failed optional read must not turn a completed launch into a retry.
        try {
            val window = awaitLaunchWindows(
                changes, { settleUntil - SystemClock.uptimeMillis() }, GATE_EVENT_LAG_MILLIS,
                settled = { waitQuiet(GATE_SETTLE_QUIET_MILLIS, settleUntil - SystemClock.uptimeMillis()) },
            ) {
                if (!canObserve(service, pkg) || service.rootInActiveWindow?.packageName?.toString() != pkg) return@awaitLaunchWindows null
                attempts++
                AndroidScreen.read(service)
            }
            window?.let { (version, read) ->
                revision = version
                refs.launchSnapshot(read, pkg)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }
    } else null
    currentCoroutineContext().ensureActive()
    try {
        checkControl(service, pkg)
    } catch (failure: ConditionFailure) {
        return DeviceCallOutcome.failure(failure.code, "Launch was sent. ${failure.message}")
    }
    val actual = service.rootInActiveWindow?.packageName?.toString()
    front = actual == pkg
    if (BuildConfig.BUILD_TYPE == "benchmark" && call.bool("observe") == true) {
        android.util.Log.i("ControlStep", "launchQuiet=$quiet front=$front reads=$attempts candidate=${snapshot != null} changed=${revision != changes.value} readMs=${SystemClock.uptimeMillis() - readStart}")
    }
    return DeviceCallOutcome.success(buildJsonObject {
        put("package", pkg)
        put("app", label)
        put("foreground", front)
        if (front && snapshot != null && revision == changes.value && canObserve(service, pkg) &&
            SystemClock.uptimeMillis() - RiffetAccessibilityService.lastEventAt >= GATE_SETTLE_QUIET_MILLIS) {
            put("observation", refs.observe(snapshot, null))
        }
        if (!front && actual != null) {
            put("frontPackage", actual)
            appLabel(actual)?.let { put("frontApp", it) }
        }
    })
}

internal fun ScreenActionGate.listApps(query: String?): DeviceCallOutcome {
    val apps = launchable().filter { (pkg, label) -> query == null || label.contains(query, true) || pkg.contains(query, true) }.take(GATE_MAX_APPS)
    return DeviceCallOutcome.success(buildJsonObject {
        put("apps", buildJsonArray {
            for ((pkg, label) in apps) add(buildJsonObject {
                put("package", pkg)
                put("app", label)
                if (policies.policy(pkg) == AppPolicy.BLOCK) {
                    put("blocked", true)
                } else if (pkg == query) {
                    val pm = context.packageManager
                    @Suppress("DEPRECATION")
                    val version = runCatching { pm.getPackageInfo(pkg, 0).versionName }.getOrNull()
                    version?.takeIf { it.isNotBlank() }?.let { put("versionName", it) }
                    @Suppress("DEPRECATION")
                    val installer = runCatching {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) pm.getInstallSourceInfo(pkg).installingPackageName
                        else pm.getInstallerPackageName(pkg)
                    }.getOrNull()
                    installer?.takeIf { it.isNotBlank() && policies.policy(it) != AppPolicy.BLOCK }
                        ?.let { put("installerPackage", it) }
                }
            })
        })
    })
}

/** Launcher apps as (package, label), by label. */
private fun ScreenActionGate.launchable(): List<Pair<String, String>> {
    val pm = context.packageManager
    val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
    @Suppress("DEPRECATION")
    return pm.queryIntentActivities(intent, 0).map { it.activityInfo.packageName to it.loadLabel(pm).toString() }
        .filter { it.first != context.packageName }.distinctBy { it.first }.sortedBy { it.second.lowercase() }
}
