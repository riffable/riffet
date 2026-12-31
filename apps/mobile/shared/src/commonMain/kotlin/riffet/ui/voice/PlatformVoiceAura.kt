package riffet.ui.voice

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt

private const val TWO_PI = (PI * 2.0).toFloat()

/**
 * Uniforms driving the 3D Jarvis holographic matrix (`PlatformVoiceAura`).
 * All phases (`corePhase`, `orbitPhase`, `breathPhase`) are monotonically integrated per frame
 * so varying audio energy or state changes NEVER cause phase jumps or backward twitching.
 * Read inside the draw lambda so frame ticks redraw the single GPU node without recomposing.
 */
internal class VoiceAuraUniforms {
    /** Monotonic phase for inner neural shells and synaptic wave propagation (rad). */
    var corePhase: Float = 0.65f
    /** Monotonic phase for counter-rotating 3D orbital gimbal shells (rad). */
    var orbitPhase: Float = 0.45f
    /** Steady clock for gentle breathing and acoustic ripple propagation (s). */
    var breathPhase: Float = 0.80f
    /** Noise-gated, smoothly damped voice energy [0..1]. */
    var energy: Float = 0f
    /** Base spherical radius scale. */
    var scale: Float = 0.225f
    /** Overall luminous presence [0.35..1.0]. */
    var activeWeight: Float = 0.72f
    /** Smooth blend [0..1] for analytical scan mode (Connecting / Thinking). */
    var thinkWeight: Float = 0f
    /** Smooth blend [0..1] for acoustic harmonic ripple mode (Speaking). */
    var speakWeight: Float = 0f
    /** True for the 34dp inline dock orb, which selects the lean compact AGSL shader. */
    var compact: Boolean = false
}

/**
 * Renders the transparent 3D Jarvis holographic matrix:
 * - Android API 33+: hardware-accelerated AGSL 3D ray-sphere Voronoi neural lattice + ray-plane Z-occluded gimbal HUD.
 * - API < 33 / non-Android: Z-occluded geodesic icosahedron + surgical 3D gimbal Canvas fallback.
 */
@Composable
internal expect fun PlatformVoiceAura(
    color: Color,
    dark: Boolean,
    uniforms: VoiceAuraUniforms,
    frameTick: () -> Long,
    modifier: Modifier = Modifier,
)

/**
 * Precomputed, allocation-free fallback geometry for non-AGSL targets:
 * - Subdivided geodesic icosahedral neural cage (1st-order frequency-2 geodesic: 42 vertices, 120 edges)
 * - 3 surgical counter-tilted 3D orbital gimbal rings with true back-to-front Z split around the core
 */
private class JarvisFallbackGeometry(compact: Boolean) {
    data class Vec3(val x: Float, val y: Float, val z: Float)

    data class RingSpec(
        val radius: Float,
        val tiltX: Float,
        val tiltY: Float,
        val tiltZ: Float,
        val spinSpeed: Float,
        val segments: Int,
        val arcStart1: Float,
        val arcEnd1: Float,
        val arcStart2: Float,
        val arcEnd2: Float,
        val strokeScale: Float,
        val intensity: Float,
    )

    val vertices: List<Vec3>
    val edges: List<Pair<Int, Int>>

