package riffet.android

import android.app.KeyguardManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Rect
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.os.SystemClock
import android.view.Display
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import riffet.contracts.DeviceErrorCode
import riffet.mobile.plugin.ActResult
import riffet.mobile.plugin.Actuator
import riffet.mobile.plugin.ActuatorOp
import riffet.mobile.plugin.AppScope
import riffet.mobile.plugin.CapturedFrame
import riffet.mobile.plugin.DeviceEventEnvelope
import riffet.mobile.plugin.EventPushPort
import riffet.mobile.plugin.ForegroundPlace
import riffet.mobile.plugin.FrameDiff
import riffet.mobile.plugin.GrayFrame
import riffet.mobile.plugin.HostPermission
import riffet.mobile.plugin.HostSignal
import riffet.mobile.plugin.MobilePluginHost
import riffet.mobile.plugin.MobilePluginManifest
import riffet.mobile.plugin.NodeQueryPort
import riffet.mobile.plugin.NotificationPort
import riffet.mobile.plugin.NotificationSignal
import riffet.mobile.plugin.PluginSafetyRules
import riffet.mobile.plugin.PluginStorage
import riffet.mobile.plugin.PointNorm
import riffet.mobile.plugin.PostedNotification
import riffet.mobile.plugin.RectNorm
import riffet.mobile.plugin.RectPx
import riffet.mobile.plugin.RoiChangeOutcome
import riffet.mobile.plugin.SafetyGate
import riffet.mobile.plugin.SafetyVerdict
import riffet.mobile.plugin.ScreenArbiter
import riffet.mobile.plugin.SettleMode
import riffet.mobile.plugin.SignalBus
import riffet.mobile.plugin.UiNode
import riffet.mobile.plugin.UiTreeSnapshot
import riffet.mobile.plugin.VisionPipe
import riffet.shared.AppLog
import riffet.shared.AppPolicy
import riffet.shared.DeviceControl
import riffet.shared.DeviceStop
import riffet.shared.RiskClassifier
import riffet.shared.pixel
import riffet.shared.postDeviceEvent
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.ByteArrayOutputStream
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicLong

/** Process-wide screen arbiter shared by remote `screen-agent` sessions and all mobile plugins. */
internal object HostArbiter {
    val instance = ScreenArbiter()
}

/** SharedPreferences-backed isolated storage for a single mobile plugin. */
internal class AndroidPluginStorage(context: Context, pluginId: String) : PluginStorage {
    private val prefs = context.getSharedPreferences("riffet_mobile_plugin_${pluginId.replace('.', '_')}", Context.MODE_PRIVATE)
    override fun getString(key: String): String? = prefs.getString(key, null)
    override fun putString(key: String, value: String?) {
        prefs.edit().apply { if (value == null) remove(key) else putString(key, value) }.apply()
    }
    override fun keys(): Set<String> = prefs.all.keys.toSet()
}

/** Screenshots and gestures both target the default display. An event alone cannot identify it. */
private fun AccessibilityNodeInfo.isMainAppWindow(): Boolean {
    val active = window ?: return false
    return active.isActive && active.type == AccessibilityWindowInfo.TYPE_APPLICATION &&
        (Build.VERSION.SDK_INT < Build.VERSION_CODES.R || active.displayId == Display.DEFAULT_DISPLAY)
}

/** Window events can describe a transient notification instead of the app behind it. */
internal fun RiffetAccessibilityService.activePlaceNow(): ForegroundPlace? {
    val root = rootInActiveWindow ?: return null
    if (!root.isMainAppWindow()) return null
    val pkg = root.packageName?.toString()?.takeIf { it.isNotBlank() } ?: return null
    val cached = RiffetAccessibilityService.currentPlace.value
    return cached?.takeIf { it.packageName == pkg && it.windowId == root.windowId }
        ?: ForegroundPlace(packageName = pkg, windowId = root.windowId)
}

/** Host [SignalBus] backed by [RiffetAccessibilityService] and Android lock/power state. */
internal class AndroidSignalBus(private val context: Context) : SignalBus {
    private val _locked = MutableStateFlow(isLockedNow())
    override val signals: SharedFlow<HostSignal> get() = RiffetAccessibilityService.signals
    override val currentPlace: StateFlow<ForegroundPlace?> get() = RiffetAccessibilityService.currentPlace
    override fun activePlace(): ForegroundPlace? = RiffetAccessibilityService.instance.value?.activePlaceNow()
    override val locked: StateFlow<Boolean>
        get() {
            _locked.value = isLockedNow()
            return _locked.asStateFlow()
        }

