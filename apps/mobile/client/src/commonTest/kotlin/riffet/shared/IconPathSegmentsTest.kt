package riffet.shared

import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** Lucide-style `d` strings as the server's normaliser would emit them (docs/design/plugin-clients.md §4.3). */
class IconPathSegmentsTest {
    private fun icon(d: String) = IconPath(d, paint = "stroke")

    @Test
    fun straightLines() {
        val segments = icon("M4 4L20 20").segments()
        assertEquals(listOf(IconPathSegment.MoveTo(4.0, 4.0), IconPathSegment.LineTo(20.0, 20.0)), segments)
    }

    @Test
    fun extraPairsAfterMoveToAreImplicitLineTo() {
        // Absolute: only the first pair moves, the rest are LineTo at their own absolute coordinates.
        assertEquals(
            listOf(IconPathSegment.MoveTo(3.0, 3.0), IconPathSegment.LineTo(21.0, 21.0)),
            icon("M3 3 21 21").segments(),
        )
        // Relative: each later pair is a LineTo relative to the point before it, not to the original MoveTo.
        assertEquals(
            listOf(IconPathSegment.MoveTo(1.0, 1.0), IconPathSegment.LineTo(3.0, 3.0)),
            icon("m1 1 2 2").segments(),
        )
    }

    @Test
    fun relativeShorthandsAndClose() {
        // A square drawn with H/V shorthands and relative moves, as `gen:marks` would turn a <rect> into a path.
        val segments = icon("M2 2h10v10h-10z").segments()
        assertEquals(
            listOf(
                IconPathSegment.MoveTo(2.0, 2.0),
                IconPathSegment.LineTo(12.0, 2.0),
                IconPathSegment.LineTo(12.0, 12.0),
                IconPathSegment.LineTo(2.0, 12.0),
                IconPathSegment.Close,
            ),
            segments,
        )
    }

    @Test
    fun cubicAndSmoothShorthand() {
        // S reflects the previous C's second control point; T would do the same for Q.
        val segments = icon("M0 0C1 1 2 1 3 0S5 -1 6 0").segments()
        assertEquals(3, segments.size)
        val first = segments[1] as IconPathSegment.CubicTo
        assertEquals(3.0 to 0.0, first.x to first.y)
        val second = segments[2] as IconPathSegment.CubicTo
        // Reflection of (2,1) through the current point (3,0) is (4,-1).
        assertEquals(4.0 to (-1.0), second.x1 to second.y1)
        assertEquals(6.0 to 0.0, second.x to second.y)
    }

    @Test
    fun packedArcFlagsAndRelativeNumbers() {
        // Two semicircle arcs tracing a circle, the common `gen:marks` shape for <circle>; flags are packed ("10").
        val segments = icon("M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0").segments()
        assertEquals(IconPathSegment.MoveTo(2.0, 12.0), segments.first())
        // 180 degrees each, split at the 90-degree bound: two cubics per arc.
        val cubics = segments.filterIsInstance<IconPathSegment.CubicTo>()
        assertEquals(4, cubics.size)
        // The midpoint between the two arcs is the circle's rightmost point.
        assertTrue(abs(cubics[1].x - 22.0) < 1e-6 && abs(cubics[1].y - 12.0) < 1e-6)
        // The arcs return exactly to the start the caller gave, not a drifted approximation.
        val last = cubics.last()
        assertTrue(abs(last.x - 2.0) < 1e-9 && abs(last.y - 12.0) < 1e-9)
    }

    @Test
    fun degenerateArcBecomesALine() {
        val segments = icon("M0 0A0 0 0 0 0 5 5").segments()
        assertEquals(listOf(IconPathSegment.MoveTo(0.0, 0.0), IconPathSegment.LineTo(5.0, 5.0)), segments)
    }

    @Test
    fun malformedTailIsDroppedNotThrown() {
        // A trailing command with too few arguments stops there instead of throwing.
        val segments = icon("M1 1L2 2L3").segments()
        assertEquals(listOf(IconPathSegment.MoveTo(1.0, 1.0), IconPathSegment.LineTo(2.0, 2.0)), segments)
    }
}
