package riffet.android

import android.content.Context
import android.os.SystemClock
import android.view.accessibility.AccessibilityWindowInfo
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.DelicateCoroutinesApi
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import riffet.contracts.REALTIME_CANVAS_BUDGET_DEFAULT_HEARTBEAT_MS
import riffet.mobile.plugin.GrayFrame
import riffet.mobile.plugin.RealtimeCanvasControl
import riffet.mobile.plugin.RealtimeCanvasPort
import riffet.mobile.plugin.RealtimeCanvasSessionSpec
import riffet.mobile.plugin.RealtimeFrameStats
import riffet.mobile.plugin.RectNorm
import riffet.mobile.plugin.SafetyGate
import riffet.mobile.plugin.realtimecanvas.RealtimeCanvasPlugin
import riffet.mobile.plugin.screenagent.VisualRoiLuma
import riffet.mobile.t2.wireless.MtBatchOp
import riffet.mobile.t2.wireless.Rfr1FramePacket
import riffet.mobile.t2.wireless.T2LocalClient
import riffet.mobile.t2.wireless.T2MtInputClient
import riffet.mobile.t2.wireless.T2RawFrameClient
import riffet.shared.AppLog
import riffet.shared.AppPolicy
import riffet.shared.DeviceControl
import riffet.shared.DeviceStop
import riffet.shared.screenConnectionJob

