package riffet.ui.timeline

import androidx.compose.ui.geometry.Offset
import kotlin.test.Test
import kotlin.test.assertEquals

class TimelineImagesZoomTest {
    @Test
    fun panOffsetStaysZeroAtBaseScaleAndClampsToDisplayedImageBounds() {
        assertEquals(Offset.Zero, clampZoomOffset(Offset(120f, -80f), 1f, 400f, 800f, 1600f, 900f))

        // 16:9 image fitted into a 400x800 portrait viewport -> fit is 400x225.
        // At 2x scale -> 800x450: horizontal overflow is (800 - 400)/2 = 200, vertical fits inside 800 -> maxY = 0.
        assertEquals(
            Offset(200f, 0f),
            clampZoomOffset(Offset(500f, 120f), 2f, 400f, 800f, 1600f, 900f),
        )
        assertEquals(
            Offset(-200f, 0f),
            clampZoomOffset(Offset(-500f, -120f), 2f, 400f, 800f, 1600f, 900f),
        )

        // At 4x scale -> 1600x900: maxX = 600, maxY = (900 - 800)/2 = 50.
        assertEquals(
            Offset(600f, -50f),
            clampZoomOffset(Offset(999f, -999f), 4f, 400f, 800f, 1600f, 900f),
        )
    }

    @Test
    fun doubleTapZoomsAroundTapPointAndResetsWhenAlreadyZoomed() {
        val (zoomedScale, zoomedOffset) = doubleTapZoom(
            currentScale = 1f,
            tap = Offset(300f, 200f),
            containerWidth = 400f,
            containerHeight = 400f,
            intrinsicWidth = 400f,
            intrinsicHeight = 400f,
        )
        assertEquals(IMAGE_VIEWER_DOUBLE_TAP_SCALE, zoomedScale)
        // center (200, 200) - tap (300, 200) = (-100, 0); * (2.5 - 1) = (-150, 0), within maxX = 300.
        assertEquals(Offset(-150f, 0f), zoomedOffset)

        val (resetScale, resetOffset) = doubleTapZoom(
            currentScale = zoomedScale,
            tap = Offset(100f, 100f),
            containerWidth = 400f,
            containerHeight = 400f,
            intrinsicWidth = 400f,
            intrinsicHeight = 400f,
        )
        assertEquals(IMAGE_VIEWER_MIN_SCALE, resetScale)
        assertEquals(Offset.Zero, resetOffset)
    }
}