    fun isLockedNow(): Boolean {
        val keyguard = context.getSystemService(KeyguardManager::class.java)
        val power = context.getSystemService(PowerManager::class.java)
        return keyguard?.isKeyguardLocked == true || power?.isInteractive == false
    }
}

/**
 * Host [SafetyGate] bound to a specific plugin's [AppScope] and runtime override packages.
 * Combines device-level blocked apps, [PluginSafetyRules] (anti-IAP fuse), [RiskClassifier], and [DeviceStop].
 */
internal class AndroidSafetyGate(
    private val context: Context,
    private val pluginId: String,
    private val scopeProvider: () -> AppScope,
    private val enforceRiskWords: Boolean = true,
) : SafetyGate {

    override fun checkAction(
        packageName: String?,
        activityName: String?,
        visibleTexts: Iterable<String>,
        targetLabel: String?,
    ): SafetyVerdict {
        if (DeviceStop.active()) {
            return SafetyVerdict.deny(DeviceErrorCode.STOPPED, "The owner pressed stop on the device")
        }
        val blocked = if (packageName != null && DeviceControl.apps.policy(packageName) == AppPolicy.BLOCK) {
            setOf(packageName)
        } else {
            emptySet()
        }
        val verdict = PluginSafetyRules.evaluateAction(
            appScope = scopeProvider(),
            blockedPackages = blocked,
            packageName = packageName,
            activityName = activityName,
            visibleTexts = visibleTexts,
        )
        if (!verdict.allowed) {
            if (verdict.code == DeviceErrorCode.HANDOFF_REQUIRED) {
                DeviceNotices.handoff(context, packageName, packageName, targetLabel)
            }
            return verdict
        }
        if (enforceRiskWords && !targetLabel.isNullOrBlank()) {
            val risk = RiskClassifier.ofName(targetLabel)
            if (risk != null) {
                if (risk.wire == "pay") {
                    DeviceNotices.handoff(context, packageName, packageName, targetLabel)
                    return SafetyVerdict.handoff("Target '$targetLabel' looks like a payment action; handed off to owner")
                }
                return SafetyVerdict.deny(
                    DeviceErrorCode.NOT_ALLOWED,
                    "Automated plugin $pluginId cannot tap high-risk '${risk.wire}' control '$targetLabel'",
                    category = risk.wire,
                )
            }
        }
        return SafetyVerdict.OK
    }

    override fun isStopped(): Boolean = DeviceStop.active()

    override fun triggerEmergencyStop(reason: String) {
        DeviceStop.stop()
        RiffetAccessibilityService.emitSignal(HostSignal.EmergencyStopped(reason, SystemClock.uptimeMillis()))
    }
}

/**
 * Controlled [NodeQueryPort] exposing native `fastQuery` (`findByViewId`/`findByText`) and bounded
 * immutable tree capture, while keeping a small weak-ref handle map for safe [ActuatorOp.ClickNode].
 */