    init {
        val phi = ((1.0 + sqrt(5.0)) * 0.5).toFloat()
        fun norm(x: Float, y: Float, z: Float): Vec3 {
            val l = sqrt(x * x + y * y + z * z).coerceAtLeast(1e-6f)
            return Vec3(x / l, y / l, z / l)
        }
        val baseVerts = listOf(
            norm(-1f, phi, 0f), norm(1f, phi, 0f), norm(-1f, -phi, 0f), norm(1f, -phi, 0f),
            norm(0f, -1f, phi), norm(0f, 1f, phi), norm(0f, -1f, -phi), norm(0f, 1f, -phi),
            norm(phi, 0f, -1f), norm(phi, 0f, 1f), norm(-phi, 0f, -1f), norm(-phi, 0f, 1f),
        )
        val baseFaces = listOf(
            Triple(0, 11, 5), Triple(0, 5, 1), Triple(0, 1, 7), Triple(0, 7, 10), Triple(0, 10, 11),
            Triple(1, 5, 9), Triple(5, 11, 4), Triple(11, 10, 2), Triple(10, 7, 6), Triple(7, 1, 8),
            Triple(3, 9, 4), Triple(3, 4, 2), Triple(3, 2, 6), Triple(3, 6, 8), Triple(3, 8, 9),
            Triple(4, 9, 5), Triple(2, 4, 11), Triple(6, 2, 10), Triple(8, 6, 7), Triple(9, 8, 1),
        )
        if (compact) {
            vertices = baseVerts
            val edgeSet = LinkedHashSet<Pair<Int, Int>>()
            for ((a, b, c) in baseFaces) {
                edgeSet.add(if (a < b) a to b else b to a)
                edgeSet.add(if (b < c) b to c else c to b)
                edgeSet.add(if (c < a) c to a else a to c)
            }
            edges = edgeSet.toList()
        } else {
            val vList = baseVerts.toMutableList()
            val midCache = HashMap<Long, Int>()
            fun midpoint(i: Int, j: Int): Int {
                val lo = minOf(i, j).toLong()
                val hi = maxOf(i, j).toLong()
                val key = (lo shl 16) or hi
                return midCache.getOrPut(key) {
                    val a = vList[i]
                    val b = vList[j]
                    vList.add(norm((a.x + b.x) * 0.5f, (a.y + b.y) * 0.5f, (a.z + b.z) * 0.5f))
                    vList.lastIndex
                }
            }
            val edgeSet = LinkedHashSet<Pair<Int, Int>>()
            fun addEdge(i: Int, j: Int) {
                edgeSet.add(if (i < j) i to j else j to i)
            }
            for ((a, b, c) in baseFaces) {
                val ab = midpoint(a, b)
                val bc = midpoint(b, c)
                val ca = midpoint(c, a)
                addEdge(a, ab); addEdge(ab, b); addEdge(b, bc); addEdge(bc, c); addEdge(c, ca); addEdge(ca, a)
                addEdge(ab, bc); addEdge(bc, ca); addEdge(ca, ab)
            }
            vertices = vList
            edges = edgeSet.toList()
        }
    }

    val rings: List<RingSpec> = if (compact) {
        listOf(
            RingSpec(0.84f, 1.02f, 0.22f, 0.26f, 0.52f, 40, 0.05f, 0.39f, 0.56f, 0.86f, 1.1f, 1.0f),
            RingSpec(0.96f, -0.84f, 0.56f, -0.44f, -0.38f, 40, 0.12f, 0.49f, 0.69f, 0.93f, 0.9f, 0.80f),
        )
    } else {
        listOf(
            RingSpec(0.82f, 1.14f, 0.18f, 0.22f, 0.42f, 72, 0.04f, 0.38f, 0.55f, 0.86f, 1.15f, 1.0f),
            RingSpec(0.91f, -0.94f, 0.56f, -0.52f, -0.30f, 72, 0.10f, 0.48f, 0.68f, 0.92f, 0.90f, 0.82f),
            RingSpec(0.98f, 0.46f, -0.58f, 0.84f, 0.18f, 72, 0.03f, 0.27f, 0.52f, 0.74f, 0.72f, 0.62f),
        )
    }

    // Reusable projection scratch buffers (zero per-frame allocations)
    val projX = FloatArray(vertices.size)
    val projY = FloatArray(vertices.size)
    val projZ = FloatArray(vertices.size)
    val ringX = FloatArray(73)
    val ringY = FloatArray(73)
    val ringZ = FloatArray(73)
}

