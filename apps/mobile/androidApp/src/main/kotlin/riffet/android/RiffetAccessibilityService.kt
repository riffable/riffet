package riffet.android

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.accessibilityservice.GestureDescription
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.PixelFormat
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.view.Display
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import androidx.annotation.RequiresApi
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import riffet.mobile.plugin.ForegroundPlace
import riffet.mobile.plugin.GlobalNavAction
import riffet.mobile.plugin.HostSignal
import riffet.mobile.plugin.StrokeSpec
import riffet.shared.AppLog
import riffet.shared.pixel
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.resume

/**
 * The T1 accessibility service (docs/DEVICES.md §4): reads the main display's windows, injects
 * gestures and takes screenshots for [ScreenActionGate], which is the only caller. It reports
 * nothing anywhere on its own; events only mark when the screen last changed. After Mika's
 * `ScreenAccessibility` (Apache-2.0, see NOTICE).
 */
class RiffetAccessibilityService : AccessibilityService() {

    override fun onServiceConnected() {
        super.onServiceConnected()
        // Many apps mark their result text as unimportant for accessibility; read those too, even
        // if the system kept an older copy of the service configuration.
        serviceInfo?.let { info ->
            if (info.flags and AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS == 0) {
                info.flags = info.flags or AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS
                serviceInfo = info
            }
        }
        _instance.value = this
        AppLog.log(TAG, "connected")
        RiffetDevice.accessibilityChanged()
    }

    override fun onUnbind(intent: Intent?): Boolean {
        clear()
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        clear()
        super.onDestroy()
    }

    private fun clear() {
        closingWatch.value = null
        if (_instance.compareAndSet(this, null)) {
            revision.value++
            AppLog.log(TAG, "disconnected")
            RiffetDevice.accessibilityChanged()
        }
    }

    // Keep a revision, never the AccessibilityEvent. Unlike the plugin bus this must also
    // wake the last waiter when the final content change arrives inside the debounce window.
    private val revision = MutableStateFlow(0L)
    val screenRevision: StateFlow<Long> = revision.asStateFlow()

    /** Window id and removal timestamp of our own 1 px touch-watch overlay while it detaches. */
    private val closingWatch = MutableStateFlow<Pair<Int, Long>?>(null)