internal class AndroidNodeQueryPort(
    private val permitted: Boolean,
    private val safety: SafetyGate,
) : NodeQueryPort {
    private val seq = AtomicLong(1L)
    private val handleLock = Any()
    private val handles = object : LinkedHashMap<String, WeakReference<AccessibilityNodeInfo>>(256, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, WeakReference<AccessibilityNodeInfo>>?) = size > MAX_HANDLES
    }

    internal fun resolveHandle(nodeId: String): AccessibilityNodeInfo? = synchronized(handleLock) {
        handles[nodeId]?.get()
    }

    private fun register(info: AccessibilityNodeInfo): String {
        val id = "n${seq.getAndIncrement()}"
        synchronized(handleLock) { handles[id] = WeakReference(info) }
        return id
    }

    private fun foregroundAllowed(service: RiffetAccessibilityService): Boolean {
        val place = RiffetAccessibilityService.currentPlace.value
        val pkg = place?.packageName ?: service.appWindowRoots().firstOrNull()?.packageName?.toString()
        return safety.checkAction(pkg, place?.activityName).allowed
    }

    override suspend fun findByViewId(viewId: String): List<UiNode> {
        if (!permitted) return emptyList()
        val service = RiffetAccessibilityService.instance.value ?: return emptyList()
        if (!foregroundAllowed(service)) return emptyList()
        val (w, h) = AndroidScreen.size(service)
        return service.fastFindByViewId(viewId).map { toUiNode(it, w, h, depth = 0, indexInParent = 0, parentId = null, childIds = emptyList()) }
    }

    override suspend fun findByText(text: String): List<UiNode> {
        if (!permitted) return emptyList()
        val service = RiffetAccessibilityService.instance.value ?: return emptyList()
        if (!foregroundAllowed(service)) return emptyList()
        val (w, h) = AndroidScreen.size(service)
        return service.fastFindByText(text).map { toUiNode(it, w, h, depth = 0, indexInParent = 0, parentId = null, childIds = emptyList()) }
    }

    override suspend fun captureActiveTree(maxNodes: Int, maxDepth: Int): UiTreeSnapshot? {
        if (!permitted) return null
        val service = RiffetAccessibilityService.instance.value ?: return null
        if (!foregroundAllowed(service)) return null
        // An IME event can be newer than the app window whose nodes we are reading.
        val place = service.activePlaceNow() ?: return null
        if (!safety.checkAction(place.packageName, place.activityName).allowed) return null
        val root = service.appWindowRoots().firstOrNull() ?: return null
        if (!root.isMainAppWindow() || root.windowId != place.windowId || root.packageName?.toString() != place.packageName) return null
        val (w, h) = AndroidScreen.size(service)
        val map = LinkedHashMap<String, UiNode>(256)
        val budget = intArrayOf(maxNodes.coerceIn(1, 4000))
        val capDepth = maxDepth.coerceIn(1, 80)

        fun visit(info: AccessibilityNodeInfo, parentId: String?, depth: Int, index: Int): String {
            budget[0]--
            val myId = register(info)
            val childIds = if (depth >= capDepth) emptyList() else buildList {
                for (i in 0 until info.childCount) {
                    if (budget[0] <= 0) break
                    val child = runCatching { info.getChild(i) }.getOrNull() ?: continue
                    if (!child.isVisibleToUser) continue
                    add(visit(child, myId, depth + 1, i))
                }
            }
            map[myId] = toUiNode(info, w, h, depth, index, parentId, childIds, preAssignedId = myId)
            return myId
        }

        val rootId = visit(root, null, 0, 0)
        if (!root.isMainAppWindow() || service.activePlaceNow() != place || !safety.checkAction(place.packageName, place.activityName).allowed) return null
        return UiTreeSnapshot(
            place = place,
            screenWidth = w,
            screenHeight = h,
            rootId = rootId,
            nodes = map,
            capturedAtMs = SystemClock.uptimeMillis(),
        )
    }

    @Suppress("DEPRECATION")
    private fun toUiNode(
        info: AccessibilityNodeInfo,
        screenWidth: Int,
        screenHeight: Int,
        depth: Int,
        indexInParent: Int,
        parentId: String?,
        childIds: List<String>,
        preAssignedId: String? = null,
    ): UiNode {
        val rect = Rect().also(info::getBoundsInScreen)
        val norm = RectNorm(
            left = normCoord(rect.left, screenWidth),
            top = normCoord(rect.top, screenHeight),
            right = normCoord(rect.right, screenWidth),
            bottom = normCoord(rect.bottom, screenHeight),
        )
        return UiNode(
            id = preAssignedId ?: register(info),
            packageName = info.packageName?.toString(),
            className = info.className?.toString(),
            text = info.text?.toString(),
            desc = info.contentDescription?.toString(),
            viewId = info.viewIdResourceName,
            bounds = RectPx(rect.left, rect.top, rect.right, rect.bottom),
            normBounds = norm,
            clickable = info.isClickable,
            longClickable = info.isLongClickable,
            editable = info.isEditable,
            scrollable = info.isScrollable,
            checkable = info.isCheckable,
            checked = info.isChecked,
            enabled = info.isEnabled,
            visibleToUser = info.isVisibleToUser,
            depth = depth,
            indexInParent = indexInParent,
            childCount = info.childCount,
            parentId = parentId,
            childIds = childIds,
        )
    }

    private fun normCoord(px: Int, span: Int): Int =
        if (span <= 1) 0 else ((px.toLong() * 999L) / (span - 1).toLong()).toInt().coerceIn(0, 999)

    companion object {
        private const val MAX_HANDLES = 512
    }
}