@Composable
internal fun JarvisVoiceCoreCanvas(
    color: Color,
    dark: Boolean,
    uniforms: VoiceAuraUniforms,
    frameTick: () -> Long,
    modifier: Modifier = Modifier,
) {
    val fullGeom = remember { JarvisFallbackGeometry(compact = false) }
    val compactGeom = remember { JarvisFallbackGeometry(compact = true) }

    Canvas(modifier = modifier.fillMaxSize()) {
        frameTick()
        val minDim = size.minDimension
        if (minDim <= 1f) return@Canvas
        val compact = minDim < 140f
        val geom = if (compact) compactGeom else fullGeom

        val cx = size.width * 0.5f
        val cy = size.height * 0.5f
        val active = uniforms.activeWeight.coerceIn(0.32f, 1f)
        val energy = uniforms.energy.coerceIn(0f, 1f)
        val think = uniforms.thinkWeight.coerceIn(0f, 1f)
        val speak = uniforms.speakWeight.coerceIn(0f, 1f)
        val breath = sin(uniforms.breathPhase * 1.5f) * 0.014f * active

        val cameraDist = 3.25f
        val sphereRadius = minDim * 0.40f * (1f + breath + 0.045f * energy)
        val blend = if (dark) BlendMode.Plus else BlendMode.SrcOver

        // Hue-preserving spectral palette matching the AGSL shader
        val lum = 0.2126f * color.red + 0.7152f * color.green + 0.0722f * color.blue
        val boosted = Color(
            red = (lum + (color.red - lum) * 1.28f).coerceIn(0.02f, 1f),
            green = (lum + (color.green - lum) * 1.28f).coerceIn(0.02f, 1f),
            blue = (lum + (color.blue - lum) * 1.28f).coerceIn(0.02f, 1f),
            alpha = 1f,
        )
        val deepCol = Color(
            red = boosted.red.pow(1.65f),
            green = boosted.green.pow(1.65f),
            blue = boosted.blue.pow(1.65f),
            alpha = 1f,
        )
        val primary = if (dark) {
            Color(
                red = (boosted.red.pow(0.85f) * 1.12f).coerceIn(0f, 1f),
                green = (boosted.green.pow(0.85f) * 1.12f).coerceIn(0f, 1f),
                blue = (boosted.blue.pow(0.85f) * 1.12f).coerceIn(0f, 1f),
                alpha = 1f,
            )
        } else {
            deepCol
        }
        val hotCore = if (dark) lerp(primary, Color.White, 0.76f) else lerp(boosted, Color.White, 0.42f)

        val baseStroke = if (compact) 0.95.dp.toPx() else 0.75.dp.toPx()

        // 1. Subtle ambient field
        drawCircle(
            brush = Brush.radialGradient(
                0f to primary.copy(alpha = (if (dark) 0.22f else 0.08f) * active * (1f + 0.35f * energy)),
                0.42f to deepCol.copy(alpha = (if (dark) 0.07f else 0.025f) * active),
                1f to Color.Transparent,
                center = Offset(cx, cy),
                radius = sphereRadius * 1.05f,
            ),
            radius = sphereRadius * 1.05f,
            center = Offset(cx, cy),
            blendMode = blend,
        )

        // 2. Back hemisphere of gimbal rings & geodesic lattice (z < 0, behind the core)
        drawGimbalPass(geom, frontPass = false, cx, cy, sphereRadius, cameraDist, baseStroke, uniforms, primary, hotCore, active, energy, dark, blend)
        drawGeodesicPass(geom, frontPass = false, cx, cy, sphereRadius * 0.64f, cameraDist, baseStroke, uniforms, primary, hotCore, active, energy, think, speak, dark, blend)

        // 3. Blazing inverse-square optical singularity core (true 3D center!)
        drawOpticalSingularity(
            cx = cx,
            cy = cy,
            coreR = sphereRadius * (if (compact) 0.34f else 0.28f) * (1f + 0.22f * energy),
            primary = primary,
            vivid = boosted,
            hotCore = hotCore,
            active = active,
            energy = energy,
            dark = dark,
            blend = blend,
        )

        // 4. Front hemisphere of geodesic lattice & gimbal rings (z >= 0, cleanly in front of the core)
        drawGeodesicPass(geom, frontPass = true, cx, cy, sphereRadius * 0.64f, cameraDist, baseStroke, uniforms, primary, hotCore, active, energy, think, speak, dark, blend)
        drawGimbalPass(geom, frontPass = true, cx, cy, sphereRadius, cameraDist, baseStroke, uniforms, primary, hotCore, active, energy, dark, blend)
    }
}