    suspend fun awaitWatchRemoval(id: Int): Boolean {
        val ticket = closingWatch.value ?: return false
        if (id != ticket.first) return false
        val start = SystemClock.uptimeMillis()
        val remaining = riffet.contracts.DEVICE_BUDGET_SCREEN_RECHECK_MS.toLong() - (start - ticket.second)
        if (remaining <= 0) return false
        val changed = withTimeoutOrNull(remaining) {
            closingWatch.first { it != ticket }
            true
        } ?: false
        if (BuildConfig.BUILD_TYPE == "benchmark") {
            android.util.Log.i("ControlStep", "watchWait=$id ageMs=${start - ticket.second} spentMs=${SystemClock.uptimeMillis() - start} changed=$changed")
        }
        return true
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent) {
        // This service tracks the main display only. Older releases check the window at use time.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && event.displayId > Display.DEFAULT_DISPLAY) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P &&
            event.eventType == AccessibilityEvent.TYPE_WINDOWS_CHANGED &&
            event.windowChanges and AccessibilityEvent.WINDOWS_CHANGE_REMOVED != 0
        ) {
            closingWatch.value?.takeIf { it.first == event.windowId }?.let {
                closingWatch.value = null
                if (BuildConfig.BUILD_TYPE == "benchmark") {
                    android.util.Log.i("ControlStep", "watchGone=${it.first} elapsedMs=${SystemClock.uptimeMillis() - it.second}")
                }
            }
        }
        when (event.eventType) {
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED, AccessibilityEvent.TYPE_WINDOWS_CHANGED,
            AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED, AccessibilityEvent.TYPE_VIEW_FOCUSED,
            AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED, AccessibilityEvent.TYPE_VIEW_SCROLLED ->
                revision.value++
        }
        val now = SystemClock.uptimeMillis()
        lastEventAt = now
        val pkg = event.packageName?.toString()?.takeIf { it.isNotBlank() }
        val cls = event.className?.toString()?.takeIf { it.isNotBlank() }
        val winId = event.windowId
        when (event.eventType) {
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED -> {
                if (pkg != null) {
                    val prev = _currentPlace.value
                    val activity = cls?.takeIf { isLikelyActivityOrDialog(it) }
                        ?: if (prev?.packageName == pkg) prev.activityName else null
                    val next = ForegroundPlace(
                        packageName = pkg,
                        activityName = activity,
                        windowId = winId,
                        displayId = Display.DEFAULT_DISPLAY,
                        updatedAtMs = now,
                    )
                    if (next.packageName != prev?.packageName || next.activityName != prev.activityName || next.windowId != prev.windowId) {
                        _currentPlace.value = next
                        if (pkg != packageName && _signals.subscriptionCount.value > 0) {
                            _signals.tryEmit(HostSignal.ActivityChanged(next, now))
                        }
                    }
                }
            }
            AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED -> {
                if (_signals.subscriptionCount.value > 0 && now - lastContentEmitAt >= CONTENT_DEBOUNCE_MILLIS) {
                    lastContentEmitAt = now
                    val place = _currentPlace.value
                    _signals.tryEmit(
                        HostSignal.ContentChanged(
                            packageName = pkg ?: place?.packageName,
                            activityName = if (pkg == null || pkg == place?.packageName) place?.activityName else null,
                            windowId = winId,
                            changeTypes = event.contentChangeTypes,
                            timestampMs = now,
                        )
                    )
                }
            }
        }
    }

    private fun isLikelyActivityOrDialog(className: String): Boolean {
        if (!className.contains('.')) return false
        // Filter out plain Android widgets/toasts/IMEs that fire window state events without changing Activity.
        if (className.startsWith("android.widget.") || className.startsWith("android.view.") || className.startsWith("android.inputmethodservice.")) {
            return false
        }
        return true
    }

    /** Top-to-bottom application window roots (dialogs/ad overlays sit above the base Activity window). */
    fun appWindowRoots(): List<AccessibilityNodeInfo> {
        val own = packageName
        val fromWindows = runCatching { windows }.getOrNull().orEmpty()
            .sortedByDescending { it.layer }
            .mapNotNull { w ->
                val root = runCatching { w.root }.getOrNull() ?: return@mapNotNull null
                if (w.type == android.view.accessibility.AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY && root.packageName?.toString() == own) {
                    return@mapNotNull null
                }
                if (w.type == android.view.accessibility.AccessibilityWindowInfo.TYPE_APPLICATION || w.isActive) root else null
            }
        if (fromWindows.isNotEmpty()) return fromWindows
        return listOfNotNull(rootInActiveWindow)
    }

    /** Native fastQuery by view id across top app windows (accepts `pkg:id/foo` or bare `foo`). */
    fun fastFindByViewId(viewId: String): List<AccessibilityNodeInfo> {
        val results = mutableListOf<AccessibilityNodeInfo>()
        for (root in appWindowRoots()) {
            val qualified = if (viewId.contains(":id/")) viewId else {
                val pkg = root.packageName?.toString() ?: _currentPlace.value?.packageName ?: continue
                "$pkg:id/$viewId"
            }
            val found = runCatching { root.findAccessibilityNodeInfosByViewId(qualified).orEmpty() }.getOrDefault(emptyList())
            if (found.isNotEmpty()) results += found
        }
        return results
    }

    /** Native fastQuery by text substring across top app windows (catches dialog/ad overlays above base Activity). */
    fun fastFindByText(text: String): List<AccessibilityNodeInfo> {
        val results = mutableListOf<AccessibilityNodeInfo>()
        for (root in appWindowRoots()) {
            val found = runCatching { root.findAccessibilityNodeInfosByText(text).orEmpty() }.getOrDefault(emptyList())
            if (found.isNotEmpty()) results += found
        }
        return results
    }

    /** Performs extended system global navigation actions. */
    fun performGlobalNav(action: GlobalNavAction): Boolean = performGlobalAction(
        when (action) {
            GlobalNavAction.BACK -> GLOBAL_ACTION_BACK
            GlobalNavAction.HOME -> GLOBAL_ACTION_HOME
            GlobalNavAction.RECENTS -> GLOBAL_ACTION_RECENTS
            GlobalNavAction.NOTIFICATIONS -> GLOBAL_ACTION_NOTIFICATIONS
            GlobalNavAction.QUICK_SETTINGS -> GLOBAL_ACTION_QUICK_SETTINGS
        }
    )

    /** Dispatches one or more normalized-grid strokes (supports Bezier curves & multi-touch). */
    suspend fun dispatchStrokes(strokes: List<StrokeSpec>): Boolean {
        if (strokes.isEmpty()) return false
        val (width, height) = AndroidScreen.size(this)
        val built = strokes.mapNotNull { spec ->
            if (spec.points.isEmpty()) return@mapNotNull null
            val path = Path()
            val first = spec.points.first().clamp()
            path.moveTo(pixel(first.x, width).toFloat(), pixel(first.y, height).toFloat())
            for (i in 1 until spec.points.size) {
                val p = spec.points[i].clamp()
                path.lineTo(pixel(p.x, width).toFloat(), pixel(p.y, height).toFloat())
            }
            GestureDescription.StrokeDescription(
                path,
                spec.startDelayMs.coerceAtLeast(0L),
                spec.durationMs.coerceAtLeast(1L),
            )
        }
        if (built.isEmpty()) return false
        return gesture(built)
    }

    override fun onInterrupt() = Unit

    /** One gesture of one or more strokes on the main display; true when it completed. */
    suspend fun gesture(strokes: List<GestureDescription.StrokeDescription>): Boolean = suspendCancellableCoroutine { continuation ->
        val builder = GestureDescription.Builder()
        strokes.forEach(builder::addStroke)
        val callback = object : GestureResultCallback() {
            override fun onCompleted(gestureDescription: GestureDescription) {
                ownTouchEnded()
                if (continuation.isActive) continuation.resume(true)
            }

            override fun onCancelled(gestureDescription: GestureDescription) {
                ownTouchEnded()
                if (continuation.isActive) continuation.resume(false)
            }
        }
        ownTouches.incrementAndGet()
        if (!dispatchGesture(builder.build(), callback, null)) {
            ownTouches.decrementAndGet()
            if (continuation.isActive) continuation.resume(false)
        }
    }

    // ---- The owner's touches -------------------------------------------------------------------

    // Some controls synthesize a touch just after ACTION_CLICK returns. Only one non-physical
    // touchscreen event may match a successful click. Physical touches still stop the batch.
    @Volatile
    private var nodeClicks: NodeClicks? = null

    fun clickNode(node: AccessibilityNodeInfo): Boolean {
        val clicks = nodeClicks
        val start = SystemClock.uptimeMillis()
        val clicked = node.performAction(AccessibilityNodeInfo.ACTION_CLICK)
        val end = SystemClock.uptimeMillis()
        if (clicked) clicks?.record(start, end + OWN_TOUCH_GRACE_MILLIS)
        if (BuildConfig.BUILD_TYPE == "benchmark") {
            android.util.Log.i("ControlStep", "clickStartMs=$start clickEndMs=$end accepted=$clicked")
        }
        return clicked
    }

    /**
     * Calls [onTouch] once when someone taps the status-bar stop capsule or touches anywhere else
     * on the screen while a control call runs (docs/DEVICES.md §5). Ignores injected gestures and
     * touches while the owner answers a confirmation ([ownerTurn]). Returns the stop cleanup.
     */
    fun watchTouches(requireAttached: Boolean = false, onTouch: () -> Unit): () -> Unit {
        val manager = getSystemService(WindowManager::class.java)
        val (view, params) = ScreenControlCapsule.create(this)
        var added = false
        var fired = false
        val clicks = NodeClicks()
        nodeClicks = clicks
        view.setOnTouchListener { _, event ->
            if (nodeClicks === clicks && ownerTurns.get() == 0 && !fired) {
                when (event.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        val touchscreen = event.isFromSource(android.view.InputDevice.SOURCE_TOUCHSCREEN)
                        val synthesized = clicks.isOwnTouch(event.deviceId, touchscreen, ownTouches.get() > 0, event.eventTime)
                        if (!synthesized) {
                            fired = true
                            onTouch()
                            return@setOnTouchListener true
                        }
                    }
                    MotionEvent.ACTION_OUTSIDE -> {
                        val touchscreen = event.isFromSource(android.view.InputDevice.SOURCE_TOUCHSCREEN)
                        val synthesized = clicks.isOwnTouch(event.deviceId, touchscreen, ownTouches.get() > 0, event.eventTime)
                        if (BuildConfig.BUILD_TYPE == "benchmark") {
                            android.util.Log.i("ControlStep", "outsideMs=${event.eventTime} deliveredMs=${SystemClock.uptimeMillis()} virtual=${event.deviceId <= 0 && touchscreen} synthesized=$synthesized")
                        }
                        if (!synthesized) {
                            fired = true
                            onTouch()
                        }
                    }
                }
            }
            false
        }
        fun install() {
            manager.addView(view, params)
            added = true
            activeCapsule = view
            if (ownerTurns.get() > 0) view.visibility = View.GONE
        }
        if (requireAttached) {
            // A long-running session may not begin until the owner can take over.
            check(Looper.myLooper() == main.looper)
            try {
                install()
            } catch (error: Exception) {
                if (nodeClicks === clicks) nodeClicks = null
                throw error
            }
        } else {
            main.post { runCatching { install() }.onFailure { AppLog.log(TAG, "touch watch unavailable") } }
        }
        return {
            if (nodeClicks === clicks) nodeClicks = null
            main.post {
                if (activeCapsule === view) activeCapsule = null
                if (added) {
                    val id = runCatching { view.createAccessibilityNodeInfo().windowId }.getOrDefault(-1)
                    closingWatch.value = if (id >= 0) id to SystemClock.uptimeMillis() else null
                    if (BuildConfig.BUILD_TYPE == "benchmark") {
                        android.util.Log.i("ControlStep", "watchRemove=$id")
                    }
                    runCatching { manager.removeView(view) }
                }
                added = false
            }
        }
    }

    /** T2 dispatches a virtual touchscreen event just like an accessibility gesture. */
    fun injectCanvasTouch(send: () -> Unit) {
        ownTouches.incrementAndGet()
        try {
            send()
        } finally {
            ownTouchEnded()
        }
    }

    private fun ownTouchEnded() {
        // The system may report the injected touch a moment after the gesture completes.
        main.postDelayed({ ownTouches.decrementAndGet() }, OWN_TOUCH_GRACE_MILLIS)
    }

    suspend fun tap(x: Float, y: Float, holdMillis: Long): Boolean =
        gesture(listOf(GestureDescription.StrokeDescription(Path().apply { moveTo(x, y) }, 0, holdMillis.coerceAtLeast(1))))

    suspend fun swipe(fromX: Float, fromY: Float, toX: Float, toY: Float, durationMillis: Long): Boolean =
        gesture(listOf(GestureDescription.StrokeDescription(Path().apply { moveTo(fromX, fromY); lineTo(toX, toY) }, 0, durationMillis)))

    /** A screenshot of the main display, or why there is none. */
    sealed interface Shot {
        class Ok(val bitmap: Bitmap) : Shot
        data object Secure : Shot
        data class Failed(val message: String) : Shot
    }

    /** API 30+. Android allows one screenshot about every 333 ms; calls are spaced and retried once. */
    @RequiresApi(Build.VERSION_CODES.R)
    suspend fun screenshot(): Shot = shots.capture {
        var shot = shotOnce()
        if (shot is Shot.Failed && shot.message == INTERVAL_TOO_SHORT) {
            delay(SHOT_INTERVAL_MILLIS * 3)
            shot = shotOnce()
        }
        shot
    }

    @RequiresApi(Build.VERSION_CODES.R)
    private suspend fun shotOnce(): Shot = suspendCancellableCoroutine { continuation ->
        takeScreenshot(Display.DEFAULT_DISPLAY, mainExecutor, object : TakeScreenshotCallback {
            override fun onSuccess(result: ScreenshotResult) {
                val bitmap = runCatching {
                    result.hardwareBuffer.use { buffer ->
                        if (!continuation.isActive) return
                        val hardware = Bitmap.wrapHardwareBuffer(buffer, result.colorSpace) ?: return@runCatching null
                        try { hardware.copy(Bitmap.Config.ARGB_8888, false) } finally { hardware.recycle() }
                    }
                }.getOrNull()
                if (bitmap == null) {
                    continuation.resume(Shot.Failed("The screenshot could not be read"))
                } else {
                    continuation.resume(Shot.Ok(bitmap)) { _, shot, _ -> shot.bitmap.recycle() }
                }
            }

            override fun onFailure(errorCode: Int) {
                val secure = Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && errorCode == ERROR_TAKE_SCREENSHOT_SECURE_WINDOW
                val shot = when {
                    secure -> Shot.Secure
                    errorCode == ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT -> Shot.Failed(INTERVAL_TOO_SHORT)
                    else -> Shot.Failed("Screenshot failed ($errorCode)")
                }
                if (continuation.isActive) continuation.resume(shot)
            }
        })
    }

    companion object {
        private const val TAG = "a11y"
        private const val SHOT_INTERVAL_MILLIS = 350L
        private const val INTERVAL_TOO_SHORT = "interval"
        private const val OWN_TOUCH_GRACE_MILLIS = 150L
        private const val OWNER_TURN_GRACE_MILLIS = 500L
        private const val CONTENT_DEBOUNCE_MILLIS = 60L

        private val main = Handler(Looper.getMainLooper())

        /** Debounced signal bus shared with all enabled mobile plugins. */
        private val _signals = MutableSharedFlow<HostSignal>(extraBufferCapacity = 64, onBufferOverflow = BufferOverflow.DROP_OLDEST)
        val signals: SharedFlow<HostSignal> = _signals.asSharedFlow()

        private val _currentPlace = MutableStateFlow<ForegroundPlace?>(null)
        val currentPlace: StateFlow<ForegroundPlace?> = _currentPlace.asStateFlow()

        @Volatile
        private var lastContentEmitAt: Long = 0L

        fun emitSignal(signal: HostSignal) {
            if (_signals.subscriptionCount.value > 0) _signals.tryEmit(signal)
        }

        /** Gestures of ours in flight or just ended. */
        private val ownTouches = AtomicInteger()

        /** Active status-bar stop capsule view, hidden while [ownerTurn] shows a confirm sheet. */
        @Volatile
        private var activeCapsule: View? = null

        /** Confirmations the owner is answering: their touches there are not a takeover. */
        private val ownerTurns = AtomicInteger()

        /** Runs [block] while the owner's touches are expected, such as a confirmation sheet. */
        suspend fun <T> ownerTurn(block: suspend () -> T): T {
            ownerTurns.incrementAndGet()
            main.post { activeCapsule?.visibility = View.GONE }
            try {
                return block()
            } finally {
                main.postDelayed({
                    if (ownerTurns.decrementAndGet() == 0) {
                        activeCapsule?.visibility = View.VISIBLE
                    }
                }, OWNER_TURN_GRACE_MILLIS)
            }
        }

        private val _instance = MutableStateFlow<RiffetAccessibilityService?>(null)

        /** The connected service, or null while it is off. */
        val instance: StateFlow<RiffetAccessibilityService?> = _instance.asStateFlow()

        /** `uptimeMillis` of the last accessibility event: the screen last changed then. */
        @Volatile
        var lastEventAt: Long = 0L
            private set

        private val shots = ScreenshotThrottle(SHOT_INTERVAL_MILLIS, SystemClock::uptimeMillis)

        /** Turned on in the system settings, whether or not it is bound right now. */
        fun enabled(context: Context): Boolean {
            val component = ComponentName(context, RiffetAccessibilityService::class.java)
            val list = Settings.Secure.getString(context.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES).orEmpty()
            return list.split(':').any { ComponentName.unflattenFromString(it) == component }
        }
    }
}