/** On-demand [VisionPipe] backed by API 30+ `AccessibilityService.takeScreenshot` with fast luma downsampling. */
internal class AndroidVisionPipe(
    private val permitted: Boolean,
    private val safety: SafetyGate,
) : VisionPipe {

    override suspend fun capture(maxEdge: Int, includeJpeg: Boolean, includeLuma: Boolean): CapturedFrame? {
        if (!permitted || Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null
        val service = RiffetAccessibilityService.instance.value ?: return null
        val place = service.activePlaceNow() ?: return null
        if (!safety.checkAction(place.packageName, place.activityName).allowed) return null
        val now = SystemClock.uptimeMillis()
        return when (val shot = service.screenshot()) {
            RiffetAccessibilityService.Shot.Secure -> CapturedFrame(null, 0, 0, null, now, secure = true)
            is RiffetAccessibilityService.Shot.Failed -> null
            is RiffetAccessibilityService.Shot.Ok -> try {
                withContext(Dispatchers.Default) {
                    val bmp = shot.bitmap
                    if (service.activePlaceNow() != place) return@withContext null
                    val luma = if (includeLuma) downsampleLuma(bmp, now) else null
                    val (jpegBytes, outW, outH) = if (includeJpeg) encodeJpeg(bmp, maxEdge.coerceIn(256, 1600)) else Triple(null, bmp.width, bmp.height)
                    CapturedFrame(jpegBytes, outW, outH, luma, now, secure = false)
                }
            } finally {
                shot.bitmap.recycle()
            }
        }
    }

    override suspend fun waitFrameStable(
        roi: RectNorm,
        maxChangedRatio: Double,
        stableMs: Long,
        pollIntervalMs: Long,
        timeoutMs: Long,
    ): CapturedFrame? {
        if (!permitted) return null
        val start = SystemClock.uptimeMillis()
        val deadline = start + timeoutMs.coerceIn(300L, 30_000L)
        var prev = capture(includeJpeg = false, includeLuma = true) ?: return null
        if (prev.secure || prev.luma == null) return prev
        var stableSince = SystemClock.uptimeMillis()

        while (SystemClock.uptimeMillis() < deadline) {
            if (DeviceStop.active()) return null
            delay(pollIntervalMs.coerceIn(350L, 2000L))
            val cur = capture(includeJpeg = false, includeLuma = true) ?: break
            if (cur.secure || cur.luma == null) return cur
            val diff = FrameDiff.compare(prev.luma!!, cur.luma!!, roi)
            val now = SystemClock.uptimeMillis()
            if (diff.changedRatio <= maxChangedRatio) {
                if (now - stableSince >= stableMs) {
                    return capture(includeJpeg = true, includeLuma = true) ?: cur
                }
            } else {
                stableSince = now
            }
            prev = cur
        }
        return capture(includeJpeg = true, includeLuma = true) ?: prev
    }

    override suspend fun waitRoiChange(
        baseline: GrayFrame?,
        rois: List<RectNorm>,
        minChangedRatio: Double,
        stableAfterChangeMs: Long,
        pollIntervalMs: Long,
        timeoutMs: Long,
    ): RoiChangeOutcome {
        if (!permitted) return RoiChangeOutcome(changed = false, timedOut = false)
        val start = SystemClock.uptimeMillis()
        val deadline = start + timeoutMs.coerceIn(500L, 120_000L)
        val watchRois = rois.ifEmpty { listOf(RectNorm.FULL) }
        val base = baseline ?: capture(includeJpeg = false, includeLuma = true)?.luma
            ?: return RoiChangeOutcome(changed = false, elapsedMs = SystemClock.uptimeMillis() - start)

        while (SystemClock.uptimeMillis() < deadline) {
            if (DeviceStop.active()) return RoiChangeOutcome(changed = false, elapsedMs = SystemClock.uptimeMillis() - start)
            delay(pollIntervalMs.coerceIn(350L, 3000L))
            val cur = capture(includeJpeg = false, includeLuma = true) ?: continue
            if (cur.secure || cur.luma == null) {
                return RoiChangeOutcome(changed = false, frame = cur, elapsedMs = SystemClock.uptimeMillis() - start)
            }
            var bestIdx = -1
            var bestRatio = 0.0
            for ((idx, roi) in watchRois.withIndex()) {
                val r = FrameDiff.compare(base, cur.luma!!, roi).changedRatio
                if (r > bestRatio) {
                    bestRatio = r
                    bestIdx = idx
                }
            }
            if (bestRatio >= minChangedRatio) {
                val settled = if (stableAfterChangeMs > 0L) {
                    waitFrameStable(
                        roi = RectNorm.FULL,
                        stableMs = stableAfterChangeMs,
                        timeoutMs = (deadline - SystemClock.uptimeMillis()).coerceIn(600L, 5000L),
                    ) ?: capture(includeJpeg = true, includeLuma = true)
                } else {
                    capture(includeJpeg = true, includeLuma = true)
                }
                return RoiChangeOutcome(
                    changed = true,
                    triggeredRoiIndex = bestIdx,
                    diffRatio = bestRatio,
                    frame = settled,
                    elapsedMs = SystemClock.uptimeMillis() - start,
                    timedOut = false,
                )
            }
        }
        return RoiChangeOutcome(
            changed = false,
            frame = capture(includeJpeg = true, includeLuma = true),
            elapsedMs = SystemClock.uptimeMillis() - start,
            timedOut = true,
        )
    }

    private fun downsampleLuma(bitmap: Bitmap, timestampMs: Long): GrayFrame {
        val longEdge = maxOf(bitmap.width, bitmap.height)
        val scale = minOf(1f, LUMA_EDGE.toFloat() / longEdge.coerceAtLeast(1))
        val w = (bitmap.width * scale).toInt().coerceAtLeast(1)
        val h = (bitmap.height * scale).toInt().coerceAtLeast(1)
        val small = if (scale < 1f) Bitmap.createScaledBitmap(bitmap, w, h, true) else bitmap
        val pixels = IntArray(w * h)
        small.getPixels(pixels, 0, w, 0, 0, w, h)
        if (small !== bitmap) small.recycle()
        val luma = ByteArray(w * h)
        for (i in pixels.indices) {
            val c = pixels[i]
            val r = (c ushr 16) and 0xFF
            val g = (c ushr 8) and 0xFF
            val b = c and 0xFF
            luma[i] = ((77 * r + 150 * g + 29 * b) ushr 8).toByte()
        }
        return GrayFrame(w, h, luma, timestampMs)
    }

    private fun encodeJpeg(bitmap: Bitmap, maxEdge: Int): Triple<ByteArray, Int, Int> {
        val longEdge = maxOf(bitmap.width, bitmap.height)
        val scale = minOf(1f, maxEdge.toFloat() / longEdge.coerceAtLeast(1))
        val scaled = if (scale < 1f) {
            Bitmap.createScaledBitmap(bitmap, (bitmap.width * scale).toInt().coerceAtLeast(1), (bitmap.height * scale).toInt().coerceAtLeast(1), true)
        } else {
            bitmap
        }
        val out = ByteArrayOutputStream()
        scaled.compress(Bitmap.CompressFormat.JPEG, 80, out)
        val res = Triple(out.toByteArray(), scaled.width, scaled.height)
        if (scaled !== bitmap) scaled.recycle()
        return res
    }

    companion object {
        private const val LUMA_EDGE = 160
    }
}

/**
 * Host [Actuator] enforcing [HostPermission], [SafetyGate], clipboard preservation on paste fallback,
 * continuous Bezier/multi-touch gestures, and unified [SettleMode] waiting.
 */
internal class AndroidActuator(
    private val context: Context,
    private val permissions: Set<HostPermission>,
    private val safety: SafetyGate,
    private val nodes: AndroidNodeQueryPort,
    private val vision: VisionPipe,
) : Actuator {
    override val supportsGuardedTargets: Boolean = true
    override fun supportsWebOrigin(packageName: String): Boolean = browserAddressId(packageName) != null &&
        HostPermission.NODES_QUERY in permissions && HostPermission.ACT_DISCRETE in permissions && HostPermission.ACT_GESTURE in permissions

    override suspend fun perform(
        op: ActuatorOp,
        settle: SettleMode,
        settleTimeoutMs: Long,
        settleRoi: RectNorm,
    ): ActResult {
        val service = RiffetAccessibilityService.instance.value
            ?: return ActResult.failure(DeviceErrorCode.CAPABILITY_MISSING, "The accessibility service is off on this device")

        val place = service.activePlaceNow()
        val activePkg = place?.packageName
        val activeAct = place?.activityName

        val requiredPerm = when (op) {
            is ActuatorOp.TapPoint, is ActuatorOp.LongPressPoint, is ActuatorOp.DragStroke, is ActuatorOp.MultiTouch -> HostPermission.ACT_GESTURE
            is ActuatorOp.ClickNode, is ActuatorOp.SetText, is ActuatorOp.GlobalAction -> HostPermission.ACT_DISCRETE
            is ActuatorOp.LaunchApp, is ActuatorOp.OpenDeepLink -> HostPermission.APP_LAUNCH
        }
        if (requiredPerm !in permissions) {
            return ActResult.failure(DeviceErrorCode.NOT_ALLOWED, "Plugin lacks permission '${requiredPerm.wire}'")
        }
        if (place == null && requiredPerm != HostPermission.APP_LAUNCH && op !is ActuatorOp.GlobalAction) {
            return ActResult.failure(DeviceErrorCode.NOT_ALLOWED, "No active app window on the main display")
        }

        val targetPkg = when (op) {
            is ActuatorOp.LaunchApp -> op.packageName
            is ActuatorOp.OpenDeepLink -> op.packageName ?: activePkg
            else -> activePkg
        }
        val targetLabel = when (op) {
            is ActuatorOp.TapPoint -> op.targetLabel
            is ActuatorOp.LongPressPoint -> op.targetLabel
            is ActuatorOp.DragStroke -> op.targetLabel
            is ActuatorOp.MultiTouch -> op.targetLabel
            is ActuatorOp.ClickNode -> op.targetLabel
            else -> null
        }

        val frame = when (op) {
            is ActuatorOp.TapPoint -> op.frame
            is ActuatorOp.DragStroke -> op.frame
            else -> null
        }
        if (frame != null && (frame.exitOnly || frame.entryLabel != null || frame.roundLabel != null || frame.pageLabel != null || frame.webHost != null)) {
            if (op !is ActuatorOp.TapPoint || place == null || HostPermission.NODES_QUERY !in permissions ||
                HostPermission.ACT_DISCRETE !in permissions) {
                return ActResult.failure(DeviceErrorCode.NOT_ALLOWED, "A verified button requires host node access")
            }
            return service.performVerifiedTap(frame, op.point, place, safety)
        }

        if (op !is ActuatorOp.GlobalAction) {
            val quickTexts = collectQuickOverlayTexts(service)
            val verdict = safety.checkAction(targetPkg, activeAct, quickTexts, targetLabel)
            if (!verdict.allowed) {
                return ActResult.failure(verdict.code ?: DeviceErrorCode.NOT_ALLOWED, verdict.reason ?: "Blocked by safety kernel")
            }
        }

        val (width, height) = AndroidScreen.size(service)
        if (frame != null) {
            frame.rejection(service.activePlaceNow())?.let { return it }
            currentCoroutineContext().ensureActive()
        }
        val ok = when (op) {
            is ActuatorOp.TapPoint -> {
                val p = op.point.clamp()
                service.tap(pixel(p.x, width).toFloat(), pixel(p.y, height).toFloat(), op.holdMs.coerceIn(1L, 5000L))
            }
            is ActuatorOp.LongPressPoint -> {
                val p = op.point.clamp()
                service.tap(pixel(p.x, width).toFloat(), pixel(p.y, height).toFloat(), op.holdMs.coerceIn(300L, 5000L))
            }
            is ActuatorOp.DragStroke -> service.dispatchStrokes(listOf(op.stroke))
            is ActuatorOp.MultiTouch -> service.dispatchStrokes(op.strokes)
            is ActuatorOp.ClickNode -> clickNode(service, op.nodeId, op.fallbackPoint, width, height)
            is ActuatorOp.SetText -> setTextPreservingClipboard(service, op.nodeId, op.text, op.submit)
            is ActuatorOp.GlobalAction -> service.performGlobalNav(op.action)
            is ActuatorOp.LaunchApp -> launchApp(service, op.packageName)
            is ActuatorOp.OpenDeepLink -> openDeepLink(service, op.uri, op.packageName)
        }
        if (!ok) {
            return ActResult.failure(DeviceErrorCode.FAILED, "Device did not deliver ${op::class.simpleName}")
        }

        settleAfter(settle, settleTimeoutMs, settleRoi)
        return ActResult.success()
    }

    private suspend fun clickNode(
        service: RiffetAccessibilityService,
        nodeId: String,
        fallbackPoint: PointNorm?,
        width: Int,
        height: Int,
    ): Boolean {
        var current = nodes.resolveHandle(nodeId)
        var depth = 0
        while (current != null && depth < 6) {
            if (current.isClickable && current.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return true
            current = current.parent
            depth++
        }
        val pt = fallbackPoint?.clamp() ?: return false
        return service.tap(pixel(pt.x, width).toFloat(), pixel(pt.y, height).toFloat(), 40L)
    }

    private suspend fun setTextPreservingClipboard(
        service: RiffetAccessibilityService,
        nodeId: String?,
        text: String,
        submit: Boolean,
    ): Boolean {
        val node = nodeId?.let(nodes::resolveHandle)
            ?: service.rootInActiveWindow?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
            ?: return false
        if (!node.isFocused) node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
        var written = node.performAction(
            AccessibilityNodeInfo.ACTION_SET_TEXT,
            Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) },
        )
        if (!written) {
            written = pasteWithRestore(context, node, text)
        }
        if (!written) return false
        if (submit && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            node.refresh()
            node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)
        }
        return true
    }

    private suspend fun launchApp(service: RiffetAccessibilityService, packageName: String): Boolean {
        val intent = context.packageManager.getLaunchIntentForPackage(packageName)
            ?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) ?: return false
        return runCatching {
            withContext(Dispatchers.Main) { service.startActivity(intent) }
        }.isSuccess
    }

    private suspend fun openDeepLink(service: RiffetAccessibilityService, uri: String, packageName: String?): Boolean {
        val parsed = runCatching { Uri.parse(uri) }.getOrNull() ?: return false
        val scheme = parsed.scheme?.lowercase() ?: return false
        if (scheme in setOf("file", "content", "javascript")) return false
        val intent = Intent(Intent.ACTION_VIEW, parsed).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (!packageName.isNullOrBlank()) setPackage(packageName)
        }
        return runCatching {
            withContext(Dispatchers.Main) { service.startActivity(intent) }
        }.isSuccess
    }

    private suspend fun settleAfter(mode: SettleMode, timeoutMs: Long, roi: RectNorm) {
        when (mode) {
            SettleMode.NONE -> Unit
            SettleMode.DELAY -> delay(timeoutMs.coerceIn(10L, 10_000L))
            SettleMode.A11Y_QUIET -> {
                delay(120L)
                val end = SystemClock.uptimeMillis() + timeoutMs.coerceIn(200L, 10_000L)
                while (SystemClock.uptimeMillis() < end) {
                    if (SystemClock.uptimeMillis() - RiffetAccessibilityService.lastEventAt >= 300L) break
                    delay(50L)
                }
            }
            SettleMode.FRAME_STABLE -> {
                vision.waitFrameStable(roi = roi, timeoutMs = timeoutMs.coerceIn(500L, 15_000L))
            }
        }
    }
}

