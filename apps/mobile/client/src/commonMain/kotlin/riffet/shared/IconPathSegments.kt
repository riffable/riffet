package riffet.shared

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.acos
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.sin
import kotlin.math.sqrt
import kotlin.math.tan

/**
 * One command of a normalised icon path ([IconPath.d]), already resolved to absolute coordinates so
 * SwiftUI and Compose can draw it without an SVG parser of their own (docs/design/plugin-clients.md §4.3).
 */
sealed interface IconPathSegment {
    data class MoveTo(val x: Double, val y: Double) : IconPathSegment
    data class LineTo(val x: Double, val y: Double) : IconPathSegment
    data class CubicTo(val x1: Double, val y1: Double, val x2: Double, val y2: Double, val x: Double, val y: Double) : IconPathSegment
    data class QuadTo(val x1: Double, val y1: Double, val x: Double, val y: Double) : IconPathSegment
    data object Close : IconPathSegment
}

/**
 * [IconPath.d] as [IconPathSegment]s. Relative commands, the `H`/`V`/`S`/`T` shorthands and `A` elliptical arcs
 * are all converted to the five absolute commands above; a client needs no SVG grammar of its own. Input the
 * server did not produce (hand-edited, truncated) yields as much as parsed up to the first command it cannot
 * read, rather than throwing.
 */
fun IconPath.segments(): List<IconPathSegment> = parseSvgPath(d)

internal fun parseSvgPath(d: String): List<IconPathSegment> {
    val tokens = SvgPathTokenizer(d)
    val out = mutableListOf<IconPathSegment>()
    var cx = 0.0
    var cy = 0.0
    var sx = 0.0
    var sy = 0.0
    // The reflected control point for `S`/`T`; null once a command that is not its own family runs.
    var cubicControl: Pair<Double, Double>? = null
    var quadControl: Pair<Double, Double>? = null

    while (true) {
        val command = tokens.nextCommand() ?: break
        val relative = command.isLowerCase()
        fun absX(v: Double) = if (relative) cx + v else v
        fun absY(v: Double) = if (relative) cy + v else v

        when (command.uppercaseChar()) {
            'M' -> {
                var first = true
                do {
                    val x = tokens.nextNumber() ?: break
                    val y = tokens.nextNumber() ?: break
                    cx = absX(x); cy = absY(y)
                    // Only the first pair moves; the spec reads every pair after it as an implicit LineTo.
                    if (first) {
                        sx = cx; sy = cy
                        out += IconPathSegment.MoveTo(cx, cy)
                        first = false
                    } else {
                        out += IconPathSegment.LineTo(cx, cy)
                    }
                    cubicControl = null; quadControl = null
                } while (tokens.hasMoreArgs())
            }
            'L' -> do {
                val x = tokens.nextNumber() ?: break
                val y = tokens.nextNumber() ?: break
                cx = absX(x); cy = absY(y)
                out += IconPathSegment.LineTo(cx, cy)
                cubicControl = null; quadControl = null
            } while (tokens.hasMoreArgs())
            'H' -> do {
                val x = tokens.nextNumber() ?: break
                cx = absX(x)
                out += IconPathSegment.LineTo(cx, cy)
                cubicControl = null; quadControl = null
            } while (tokens.hasMoreArgs())
            'V' -> do {
                val y = tokens.nextNumber() ?: break
                cy = absY(y)
                out += IconPathSegment.LineTo(cx, cy)
                cubicControl = null; quadControl = null
            } while (tokens.hasMoreArgs())
            'C' -> do {
                val x1 = tokens.nextNumber() ?: break; val y1 = tokens.nextNumber() ?: break
                val x2 = tokens.nextNumber() ?: break; val y2 = tokens.nextNumber() ?: break
                val x = tokens.nextNumber() ?: break; val y = tokens.nextNumber() ?: break
                val ax1 = absX(x1); val ay1 = absY(y1)
                val ax2 = absX(x2); val ay2 = absY(y2)
                val ax = absX(x); val ay = absY(y)
                out += IconPathSegment.CubicTo(ax1, ay1, ax2, ay2, ax, ay)
                cubicControl = ax2 to ay2; quadControl = null
                cx = ax; cy = ay
            } while (tokens.hasMoreArgs())
            'S' -> do {
                val x2 = tokens.nextNumber() ?: break; val y2 = tokens.nextNumber() ?: break
                val x = tokens.nextNumber() ?: break; val y = tokens.nextNumber() ?: break
                val ax2 = absX(x2); val ay2 = absY(y2)
                val ax = absX(x); val ay = absY(y)
                val reflected = cubicControl?.let { (2 * cx - it.first) to (2 * cy - it.second) } ?: (cx to cy)
                out += IconPathSegment.CubicTo(reflected.first, reflected.second, ax2, ay2, ax, ay)
                cubicControl = ax2 to ay2; quadControl = null
                cx = ax; cy = ay
            } while (tokens.hasMoreArgs())
            'Q' -> do {
                val x1 = tokens.nextNumber() ?: break; val y1 = tokens.nextNumber() ?: break
                val x = tokens.nextNumber() ?: break; val y = tokens.nextNumber() ?: break
                val ax1 = absX(x1); val ay1 = absY(y1)
                val ax = absX(x); val ay = absY(y)
                out += IconPathSegment.QuadTo(ax1, ay1, ax, ay)
                quadControl = ax1 to ay1; cubicControl = null
                cx = ax; cy = ay
            } while (tokens.hasMoreArgs())
            'T' -> do {
                val x = tokens.nextNumber() ?: break; val y = tokens.nextNumber() ?: break
                val ax = absX(x); val ay = absY(y)
                val reflected = quadControl?.let { (2 * cx - it.first) to (2 * cy - it.second) } ?: (cx to cy)
                out += IconPathSegment.QuadTo(reflected.first, reflected.second, ax, ay)
                quadControl = reflected; cubicControl = null
                cx = ax; cy = ay
            } while (tokens.hasMoreArgs())
            'A' -> do {
                val rx = tokens.nextNumber() ?: break; val ry = tokens.nextNumber() ?: break
                val rot = tokens.nextNumber() ?: break
                val largeArc = tokens.nextFlag() ?: break
                val sweep = tokens.nextFlag() ?: break
                val x = tokens.nextNumber() ?: break; val y = tokens.nextNumber() ?: break
                val ax = absX(x); val ay = absY(y)
                appendArcAsCubics(out, cx, cy, rx, ry, rot, largeArc, sweep, ax, ay)
                cubicControl = null; quadControl = null
                cx = ax; cy = ay
            } while (tokens.hasMoreArgs())
            'Z' -> {
                out += IconPathSegment.Close
                cx = sx; cy = sy
                cubicControl = null; quadControl = null
            }
            else -> Unit // An unrecognised letter already stopped `nextCommand` from returning it.
        }
    }
    return out
}

