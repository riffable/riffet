package riffet.mobile.plugin

import kotlin.math.abs

/**
 * Compact downsampled grayscale frame (0..255 luma per pixel) for zero-LLM on-device change
 * detection, turn detection, and `FRAME_STABLE` animation waiting.
 */
class GrayFrame(
    val width: Int,
    val height: Int,
    val luma: ByteArray,
    val timestampMs: Long,
) {
    init {
        require(width > 0 && height > 0) { "GrayFrame dimensions must be positive" }
        require(luma.size == width * height) { "luma size (${luma.size}) != ${width * height}" }
    }

    fun pixel(x: Int, y: Int): Int = luma[y * width + x].toInt() and 0xFF
}

/** A captured screen frame with optional JPEG encoding and downsampled grayscale data. */
class CapturedFrame(
    val jpegBytes: ByteArray?,
    val width: Int,
    val height: Int,
    val luma: GrayFrame?,
    val timestampMs: Long,
    val secure: Boolean = false,
)

/** Result of comparing two [GrayFrame]s over a full screen or normalized ROI. */
data class FrameDiffResult(
    /** Mean absolute intensity difference normalized to 0.0..1.0. */
    val meanAbsDiff: Double,
    /** Fraction of pixels in the ROI whose intensity changed by more than [pixelDeltaThreshold]. */
    val changedRatio: Double,
    val sampledPixels: Int,
)

/** Pure Kotlin ROI frame differencing for `FRAME_STABLE` waiting and visual change detection. */
object FrameDiff {
    /**
     * Compares [a] and [b] inside [roi] (0..999 normalized coordinates).
     * Frames of different dimensions return maximal diff (`1.0`).
     */
    fun compare(
        a: GrayFrame,
        b: GrayFrame,
        roi: RectNorm = RectNorm.FULL,
        pixelDeltaThreshold: Int = 14,
    ): FrameDiffResult {
        if (a.width != b.width || a.height != b.height) {
            return FrameDiffResult(meanAbsDiff = 1.0, changedRatio = 1.0, sampledPixels = 0)
        }
        val clamped = roi.clamp()
        // The gesture grid includes the right/bottom endpoints, even inside a partial luma cell.
        val x0 = (clamped.left * a.width / 1000).coerceIn(0, a.width - 1)
        val x1 = (((clamped.right + 1) * a.width + 999) / 1000).coerceIn(x0 + 1, a.width)
        val y0 = (clamped.top * a.height / 1000).coerceIn(0, a.height - 1)
        val y1 = (((clamped.bottom + 1) * a.height + 999) / 1000).coerceIn(y0 + 1, a.height)

        var sumDiff = 0L
        var changed = 0
        var count = 0
        for (y in y0 until y1) {
            val rowOffset = y * a.width
            for (x in x0 until x1) {
                val idx = rowOffset + x
                val d = abs((a.luma[idx].toInt() and 0xFF) - (b.luma[idx].toInt() and 0xFF))
                sumDiff += d
                if (d >= pixelDeltaThreshold) changed++
                count++
            }
        }
        if (count == 0) return FrameDiffResult(0.0, 0.0, 0)
        return FrameDiffResult(
            meanAbsDiff = sumDiff.toDouble() / (count.toDouble() * 255.0),
            changedRatio = changed.toDouble() / count.toDouble(),
            sampledPixels = count,
        )
    }
}

/** Result of waiting for a visual region to change and settle. */
data class RoiChangeOutcome(
    val changed: Boolean,
    val triggeredRoiIndex: Int = -1,
    val diffRatio: Double = 0.0,
    val frame: CapturedFrame? = null,
    val elapsedMs: Long = 0L,
    val timedOut: Boolean = false,
)

/**
 * On-demand vision pipeline owned by the host. Uses API 30+ `AccessibilityService.takeScreenshot`
 * by default (~1–2 FPS, zero extra permission dialogs — ideal for turn-based visual waits) and is
 * interface-ready for MediaProjection or T2 Surface streaming.
 */
interface VisionPipe {
    /** Captures a single frame. [includeJpeg] can be false when only [GrayFrame] diffing is needed. */
    suspend fun capture(
        maxEdge: Int = 1024,
        includeJpeg: Boolean = true,
        includeLuma: Boolean = true,
    ): CapturedFrame?

    /** Waits until consecutive frames inside [roi] differ by less than [maxChangedRatio] for [stableMs]. */
    suspend fun waitFrameStable(
        roi: RectNorm = RectNorm.FULL,
        maxChangedRatio: Double = 0.015,
        stableMs: Long = 600L,
        pollIntervalMs: Long = 350L,
        timeoutMs: Long = 6000L,
    ): CapturedFrame?

    /**
     * Polls at [pollIntervalMs] until any region in [rois] changes relative to [baseline] by at
     * least [minChangedRatio], then optionally waits [stableAfterChangeMs] for animations to finish.
     */
    suspend fun waitRoiChange(
        baseline: GrayFrame?,
        rois: List<RectNorm>,
        minChangedRatio: Double = 0.05,
        stableAfterChangeMs: Long = 500L,
        pollIntervalMs: Long = 500L,
        timeoutMs: Long = 30_000L,
    ): RoiChangeOutcome
}