/** Samples up to 24 visible text snippets from active window for fast anti-IAP checks. */
internal fun collectQuickOverlayTexts(service: RiffetAccessibilityService): List<String> {
    val root = service.rootInActiveWindow ?: return emptyList()
    val texts = ArrayList<String>(16)
    val queue = ArrayDeque<AccessibilityNodeInfo>()
    queue.add(root)
    var visited = 0
    while (queue.isNotEmpty() && visited < 40 && texts.size < 24) {
        val n = queue.removeFirst()
        visited++
        n.text?.toString()?.takeIf { it.isNotBlank() && it.length <= 40 }?.let(texts::add)
        n.contentDescription?.toString()?.takeIf { it.isNotBlank() && it.length <= 40 }?.let(texts::add)
        for (i in 0 until minOf(n.childCount, 8)) {
            runCatching { n.getChild(i) }.getOrNull()?.let(queue::addLast)
        }
    }
    return texts
}

/** Pastes [text] via clipboard and restores the owner's previous clipboard contents afterwards. */
internal suspend fun pasteWithRestore(context: Context, node: AccessibilityNodeInfo, text: String): Boolean {
    val cm = context.getSystemService(ClipboardManager::class.java) ?: return false
    return withContext(Dispatchers.Main) {
        val saved = runCatching { cm.primaryClip }.getOrElse { return@withContext false }
        // Since Android 10 a background read can return null even when the owner copied something.
        if (saved == null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) return@withContext false
        ensureActive()
        cm.setPrimaryClip(ClipData.newPlainText("Riffet", text))
        val stamp = runCatching { cm.primaryClipDescription?.timestamp }.getOrNull()
        try {
            ensureActive()
            val length = node.text?.length ?: 0
            node.performAction(
                AccessibilityNodeInfo.ACTION_SET_SELECTION,
                Bundle().apply {
                    putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, 0)
                    putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, length)
                },
            )
            ensureActive()
            val pasted = node.performAction(AccessibilityNodeInfo.ACTION_PASTE)
            delay(180L)
            pasted
        } finally {
            // Keep cleanup on Main even on disconnect. A later copy belongs to the owner.
            runCatching {
                val current = cm.primaryClipDescription
                if (stamp != null && current?.timestamp == stamp && current.label?.toString() == "Riffet") {
                    if (saved != null) cm.setPrimaryClip(saved)
                    else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) cm.clearPrimaryClip()
                    else cm.setPrimaryClip(ClipData.newPlainText("", ""))
                }
            }
        }
    }
}