private fun DrawScope.drawGeodesicPass(
    geom: JarvisFallbackGeometry,
    frontPass: Boolean,
    cx: Float,
    cy: Float,
    radius: Float,
    cameraDist: Float,
    baseStroke: Float,
    uniforms: VoiceAuraUniforms,
    primary: Color,
    hotCore: Color,
    active: Float,
    energy: Float,
    think: Float,
    speak: Float,
    dark: Boolean,
    blend: BlendMode,
) {
    val ay = uniforms.corePhase * 0.42f
    val ax = 0.28f + 0.10f * sin(uniforms.corePhase * 0.35f)
    val az = uniforms.corePhase * 0.14f
    val cosX = cos(ax); val sinX = sin(ax)
    val cosY = cos(ay); val sinY = sin(ay)
    val cosZ = cos(az); val sinZ = sin(az)
    val pulse = 1f + 0.03f * speak * sin(uniforms.breathPhase * 4.5f)
    val rEff = radius * pulse

    for (i in geom.vertices.indices) {
        val v = geom.vertices[i]
        val y1 = v.y * cosX - v.z * sinX
        val z1 = v.y * sinX + v.z * cosX
        val x2 = v.x * cosY + z1 * sinY
        val z2 = -v.x * sinY + z1 * cosY
        val x3 = x2 * cosZ - y1 * sinZ
        val y3 = x2 * sinZ + y1 * cosZ
        val persp = cameraDist / (cameraDist - z2 * 0.65f)
        geom.projX[i] = cx + x3 * rEff * persp
        geom.projY[i] = cy + y3 * rEff * persp
        geom.projZ[i] = z2
    }

    for ((a, b) in geom.edges) {
        val zMid = (geom.projZ[a] + geom.projZ[b]) * 0.5f
        if (frontPass != (zMid >= 0f)) continue
        val depth = ((zMid + 1f) * 0.5f).coerceIn(0f, 1f)
        val alpha = (if (frontPass) 0.18f + 0.58f * depth * depth else 0.08f + 0.16f * depth) *
            active * (0.85f + 0.30f * energy + 0.18f * think)
        drawLine(
            color = lerp(primary, hotCore, if (dark) depth * 0.35f else 0.06f).copy(alpha = alpha.coerceIn(0f, 0.92f)),
            start = Offset(geom.projX[a], geom.projY[a]),
            end = Offset(geom.projX[b], geom.projY[b]),
            strokeWidth = (baseStroke * (0.55f + 0.45f * depth)).coerceAtLeast(1f),
            cap = StrokeCap.Round,
            blendMode = blend,
        )
    }

    val nodeR = baseStroke * 1.65f
    for (i in geom.vertices.indices) {
        val z = geom.projZ[i]
        if (frontPass != (z >= 0f)) continue
        val depth = ((z + 1f) * 0.5f).coerceIn(0f, 1f)
        val twinkle = 0.62f + 0.38f * sin(uniforms.breathPhase * (2.2f + 2.8f * think) + i * 0.73f)
        val alpha = (if (frontPass) 0.30f + 0.68f * depth * depth else 0.10f + 0.18f * depth) *
            active * twinkle * (0.85f + 0.35f * energy)
        val center = Offset(geom.projX[i], geom.projY[i])
        val rDot = nodeR * (0.55f + 0.55f * depth)
        if (frontPass) {
            drawCircle(
                brush = Brush.radialGradient(
                    0f to hotCore.copy(alpha = alpha.coerceIn(0f, 1f)),
                    0.45f to primary.copy(alpha = (alpha * 0.42f).coerceIn(0f, 1f)),
                    1f to Color.Transparent,
                    center = center,
                    radius = rDot * 2.4f,
                ),
                radius = rDot * 2.4f,
                center = center,
                blendMode = blend,
            )
        } else {
            drawCircle(
                color = primary.copy(alpha = alpha.coerceIn(0f, 0.7f)),
                radius = rDot * 0.75f,
                center = center,
                blendMode = blend,
            )
        }
    }
}