/**
 * The elliptical arc endpoint-to-centre conversion of the SVG spec (Implementation Notes §F.6), split into
 * at most 90°-wide cubic Béziers (the usual bound for a visually indistinguishable approximation). [out]
 * gets one [IconPathSegment.CubicTo] per piece; a degenerate arc (a zero radius, or no displacement) becomes
 * a straight [IconPathSegment.LineTo] instead, which is also what a renderer would show for it.
 */
internal fun appendArcAsCubics(
    out: MutableList<IconPathSegment>,
    x0: Double, y0: Double,
    rxIn: Double, ryIn: Double,
    rotationDegrees: Double,
    largeArc: Boolean, sweep: Boolean,
    x: Double, y: Double,
) {
    if (rxIn == 0.0 || ryIn == 0.0 || (x0 == x && y0 == y)) {
        out += IconPathSegment.LineTo(x, y)
        return
    }
    var rx = abs(rxIn)
    var ry = abs(ryIn)
    val phi = ((rotationDegrees % 360.0) * PI / 180.0)
    val cosPhi = cos(phi)
    val sinPhi = sin(phi)

    val dx2 = (x0 - x) / 2.0
    val dy2 = (y0 - y) / 2.0
    val x1p = cosPhi * dx2 + sinPhi * dy2
    val y1p = -sinPhi * dx2 + cosPhi * dy2

    val lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry)
    if (lambda > 1.0) {
        val scale = sqrt(lambda)
        rx *= scale
        ry *= scale
    }

    val rxSq = rx * rx
    val rySq = ry * ry
    val x1pSq = x1p * x1p
    val y1pSq = y1p * y1p
    val denominator = rxSq * y1pSq + rySq * x1pSq
    val radicand = if (denominator == 0.0) 0.0 else max(0.0, (rxSq * rySq - rxSq * y1pSq - rySq * x1pSq) / denominator)
    val coef = (if (largeArc == sweep) -1.0 else 1.0) * sqrt(radicand)
    val cxp = coef * (rx * y1p / ry)
    val cyp = coef * -(ry * x1p / rx)

    val centerX = cosPhi * cxp - sinPhi * cyp + (x0 + x) / 2.0
    val centerY = sinPhi * cxp + cosPhi * cyp + (y0 + y) / 2.0

    fun angleBetween(ux: Double, uy: Double, vx: Double, vy: Double): Double {
        val dot = ux * vx + uy * vy
        val len = sqrt((ux * ux + uy * uy) * (vx * vx + vy * vy))
        var degrees = ((acos((dot / len).coerceIn(-1.0, 1.0))) * 180.0 / PI)
        if (ux * vy - uy * vx < 0) degrees = -degrees
        return degrees
    }

    val theta1 = angleBetween(1.0, 0.0, (x1p - cxp) / rx, (y1p - cyp) / ry)
    var deltaTheta = angleBetween((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry)
    if (!sweep && deltaTheta > 0) deltaTheta -= 360.0
    if (sweep && deltaTheta < 0) deltaTheta += 360.0

    val segmentCount = ceil(abs(deltaTheta) / 90.0).toInt().coerceAtLeast(1)
    val delta = deltaTheta / segmentCount
    val t = 4.0 / 3.0 * tan(((delta) * PI / 180.0) / 4.0)

    fun toEllipse(px: Double, py: Double): Pair<Double, Double> {
        val ex = rx * px
        val ey = ry * py
        return (cosPhi * ex - sinPhi * ey + centerX) to (sinPhi * ex + cosPhi * ey + centerY)
    }

    val built = mutableListOf<IconPathSegment.CubicTo>()
    var theta = theta1
    repeat(segmentCount) {
        val thetaNext = theta + delta
        val t0 = ((theta) * PI / 180.0)
        val t1 = ((thetaNext) * PI / 180.0)
        val cosT0 = cos(t0); val sinT0 = sin(t0)
        val cosT1 = cos(t1); val sinT1 = sin(t1)

        val control1 = toEllipse(cosT0 - t * sinT0, sinT0 + t * cosT0)
        val control2 = toEllipse(cosT1 + t * sinT1, sinT1 - t * cosT1)
        val end = toEllipse(cosT1, sinT1)
        built += IconPathSegment.CubicTo(control1.first, control1.second, control2.first, control2.second, end.first, end.second)
        theta = thetaNext
    }
    // Each piece's end point drifts from the true endpoint by a little floating-point error; only the
    // caller's [x], [y] is the contract, so the very last one is pinned to it exactly.
    if (built.isNotEmpty()) {
        val last = built.removeAt(built.lastIndex)
        built += last.copy(x = x, y = y)
    }
    out += built
}