/** Host [NotificationPort] backed by optional [RiffetNotificationListenerService]. */
internal class AndroidNotificationPort(
    private val permissions: Set<HostPermission>,
    private val safety: SafetyGate,
) : NotificationPort {
    override val available: Boolean
        get() = HostPermission.NOTIFICATIONS_READ in permissions && RiffetNotificationListenerService.instance != null

    override val events: SharedFlow<NotificationSignal>
        get() = RiffetNotificationListenerService.events

    override suspend fun activeNotifications(): List<PostedNotification> {
        if (HostPermission.NOTIFICATIONS_READ !in permissions) return emptyList()
        val service = RiffetNotificationListenerService.instance ?: return emptyList()
        return service.snapshotActive().filter { n -> safety.checkAction(n.packageName, null).allowed }
    }

    override suspend fun reply(key: String, text: String): ActResult {
        if (HostPermission.NOTIFICATIONS_REPLY !in permissions) {
            return ActResult.failure(DeviceErrorCode.NOT_ALLOWED, "Plugin lacks notifications.reply permission")
        }
        val service = RiffetNotificationListenerService.instance
            ?: return ActResult.failure(DeviceErrorCode.CAPABILITY_MISSING, "Notification listener is not connected")
        val target = service.snapshotActive().firstOrNull { it.key == key }
            ?: return ActResult.failure(DeviceErrorCode.FAILED, "Notification '$key' not found")
        val verdict = safety.checkAction(target.packageName, null)
        if (!verdict.allowed) {
            return ActResult.failure(verdict.code ?: DeviceErrorCode.NOT_ALLOWED, verdict.reason ?: "Blocked by safety kernel")
        }
        return service.sendDirectReply(key, text)
    }

    override suspend fun dismiss(key: String): ActResult {
        if (HostPermission.NOTIFICATIONS_READ !in permissions) {
            return ActResult.failure(DeviceErrorCode.NOT_ALLOWED, "Plugin lacks notifications.read permission")
        }
        val service = RiffetNotificationListenerService.instance
            ?: return ActResult.failure(DeviceErrorCode.CAPABILITY_MISSING, "Notification listener is not connected")
        return service.dismissNotification(key)
    }
}