/** One foreground transport per plugin activation. The plugin serializes start, release and stop. */
internal class AndroidRealtimeCanvas(
    private val context: Context,
    private val signals: AndroidSignalBus,
    private val safety: SafetyGate,
) : RealtimeCanvasPort {
    private var current: Session? = null

    override val available: Boolean
        get() = WirelessAdbBootstrap.activeClient() != null || WirelessAdbBootstrap.state.value.paired

    override suspend fun startSession(spec: RealtimeCanvasSessionSpec): Boolean {
        val connection = screenConnectionJob() ?: return false
        val service = RiffetAccessibilityService.instance.value ?: return false
        val window = signals.activePlace()?.takeIf { it.packageName == spec.packageName }?.windowId ?: return false
        if (spec.displayId != 0 || window < 0 || current != null) return false
        val client = ensureT2Client(context).getOrNull() ?: return false
        if (!client.ready.run { inputReady && rfr1V1 && mtInputV1 }) return false
        val session = Session(spec, connection, client, service, window)
        var started = false
        try {
            val first = withContext(Dispatchers.IO) { session.open() }
            connection.ensureActive()
            current = session
            session.run(first)
            started = true
            return true
        } finally {
            if (!started) withContext(NonCancellable + Dispatchers.IO) { session.close() }
        }
    }

    override suspend fun releaseAllTouches(displayId: Int, cancel: Boolean): Int =
        withContext(Dispatchers.IO) { current?.release(cancel) ?: 0 }

    override suspend fun stopSession(displayId: Int) {
        val session = current ?: return
        current = null
        withContext(NonCancellable + Dispatchers.IO) { session.close() }
    }

    private inner class Session(
        val spec: RealtimeCanvasSessionSpec,
        val connection: Job,
        val client: T2LocalClient,
        val service: RiffetAccessibilityService,
        val window: Int,
    ) {
        private lateinit var stream: T2RawFrameClient
        private lateinit var input: T2MtInputClient
        private var unwatch: (() -> Unit)? = null
        private var loop: Job? = null
        @Volatile private var holding = false
        private var tapped: String? = null
        private var finishResult: Result<Int>? = null

        suspend fun open(): Rfr1FramePacket {
            checkTarget()
            val port = client.ready.port
            input = T2MtInputClient.connect(
                port, client.token, leaseMs = spec.leaseMs.toLong(), coordScale = 999, readTimeoutMs = spec.leaseMs,
            )
            check(input.meta.finishAckV1 && input.stats().activeSlots == 0)
            currentCoroutineContext().ensureActive()
            stream = T2RawFrameClient.connect(
                port, client.token, width = spec.width, height = spec.height, fps = spec.fps,
                format = "gray8", readTimeoutMs = REALTIME_CANVAS_BUDGET_DEFAULT_HEARTBEAT_MS,
            )
            val source = stream.meta
            val sink = input.meta
            check(source.displayId == 0 && sink.displayId == 0 && source.rotation == sink.rotation)
            check(source.displayWidth == sink.displayWidth && source.displayHeight == sink.displayHeight)
            check(source.width == spec.width && source.height == spec.height && sink.coordScale == 999)
            withContext(Dispatchers.Main.immediate) {
                unwatch = service.watchTouches(requireAttached = true) { safety.triggerEmergencyStop("Owner touched the screen") }
                DeviceNotices.controlStarted(context)
            }
            val first = read()
            checkTarget()
            return first
        }

        private fun checkTarget() {
            val root = checkNotNull(service.rootInActiveWindow)
            check(root.windowId == window && root.packageName?.toString() == spec.packageName)
            check(root.window?.let { it.isActive && it.type == AccessibilityWindowInfo.TYPE_APPLICATION } == true)
            check(!signals.isLockedNow())
            check(DeviceControl.allowed.value && DeviceControl.apps.policy(spec.packageName) == AppPolicy.ALLOW)
            check(MobilePluginManager.isEnabled(RealtimeCanvasPlugin.PLUGIN_ID))
            check(WirelessAdbBootstrap.activeClient() === client && RiffetAccessibilityService.instance.value === service)
            // Check cancellation after potentially blocking window and keyguard queries.
            connection.ensureActive()
            check(!safety.isStopped())
        }

        private fun read(): Rfr1FramePacket {
            val packet = checkNotNull(stream.readFrame(reuseBuffer = true))
            val frame = packet.header
            check(!frame.isSecureBlack && frame.pixelFormat == T2RawFrameClient.FMT_GRAY_8)
            check(frame.width == spec.width && frame.height == spec.height && frame.rotation == input.meta.rotation)
            check(fresh(frame.captureUptimeUs))
            return packet
        }

        private fun fresh(capturedUs: Long) =
            SystemClock.elapsedRealtimeNanos() / 1000 - capturedUs in 0L..(spec.leaseMs * 1000L)

        // Always enter finally even when the dial is cancelled between handshake and dispatch.
        @OptIn(DelicateCoroutinesApi::class)
        fun run(first: Rfr1FramePacket) {
            // A stop callback may hold the plugin mutex. Close sockets to unblock reads; never join a callback.
            loop = CoroutineScope(connection + Dispatchers.IO).launch(start = CoroutineStart.ATOMIC) {
                val stop = launch(start = CoroutineStart.UNDISPATCHED) {
                    try {
                        DeviceStop.until.first { DeviceStop.active() }
                    } finally {
                        stream.close()
                    }
                }
                try {
                    var packet = first
                    var count = 0L
                    val startUs = first.header.captureUptimeUs
                    while (isActive) {
                        val header = packet.header
                        val elapsedUs = header.captureUptimeUs - startUs
                        val fps = if (elapsedUs > 0) count * 1_000_000.0 / elapsedUs else 0.0
                        val gray = GrayFrame(header.width, header.height, packet.payload, header.captureUptimeUs / 1000)
                        val stats = RealtimeFrameStats(
                            header.seq, fps, if (holding) setOf(0) else emptySet(),
                            meanLuma(gray, RectNorm.FULL).toInt(),
                        )
                        var expectedSlots: Int? = null
                        val running = spec.onFrame(stats) { control ->
                            expectedSlots = submit(control, gray, header.captureUptimeUs)
                        }
                        if (!running) break
                        // STATS follows the batch on the same socket. Do not hold the intent
                        // mutex during a blocking read, including during an owner takeover.
                        expectedSlots?.let { expected ->
                            val slots = input.stats().activeSlots
                            check(slots == expected)
                            holding = slots > 0
                        }
                        ensureActive()
                        packet = read()
                        check(packet.header.seq > header.seq && packet.header.captureUptimeUs > header.captureUptimeUs)
                        count++
                    }
                } catch (error: Exception) {
                    if (error !is CancellationException && isActive) {
                        AppLog.log("realtime-canvas", "stream stopped: ${error.javaClass.simpleName}")
                    }
                } finally {
                    stop.cancel()
                    close()
                    withContext(NonCancellable) { spec.onFailure() }
                }
            }
        }

        private fun meanLuma(gray: GrayFrame, roi: RectNorm): Double {
            val source = stream.meta
            return if (source.mirrorTier == "auto_mirror") {
                VisualRoiLuma.mean(gray, roi, source.displayWidth, source.displayHeight)
            } else VisualRoiLuma.mean(gray, roi)
        }

        /** Expected slot count after dispatch, or null if this frame sent nothing. */
        private fun submit(control: RealtimeCanvasControl, gray: GrayFrame, capturedUs: Long): Int? {
            val hold = control.holdPoint
            val tap = control.tapPoint?.takeIf {
                tapped != control.intentId && (control.roi?.let { roi ->
                    meanLuma(gray, roi) >= checkNotNull(control.minLuma)
                } ?: true)
            }
            if (hold == null && tap == null && !holding) return null
            val texts = collectQuickOverlayTexts(service)
            check(safety.checkAction(spec.packageName, signals.activePlace()?.activityName, texts).allowed)
            val ops = buildList {
                if (hold != null) {
                    val x = hold.x.toFloat()
                    val y = hold.y.toFloat()
                    add(if (holding) MtBatchOp.move(0, x, y) else MtBatchOp.down(0, x, y))
                } else if (holding) add(MtBatchOp.up(0))
                if (tap != null) {
                    add(MtBatchOp.down(1, tap.x.toFloat(), tap.y.toFloat()))
                    add(MtBatchOp.up(1))
                }
            }
            synchronized(this) {
                if (finishResult != null) return null
                checkTarget()
                if (!fresh(capturedUs) || System.currentTimeMillis() >= control.expiresAtMs) {
                    if (!holding) return null
                    input.releaseAll(cancel = true)
                    return 0
                }
                if (ops.any { it.kind == MtBatchOp.Kind.DOWN }) {
                    service.injectCanvasTouch { input.batch(ops) }
                } else {
                    input.batch(ops)
                }
                if (tap != null) tapped = control.intentId
                return if (hold != null) 1 else 0
            }
        }

        @Synchronized
        fun release(cancel: Boolean): Int {
            val result = finishResult ?: runCatching {
                if (::input.isInitialized) input.finish(cancel) else 0
            }.also { finishResult = it }
            return result.getOrThrow()
        }

        @Synchronized
        fun close() {
            // The frame loop may close first. Preserve its result for the plugin's stop call.
            runCatching { release(cancel = true) }
            if (::stream.isInitialized) stream.close()
            if (::input.isInitialized) input.close()
            loop?.cancel()
            unwatch?.let {
                unwatch = null
                it()
                DeviceNotices.controlEnded(context)
            }
        }
    }
}