/** A minimal SVG path-data scanner: commands, numbers (including ones packed with no separator) and single-digit arc flags. */
private class SvgPathTokenizer(private val input: String) {
    private var i = 0
    private val n = input.length

    private fun skipSeparators() {
        while (i < n && (input[i] == ' ' || input[i] == ',' || input[i] == '\n' || input[i] == '\t' || input[i] == '\r')) i++
    }

    fun nextCommand(): Char? {
        skipSeparators()
        if (i >= n) return null
        val c = input[i]
        if (!c.isCommandLetter()) return null
        i++
        return c
    }

    /** True when the current position (after separators) is another argument rather than the next command. */
    fun hasMoreArgs(): Boolean {
        skipSeparators()
        return i < n && !input[i].isCommandLetter()
    }

    fun nextNumber(): Double? {
        skipSeparators()
        if (i >= n) return null
        val start = i
        if (input[i] == '+' || input[i] == '-') i++
        while (i < n && input[i].isAsciiDigit()) i++
        if (i < n && input[i] == '.') {
            i++
            while (i < n && input[i].isAsciiDigit()) i++
        }
        if (i < n && (input[i] == 'e' || input[i] == 'E')) {
            val expStart = i
            i++
            if (i < n && (input[i] == '+' || input[i] == '-')) i++
            if (i < n && input[i].isAsciiDigit()) {
                while (i < n && input[i].isAsciiDigit()) i++
            } else {
                i = expStart
            }
        }
        if (i == start) return null
        return input.substring(start, i).toDoubleOrNull()
    }

    /** One `0` or `1`, SVG's arc flags, which are not separated from the value after them. */
    fun nextFlag(): Boolean? {
        skipSeparators()
        if (i >= n) return null
        val c = input[i]
        if (c != '0' && c != '1') return null
        i++
        return c == '1'
    }

    private fun Char.isAsciiDigit(): Boolean = this in '0'..'9'
    private fun Char.isCommandLetter(): Boolean = this in "MmLlHhVvCcSsQqTtAaZz"
}