/** Android still counts a submitted screenshot when the caller cancels before the callback. */
internal class ScreenshotThrottle(private val intervalMillis: Long, private val now: () -> Long) {
    private val lock = Mutex()
    private var nextShotAt = 0L

    suspend fun <T> capture(request: suspend () -> T): T = lock.withLock {
        val wait = nextShotAt - now()
        if (wait > 0) delay(wait)
        try {
            request()
        } finally {
            nextShotAt = now() + intervalMillis
        }
    }
}

/** One entry per successful click in the current batch. Delivery can lag behind later clicks. */
internal class NodeClicks {
    private val clicks = mutableListOf<LongRange>()

    @Synchronized
    fun record(start: Long, end: Long) {
        clicks.add(start..end)
    }

    @Synchronized
    fun isOwnTouch(deviceId: Int, touchscreen: Boolean, gestureInFlight: Boolean, time: Long): Boolean {
        if (!touchscreen) return false
        // Android 16 can report a T2-injected touchscreen as the virtual device (-1).
        // Only claim it during our own dispatch. Never match it to a pending node click.
        if (deviceId == android.view.KeyCharacterMap.VIRTUAL_KEYBOARD) return gestureInFlight
        if (deviceId != 0) return false
        if (gestureInFlight) return true
        val index = clicks.indexOfLast { it.first <= time }
        if (index < 0 || time !in clicks[index]) return false
        // Keep the start so a duplicate cannot consume an earlier overlapping click.
        clicks[index] = clicks[index].first until clicks[index].first
        return true
    }
}