private fun DrawScope.drawGimbalPass(
    geom: JarvisFallbackGeometry,
    frontPass: Boolean,
    cx: Float,
    cy: Float,
    sphereRadius: Float,
    cameraDist: Float,
    baseStroke: Float,
    uniforms: VoiceAuraUniforms,
    primary: Color,
    hotCore: Color,
    active: Float,
    energy: Float,
    dark: Boolean,
    blend: BlendMode,
) {
    val orbit = uniforms.orbitPhase
    val core = uniforms.corePhase
    for (ring in geom.rings) {
        val segs = ring.segments
        val r3d = ring.radius * (1f + 0.03f * energy)
        val spin = orbit * ring.spinSpeed
        val ax = ring.tiltX + 0.06f * sin(core * 0.32f)
        val ay = ring.tiltY + orbit * (ring.spinSpeed * 0.24f)
        val az = ring.tiltZ
        val cosX = cos(ax); val sinX = sin(ax)
        val cosY = cos(ay); val sinY = sin(ay)
        val cosZ = cos(az); val sinZ = sin(az)

        for (i in 0..segs) {
            val theta = (i.toFloat() / segs) * TWO_PI + spin
            val x = cos(theta) * r3d
            val y = sin(theta) * r3d
            val y1 = y * cosX
            val z1 = y * sinX
            val x2 = x * cosY + z1 * sinY
            val z2 = -x * sinY + z1 * cosY
            val x3 = x2 * cosZ - y1 * sinZ
            val y3 = x2 * sinZ + y1 * cosZ
            val persp = cameraDist / (cameraDist - z2)
            geom.ringX[i] = cx + x3 * sphereRadius * persp
            geom.ringY[i] = cy + y3 * sphereRadius * persp
            geom.ringZ[i] = z2
        }

        val coreStroke = (baseStroke * ring.strokeScale).coerceAtLeast(1f)
        for (i in 0 until segs) {
            val zMid = (geom.ringZ[i] + geom.ringZ[i + 1]) * 0.5f
            if (frontPass != (zMid >= 0f)) continue
            val t = i.toFloat() / segs
            val inArc = (t in ring.arcStart1..ring.arcEnd1) || (t in ring.arcStart2..ring.arcEnd2)
            val depth = ((zMid + 1f) * 0.5f).coerceIn(0f, 1f)
            val arcWeight = if (inArc) 1f else 0.24f
            val alpha = (if (frontPass) 0.24f + 0.72f * depth * depth else 0.10f + 0.22f * depth) *
                arcWeight * ring.intensity * active
            val p0 = Offset(geom.ringX[i], geom.ringY[i])
            val p1 = Offset(geom.ringX[i + 1], geom.ringY[i + 1])

            if (inArc && frontPass) {
                drawLine(
                    color = primary.copy(alpha = (alpha * (if (dark) 0.28f else 0.14f)).coerceIn(0f, 1f)),
                    start = p0,
                    end = p1,
                    strokeWidth = coreStroke * 2.8f,
                    cap = StrokeCap.Round,
                    blendMode = blend,
                )
            }
            drawLine(
                color = lerp(primary, hotCore, if (dark && inArc) depth * 0.48f else 0.08f)
                    .copy(alpha = alpha.coerceIn(0f, 1f)),
                start = p0,
                end = p1,
                strokeWidth = coreStroke * (0.65f + 0.40f * depth),
                cap = StrokeCap.Round,
                blendMode = blend,
            )
        }
    }
}

private fun DrawScope.drawOpticalSingularity(
    cx: Float,
    cy: Float,
    coreR: Float,
    primary: Color,
    vivid: Color,
    hotCore: Color,
    active: Float,
    energy: Float,
    dark: Boolean,
    blend: BlendMode,
) {
    val center = Offset(cx, cy)
    val glowR = coreR * (if (dark) 2.2f else 1.55f)
    drawCircle(
        brush = Brush.radialGradient(
            0f to hotCore.copy(alpha = (if (dark) 0.98f else 0.78f) * active),
            0.22f to vivid.copy(alpha = (if (dark) 0.68f else 0.46f) * active * (0.88f + 0.25f * energy)),
            0.52f to primary.copy(alpha = (if (dark) 0.22f else 0.14f) * active),
            1f to Color.Transparent,
            center = center,
            radius = glowR,
        ),
        radius = glowR,
        center = center,
        blendMode = blend,
    )
}

/** Shared fallback alias for non-Android targets. */
@Composable
internal fun FallbackVoiceAura(
    color: Color,
    dark: Boolean,
    uniforms: VoiceAuraUniforms,
    frameTick: () -> Long,
    modifier: Modifier = Modifier,
) {
    JarvisVoiceCoreCanvas(
        color = color,
        dark = dark,
        uniforms = uniforms,
        frameTick = frameTick,
        modifier = modifier,
    )
}