/** Proactive Phone -> Server push port calling `POST /api/devices/me/events`. */
internal class AndroidEventPushPort(
    private val permitted: Boolean,
) : EventPushPort {
    override suspend fun push(event: DeviceEventEnvelope): Boolean {
        if (!permitted || !DeviceControl.allowed.value) return false
        val api = RiffetHost.connection.apiOrNull() ?: return false
        val body = buildJsonObject {
            put("pluginId", event.pluginId)
            put("kind", event.kind)
            put("payload", event.payload)
            event.sessionId?.let { put("sessionId", it) }
            put("createdAtMs", event.createdAtMs)
        }
        return runCatching {
            api.postDeviceEvent(body)
            true
        }.onFailure { err ->
            AppLog.log("event-push", "push ${event.pluginId}/${event.kind} failed: ${err.message}")
        }.getOrDefault(false)
    }
}

/** Concrete [MobilePluginHost] bound to a single registered plugin. */
internal class AndroidMobilePluginHost(
    context: Context,
    manifest: MobilePluginManifest,
    scopeProvider: () -> AppScope = { manifest.appScope },
    enforceRiskWords: Boolean = true,
) : MobilePluginHost {
    override val pluginId: String = manifest.id
    override val signals = AndroidSignalBus(context)
    override val arbiter: ScreenArbiter = HostArbiter.instance
    override val safety: SafetyGate = AndroidSafetyGate(context, manifest.id, scopeProvider, enforceRiskWords)
    override val realtimeCanvas = if (HostPermission.REALTIME_CANVAS in manifest.permissions) {
        AndroidRealtimeCanvas(context, signals, safety)
    } else null
    private val nodePort = AndroidNodeQueryPort(HostPermission.NODES_QUERY in manifest.permissions, safety)
    override val nodes: NodeQueryPort = nodePort
    override val vision: VisionPipe = AndroidVisionPipe(HostPermission.VISION_CAPTURE in manifest.permissions, safety)
    override val actuator: Actuator = AndroidActuator(context, manifest.permissions, safety, nodePort, vision)
    override val storage: PluginStorage = AndroidPluginStorage(context, manifest.id)
    override val notifications: NotificationPort = AndroidNotificationPort(manifest.permissions, safety)
    override val eventPush: EventPushPort = AndroidEventPushPort(HostPermission.EVENT_PUSH in manifest.permissions)
    override val clockMs: () -> Long = { System.currentTimeMillis() }
    override fun log(message: String) = AppLog.log("plugin:$pluginId", message)
}
