package riffet.ui.voice

import android.graphics.Paint
import android.graphics.RuntimeShader
import android.os.Build
import androidx.annotation.RequiresApi
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.nativeCanvas
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.util.concurrent.atomic.AtomicBoolean

@RequiresApi(Build.VERSION_CODES.TIRAMISU)
private object AgslJarvisShaderCache {
    @Volatile
    private var compactShader: RuntimeShader? = null
    @Volatile
    private var fullShader: RuntimeShader? = null
    private val compactFailed = AtomicBoolean(false)
    private val fullFailed = AtomicBoolean(false)
    private val compactLock = Any()
    private val fullLock = Any()

    fun peek(compact: Boolean): RuntimeShader? = if (compact) compactShader else fullShader

    fun hasFailed(compact: Boolean): Boolean = if (compact) compactFailed.get() else fullFailed.get()

    suspend fun getOrCompile(compact: Boolean): RuntimeShader? {
        peek(compact)?.let { return it }
        if (hasFailed(compact)) return null
        return withContext(Dispatchers.Default) {
            val lock = if (compact) compactLock else fullLock
            synchronized(lock) {
                peek(compact)?.let { return@synchronized it }
                if (hasFailed(compact)) return@synchronized null
                val source = if (compact) JARVIS_COMPACT_AGSL else JARVIS_HOLOGRAM_AGSL
                val compiled = runCatching { RuntimeShader(source) }.getOrNull()
                if (compiled != null) {
                    if (compact) compactShader = compiled else fullShader = compiled
                } else {
                    if (compact) compactFailed.set(true) else fullFailed.set(true)
                }
                compiled
            }
        }
    }
}

@Composable
internal actual fun PlatformVoiceAura(
    color: Color,
    dark: Boolean,
    uniforms: VoiceAuraUniforms,
    frameTick: () -> Long,
    modifier: Modifier,
) {
    val compact = uniforms.compact
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !AgslJarvisShaderCache.hasFailed(compact)) {
        val initial = remember(compact) { AgslJarvisShaderCache.peek(compact) }
        val shader by produceState(initialValue = initial, key1 = compact) {
            if (value == null) {
                value = AgslJarvisShaderCache.getOrCompile(compact)
            }
            // Quietly pre-compile the full-screen shader on a background thread while in TEXT_VOICE
            // so expanding to VOICE_ONLY never pays SkSL parse latency.
            if (compact && AgslJarvisShaderCache.peek(compact = false) == null && !AgslJarvisShaderCache.hasFailed(compact = false)) {
                AgslJarvisShaderCache.getOrCompile(compact = false)
            }
        }
        val ready = shader
        if (ready != null) {
            AgslJarvisVoiceAura(
                shader = ready,
                color = color,
                dark = dark,
                compact = compact,
                uniforms = uniforms,
                frameTick = frameTick,
                modifier = modifier,
            )
            return
        }
    }
    JarvisVoiceCoreCanvas(
        color = color,
        dark = dark,
        uniforms = uniforms,
        frameTick = frameTick,
        modifier = modifier,
    )
}

@RequiresApi(Build.VERSION_CODES.TIRAMISU)
@Composable
private fun AgslJarvisVoiceAura(
    shader: RuntimeShader,
    color: Color,
    dark: Boolean,
    compact: Boolean,
    uniforms: VoiceAuraUniforms,
    frameTick: () -> Long,
    modifier: Modifier,
) {
    val paint = remember { Paint(Paint.ANTI_ALIAS_FLAG) }
    Canvas(modifier = modifier.fillMaxSize()) {
        frameTick()
        val w = size.width
        val h = size.height
        if (w <= 1f || h <= 1f) return@Canvas

        shader.setFloatUniform("uResolution", w, h)
        shader.setFloatUniform("uColor", color.red, color.green, color.blue)
        shader.setFloatUniform("uDark", if (dark) 1f else 0f)
        if (!compact) {
            shader.setFloatUniform("uCompact", if (size.minDimension < 140f) 1f else 0f)
        }
        shader.setFloatUniform("uCorePhase", uniforms.corePhase)
        shader.setFloatUniform("uOrbitPhase", uniforms.orbitPhase)
        shader.setFloatUniform("uBreath", uniforms.breathPhase)
        shader.setFloatUniform("uEnergy", uniforms.energy.coerceIn(0f, 1f))
        shader.setFloatUniform("uActive", uniforms.activeWeight.coerceIn(0.32f, 1f))
        shader.setFloatUniform("uThink", uniforms.thinkWeight.coerceIn(0f, 1f))
        shader.setFloatUniform("uSpeak", uniforms.speakWeight.coerceIn(0f, 1f))

        drawIntoCanvas { canvas ->
            // Re-assign shader so HWUI snapshots updated RuntimeShader uniforms every frame with zero allocation.
            paint.shader = shader
            canvas.nativeCanvas.drawRect(0f, 0f, w, h, paint)
        }
    }
}

/**
 * Lean compact AGSL shader dedicated to the 34dp inline voice dock (`TEXT_VOICE`):
 * omits full-stage twin-rails, micro-ticks, and secondary shells so Vulkan PSO compilation on
 * first entry finishes in a fraction of the full-stage time while keeping identical 34dp optics.
 */
private const val JARVIS_COMPACT_AGSL = """
uniform float2 uResolution;
uniform float3 uColor;
uniform float uDark;
uniform float uCorePhase;
uniform float uOrbitPhase;
uniform float uBreath;
uniform float uEnergy;
uniform float uActive;
uniform float uThink;
uniform float uSpeak;

const float PI = 3.14159265;
const float TWO_PI = 6.28318530;
const float CAM_Z = 3.25;
const float FOCAL = 2.55;

float3x3 rotX(float a) { float c = cos(a), s = sin(a); return float3x3(1.0, 0.0, 0.0, 0.0, c, s, 0.0, -s, c); }
float3x3 rotY(float a) { float c = cos(a), s = sin(a); return float3x3(c, 0.0, -s, 0.0, 1.0, 0.0, s, 0.0, c); }
float3x3 rotZ(float a) { float c = cos(a), s = sin(a); return float3x3(c, s, 0.0, -s, c, 0.0, 0.0, 0.0, 1.0); }

float3 hash33(float3 p) {
    float3 p3 = fract(p * float3(0.1031, 0.1030, 0.0973));
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.xxy + p3.yzz) * p3.zyx);
}

float3 voronoi3d(float3 p) {
    float3 base = floor(p - 0.5);
    float3 f = p - base;
    float d1 = 8.0, d2 = 8.0, bestId = 0.0;
    for (int k = 0; k < 2; k++) {
        for (int j = 0; j < 2; j++) {
            for (int i = 0; i < 2; i++) {
                float3 g = float3(float(i), float(j), float(k));
                float3 o = 0.22 + 0.56 * hash33(base + g);
                float3 r = g + o - f;
                float d = dot(r, r);
                if (d < d1) { d2 = d1; d1 = d; bestId = o.x * TWO_PI; }
                else if (d < d2) { d2 = d; }
            }
        }
    }
    return float3(sqrt(max(d2, 1e-6)) - sqrt(max(d1, 1e-6)), sqrt(max(d1, 1e-6)), bestId);
}

half4 main(float2 fragCoord) {
    float minDim = min(uResolution.x, uResolution.y);
    float2 uv = (fragCoord - 0.5 * uResolution) / (0.5 * max(minDim, 1.0));
    uv.y = -uv.y;
    float rScreen = length(uv);
    if (rScreen >= 1.0) return half4(0.0);

    float3 rd = normalize(float3(uv.x, uv.y, -FOCAL));
    float breathScale = 1.0 + 0.014 * sin(uBreath * 1.5) * uActive + 0.045 * uEnergy;
    float b = CAM_Z * rd.z;
    float tCenter = -b;
    float3 pClosest = float3(rd.x * tCenter, rd.y * tCenter, CAM_Z + rd.z * tCenter);
    float dOrigin = length(pClosest) / breathScale;

    float coreR = 0.115 * (1.0 + 0.24 * uEnergy);
    float coreR2 = coreR * coreR;
    float singularity = coreR2 / (dOrigin * dOrigin + coreR2);
    float corePin = exp(-dOrigin * dOrigin * 36.0) * (1.35 + 0.65 * uEnergy);
    float chGlow = singularity * (0.68 + 0.35 * uEnergy);
    float chSharp = 0.0;
    float chHot = corePin * 1.55 + singularity * singularity * (0.80 + 0.42 * uEnergy);
    float coreOcclude = clamp(singularity * 0.92 + corePin * 0.78, 0.0, 1.0);

    // Inner Voronoi neural shell (front + occluded back hemisphere)
    float r1 = 0.44 * breathScale * (1.0 + 0.028 * uSpeak * sin(uBreath * 4.5 - 2.64));
    float disc1 = b * b - (CAM_Z * CAM_Z - r1 * r1);
    if (disc1 > 0.0) {
        float sq = sqrt(disc1);
        float3x3 mS1 = rotY(uCorePhase * 0.42) * rotX(0.28 + 0.10 * sin(uCorePhase * 0.35)) * rotZ(uCorePhase * 0.14);
        float pulseSpeed = 2.0 + 3.0 * uThink + 3.5 * uSpeak;
        float actDrive = 0.35 + 0.65 * (uEnergy + uThink * 0.7 + uSpeak * 0.6);
        for (int side = 0; side < 2; side++) {
            float ts = (side == 1) ? (-b - sq) : (-b + sq);
            float3 nUnit = float3(rd.x * ts, rd.y * ts, CAM_Z + rd.z * ts) / r1;
            float ndotv = clamp(abs(dot(nUnit, -rd)), 0.0, 1.0);
            float sil = smoothstep(0.02, 0.24, ndotv);
            float rimLift = 0.66 + 0.54 * pow(max(1.0 - ndotv, 0.0001), 1.35) * sil;
            float hemiW = ((side == 1) ? 1.0 : 0.34 * (1.0 - coreOcclude * 0.68)) * sil * rimLift * 1.15;
            float3 vor = voronoi3d((mS1 * nUnit) * 3.0);
            float syn = 0.5 + 0.5 * sin(uBreath * pulseSpeed + vor.z + nUnit.y * 4.5);
            float cellA = 0.50 + 0.50 * (syn * syn) * actDrive;
            float eR = vor.x / 0.085, eSharp = exp(-eR * eR);
            float sR = vor.y / 0.145, sSharp = exp(-sR * sR);
            float openMask = 0.34 + 0.66 * smoothstep(-0.32, 0.62, sin(vor.z * 1.7 + nUnit.x * 3.0));
            chSharp += hemiW * eSharp * openMask * (0.72 + 0.48 * cellA);
            chGlow += hemiW * (exp(-(vor.x / 0.272) * (vor.x / 0.272)) * 0.20 * openMask + exp(-(vor.y / 0.333) * (vor.y / 0.333)) * 0.24 * cellA) * 0.72;
            chHot += hemiW * (sSharp * cellA * (1.30 + 0.55 * uEnergy) + eSharp * eSharp * cellA * 0.38);
        }
    }

    // Two crisp 3D Z-occluded gimbal rings
    float rfSharp = 0.0, rfGlow = 0.0, rfHot = 0.0;
    float rbSharp = 0.0, rbGlow = 0.0, rbHot = 0.0;
    float ringBreath = 1.0 + 0.012 * sin(uBreath * 1.5) * uActive + 0.030 * uEnergy;
    for (int ri = 0; ri < 2; ri++) {
        float rEff = (ri == 0 ? 0.83 : 0.95) * ringBreath;
        float3x3 mR = (ri == 0)
            ? (rotZ(0.26) * rotY(0.22) * rotX(1.02))
            : (rotZ(-0.44) * rotY(0.56) * rotX(-0.84));
        float denom = dot(rd, mR[2]);
        if (abs(denom) <= 0.035) continue;
        float tHit = -(CAM_Z * mR[2].z) / denom;
        if (tHit <= 0.1) continue;
        float3 hit = float3(rd.x * tHit, rd.y * tHit, CAM_Z + rd.z * tHit);
        float uC = dot(hit, mR[0]), vC = dot(hit, mR[1]);
        float rr = sqrt(uC * uC + vC * vC) + 1e-6;
        float dr = abs(rr - rEff);
        if (dr > 0.14) continue;

        float spin = (ri == 0) ? (uOrbitPhase * 0.52) : (-uOrbitPhase * 0.38);
        float aNorm = fract((atan(vC, uC) + spin) / TWO_PI);
        float pxW = (tHit / FOCAL) * (2.0 / max(minDim, 1.0)) / max(abs(denom), 0.34);
        float wHair = max(0.009, pxW * 1.15);
        float wGlow = max(0.020, pxW * 3.00);
        float arcMask = (ri == 0)
            ? clamp(smoothstep(0.04, 0.07, aNorm) * (1.0 - smoothstep(0.35, 0.39, aNorm)) + smoothstep(0.55, 0.58, aNorm) * (1.0 - smoothstep(0.83, 0.87, aNorm)), 0.0, 1.0)
            : clamp(smoothstep(0.10, 0.13, aNorm) * (1.0 - smoothstep(0.46, 0.50, aNorm)) + smoothstep(0.68, 0.71, aNorm) * (1.0 - smoothstep(0.90, 0.94, aNorm)), 0.0, 1.0);
        float rB = dr / (wHair * 0.78), rM = dr / (wHair * 1.10), rG = dr / wGlow;
        float baseTrack = exp(-rB * rB) * (ri == 0 ? 0.30 : 0.24);
        float mainArc = exp(-rM * rM) * arcMask * (ri == 0 ? 1.05 : 0.96);
        float glow = exp(-rG * rG) * (0.05 + 0.20 * arcMask);
        float aB = (ri == 0 ? 0.37 : 0.48) * TWO_PI - spin;
        float dx = uC - rEff * cos(aB), dy = vC - rEff * sin(aB);
        float beacon = exp(-(dx * dx + dy * dy) / (0.032 * 0.032));
        float inten = (ri == 0) ? 1.05 : 0.82;
        float sE = (baseTrack + mainArc) * inten;
        float gE = (glow + beacon * 0.34) * inten;
        float hE = (mainArc * 0.42 + beacon * 1.65) * inten;
        float zCue = clamp((hit.z + 1.05) / 2.1, 0.25, 1.0);
        float depthMod = 0.32 + 0.68 * zCue * zCue;
        if (tHit < tCenter) { rfSharp += sE * depthMod; rfGlow += gE * depthMod; rfHot += hE * depthMod; }
        else { rbSharp += sE * depthMod * 0.50; rbGlow += gE * depthMod * 0.42; rbHot += hE * depthMod * 0.40; }
    }

    float edgeFade = 1.0 - smoothstep(0.87, 0.995, rScreen);
    float backAtt = 1.0 - coreOcclude * 0.70;
    float ambient = exp(-rScreen * rScreen * 5.0) * (0.26 + 0.18 * uEnergy);
    float totGlow = (ambient + chGlow + rbGlow * backAtt + rfGlow) * uActive * edgeFade;
    float totSharp = (chSharp + rbSharp * backAtt + rfSharp) * uActive * edgeFade;
    float totHot = (chHot + rbHot * backAtt + rfHot) * uActive * edgeFade;

    float3 rawBase = clamp(uColor, float3(0.02), float3(1.0));
    float lum = dot(rawBase, float3(0.2126, 0.7152, 0.0722));
    float3 base = clamp(float3(lum) + (rawBase - float3(lum)) * 1.28, float3(0.02), float3(1.0));

    if (uDark > 0.5) {
        float3 deepCol = pow(base, float3(1.72));
        float3 vividCol = clamp(pow(base, float3(0.85)) * 1.15, float3(0.0), float3(1.0));
        float3 hotCol = clamp(vividCol * 0.30 + float3(0.74, 0.76, 0.78), float3(0.0), float3(1.0));
        float3 hdr = totGlow * deepCol * 1.05 + totSharp * vividCol * 1.42 + totHot * hotCol * 1.80;
        float3 rgb = float3(1.0) - exp(-hdr * 1.25);
        return half4(rgb, clamp(max(rgb.r, max(rgb.g, rgb.b)), 0.0, 1.0));
    } else {
        float3 inkDeep = pow(base, float3(1.60)) * 0.86;
        float3 inkVivid = clamp(pow(base, float3(0.96)) * 1.08, float3(0.0), float3(1.0));
        float3 jewelGlint = clamp(inkVivid * 0.45 + float3(0.55, 0.58, 0.62), float3(0.0), float3(1.0));
        float a1 = clamp(1.0 - exp(-totGlow * 0.30), 0.0, 0.48);
        float a2 = clamp(1.0 - exp(-totSharp * 1.45), 0.0, 0.94);
        float a3 = clamp(1.0 - exp(-totHot * 1.35), 0.0, 0.92) * 0.82;
        float3 c3 = mix(inkVivid, jewelGlint, smoothstep(0.95, 2.50, totHot) * 0.68);
        float3 P = inkVivid * a1; float A = a1;
        P = inkDeep * a2 + P * (1.0 - a2); A = a2 + A * (1.0 - a2);
        P = c3 * a3 + P * (1.0 - a3); A = a3 + A * (1.0 - a3);
        return half4(clamp(P, float3(0.0), float3(A)), clamp(A, 0.0, 1.0));
    }
}
"""

/**
 * Cinema-grade 3D J.A.R.V.I.S. holographic neural matrix in Android AGSL (SkSL):
 * - Blazing inverse-square singularity core + subtle architectural starburst rays
 * - Concentric open 3D Voronoi crystalline neural lattice shells (fast 2x2x2 octant neighborhood)
 * - Pole-free icosahedral 3D geodesic outer holographic lattice with soft silhouette feathering (zero marble/bubble edge)
 * - 4 analytical 3D ray-plane Stark-Industries gimbal astrolabe rings with true 3D Z-depth occlusion behind/in front of the core,
 *   cleanly separated double-rail caliper arcs, micro-graduated HUD ticks, and isotropic Euclidean orbital beacons
 * - Hue-preserving spectral grading with valid premultiplied alpha for both Dark (HDR glow) and Light (crystal optics) themes
 */
private const val JARVIS_HOLOGRAM_AGSL = """
uniform float2 uResolution;
uniform float3 uColor;
uniform float uDark;
uniform float uCompact;
uniform float uCorePhase;
uniform float uOrbitPhase;
uniform float uBreath;
uniform float uEnergy;
uniform float uActive;
uniform float uThink;
uniform float uSpeak;

const float PI = 3.14159265;
const float TWO_PI = 6.28318530;
const float CAM_Z = 3.25;
const float FOCAL = 2.55;

float3x3 rotX(float a) {
    float c = cos(a), s = sin(a);
    return float3x3(
        1.0, 0.0, 0.0,
        0.0,   c,   s,
        0.0,  -s,   c
    );
}

float3x3 rotY(float a) {
    float c = cos(a), s = sin(a);
    return float3x3(
          c, 0.0,  -s,
        0.0, 1.0, 0.0,
          s, 0.0,   c
    );
}

float3x3 rotZ(float a) {
    float c = cos(a), s = sin(a);
    return float3x3(
          c,   s, 0.0,
         -s,   c, 0.0,
        0.0, 0.0, 1.0
    );
}

float3 hash33(float3 p) {
    float3 p3 = fract(p * float3(0.1031, 0.1030, 0.0973));
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.xxy + p3.yzz) * p3.zyx);
}

// Fast 2x2x2 octant-adaptive 3D Voronoi returning (edgeDist, nodeDist, cellPhase).
float3 voronoi3d(float3 p) {
    float3 base = floor(p - 0.5);
    float3 f = p - base;
    float d1 = 8.0;
    float d2 = 8.0;
    float bestId = 0.0;

    for (int k = 0; k < 2; k++) {
        for (int j = 0; j < 2; j++) {
            for (int i = 0; i < 2; i++) {
                float3 g = float3(float(i), float(j), float(k));
                float3 o = 0.22 + 0.56 * hash33(base + g);
                float3 r = g + o - f;
                float d = dot(r, r);
                if (d < d1) {
                    d2 = d1;
                    d1 = d;
                    bestId = o.x * TWO_PI;
                } else if (d < d2) {
                    d2 = d;
                }
            }
        }
    }
    float sd1 = sqrt(max(d1, 1e-6));
    float sd2 = sqrt(max(d2, 1e-6));
    return float3(sd2 - sd1, sd1, bestId);
}

// Pole-free 6-axis icosahedral 3D geodesic web returning (sharpWeb, softHalo, vertices).
float3 evalGeodesic(float3 nUnit, float3x3 mShell, float freq) {
    float3 q = mShell * nUnit;
    // Normalized golden-ratio icosahedral symmetry axes: (0, +-1, phi) / sqrt(1 + phi^2)
    const float A = 0.52573111;
    const float B = 0.85065081;

    float d0 = abs(sin(dot(q, float3(0.0,  A,  B)) * freq));
    float d1 = abs(sin(dot(q, float3(0.0, -A,  B)) * freq));
    float d2 = abs(sin(dot(q, float3(  A,  B, 0.0)) * freq));
    float d3 = abs(sin(dot(q, float3( -A,  B, 0.0)) * freq));
    float d4 = abs(sin(dot(q, float3(  B, 0.0,  A)) * freq));
    float d5 = abs(sin(dot(q, float3(  B, 0.0, -A)) * freq));

    float s0 = exp(-d0 * d0 * 380.0);
    float s1 = exp(-d1 * d1 * 380.0);
    float s2 = exp(-d2 * d2 * 380.0);
    float s3 = exp(-d3 * d3 * 380.0);
    float s4 = exp(-d4 * d4 * 380.0);
    float s5 = exp(-d5 * d5 * 380.0);

    float h0 = exp(-d0 * d0 * 32.0);
    float h1 = exp(-d1 * d1 * 32.0);
    float h2 = exp(-d2 * d2 * 32.0);
    float h3 = exp(-d3 * d3 * 32.0);
    float h4 = exp(-d4 * d4 * 32.0);
    float h5 = exp(-d5 * d5 * 32.0);

    // Track top two filament strengths to isolate crisp geodesic vertex intersections
    float top1 = s0, top2 = 0.0;
    float v;
    v = s1; if (v > top1) { top2 = top1; top1 = v; } else if (v > top2) { top2 = v; }
    v = s2; if (v > top1) { top2 = top1; top1 = v; } else if (v > top2) { top2 = v; }
    v = s3; if (v > top1) { top2 = top1; top1 = v; } else if (v > top2) { top2 = v; }
    v = s4; if (v > top1) { top2 = top1; top1 = v; } else if (v > top2) { top2 = v; }
    v = s5; if (v > top1) { top2 = top1; top1 = v; } else if (v > top2) { top2 = v; }

    float web = clamp((s0 + s1 + s2 + s3 + s4 + s5) * 0.44, 0.0, 1.35);
    float halo = clamp((h0 + h1 + h2 + h3 + h4 + h5) * 0.07, 0.0, 0.45);
    float verts = pow(max(top1 * top2, 0.0001), 0.85);
    return float3(web, halo, verts);
}

// Evaluates one Voronoi holographic shell (both front & back hemispheres with soft silhouette).
void addVoronoiShell(
    float3 rd, float b, float rShell, float freq, float3x3 mShell, float weight,
    float coreOcclude, bool isCompact,
    inout float chGlow, inout float chSharp, inout float chHot
) {
    float cS = CAM_Z * CAM_Z - rShell * rShell;
    float disc = b * b - cS;
    if (disc <= 0.0) return;
    float sq = sqrt(disc);

    float pulseSpeed = 2.0 + 3.0 * uThink + 3.5 * uSpeak;
    float edgeW = isCompact ? 0.085 : 0.038;
    float sparkW = isCompact ? 0.145 : 0.088;
    float actDrive = 0.35 + 0.65 * (uEnergy + uThink * 0.7 + uSpeak * 0.6);

    for (int side = 0; side < 2; side++) {
        bool isFront = (side == 1);
        float ts = isFront ? (-b - sq) : (-b + sq);
        float3 ps = float3(rd.x * ts, rd.y * ts, CAM_Z + rd.z * ts);
        float3 nUnit = ps / rShell;
        float ndotv = clamp(abs(dot(nUnit, -rd)), 0.0, 1.0);

        float silhouetteSoft = smoothstep(0.02, 0.24, ndotv);
        float rimLift = 0.66 + 0.54 * pow(max(1.0 - ndotv, 0.0001), 1.35) * silhouetteSoft;
        float hemiW = (isFront ? 1.0 : 0.34) * silhouetteSoft * rimLift * weight;
        if (!isFront) {
            hemiW *= (1.0 - coreOcclude * 0.68);
        }

        float3 q = (mShell * nUnit) * freq;
        float3 vor = voronoi3d(q);
        float edgeD = vor.x;
        float nodeD = vor.y;
        float cellPh = vor.z;

        float synWave = 0.5 + 0.5 * sin(uBreath * pulseSpeed + cellPh + nUnit.y * 4.5);
        float cellActive = 0.50 + 0.50 * (synWave * synWave) * actDrive;

        float edgeRatio = edgeD / edgeW;
        float edgeSharp = exp(-edgeRatio * edgeRatio);
        float edgeGlowRatio = edgeD / (edgeW * 3.2);
        float edgeGlow = exp(-edgeGlowRatio * edgeGlowRatio) * 0.20;

        float sparkRatio = nodeD / sparkW;
        float sparkSharp = exp(-sparkRatio * sparkRatio);
        float sparkGlowRatio = nodeD / (sparkW * 2.3);
        float sparkGlow = exp(-sparkGlowRatio * sparkGlowRatio) * 0.24;

        float openMask = 0.34 + 0.66 * smoothstep(-0.32, 0.62, sin(cellPh * 1.7 + nUnit.x * 3.0));

        chSharp += hemiW * edgeSharp * openMask * (0.72 + 0.48 * cellActive);
        chGlow += hemiW * (edgeGlow * openMask + sparkGlow * cellActive) * 0.72;
        chHot += hemiW * (
            sparkSharp * cellActive * (1.30 + 0.55 * uEnergy) +
            edgeSharp * edgeSharp * cellActive * 0.38
        );
    }
}

// Evaluates the outer open geodesic holographic lattice shell (front & back hemispheres).
void addGeodesicShell(
    float3 rd, float b, float rShell, float freq, float3x3 mShell, float weight,
    float coreOcclude,
    inout float chGlow, inout float chSharp, inout float chHot
) {
    float cS = CAM_Z * CAM_Z - rShell * rShell;
    float disc = b * b - cS;
    if (disc <= 0.0) return;
    float sq = sqrt(disc);

    for (int side = 0; side < 2; side++) {
        bool isFront = (side == 1);
        float ts = isFront ? (-b - sq) : (-b + sq);
        float3 ps = float3(rd.x * ts, rd.y * ts, CAM_Z + rd.z * ts);
        float3 nUnit = ps / rShell;
        float ndotv = clamp(abs(dot(nUnit, -rd)), 0.0, 1.0);

        float silhouetteSoft = smoothstep(0.02, 0.24, ndotv);
        float rimLift = 0.66 + 0.54 * pow(max(1.0 - ndotv, 0.0001), 1.35) * silhouetteSoft;
        float hemiW = (isFront ? 1.0 : 0.34) * silhouetteSoft * rimLift * weight;
        if (!isFront) {
            hemiW *= (1.0 - coreOcclude * 0.68);
        }

        float3 geo = evalGeodesic(nUnit, mShell, PI * freq);
        float3 qM = mShell * nUnit;
        float region = 0.44 + 0.56 * smoothstep(-0.20, 0.55, cos(qM.y * 3.2 + qM.x * 2.1));
        float wave = 0.72 + 0.28 * sin(uBreath * (2.2 + 2.8 * uThink) - qM.z * 5.0);

        chSharp += hemiW * geo.x * region * wave * 0.88;
        chGlow += hemiW * geo.y * region * 0.60;
        chHot += hemiW * geo.z * (1.50 + 0.65 * uEnergy) * wave;
    }
}

// Evaluates one analytical 3D ray-plane orbital gimbal ring with exact Z-occlusion & isotropic beacons.
void addGimbalRing(
    float3 rd, float tCenter, float minDim, bool isCompact,
    float rEff, float tx, float ty, float tz, float spin, int style, float intensity,
    inout float rfSharp, inout float rfGlow, inout float rfHot,
    inout float rbSharp, inout float rbGlow, inout float rbHot
) {
    float3x3 mR = rotZ(tz) * rotY(ty) * rotX(tx);
    float3 U = mR[0];
    float3 V = mR[1];
    float3 N = mR[2];

    float denom = dot(rd, N);
    if (abs(denom) <= 0.035) return;
    float tHit = -(CAM_Z * N.z) / denom;
    if (tHit <= 0.1) return;

    float3 hit = float3(rd.x * tHit, rd.y * tHit, CAM_Z + rd.z * tHit);
    float uC = dot(hit, U);
    float vC = dot(hit, V);
    float rr = sqrt(uC * uC + vC * vC) + 1e-6;
    if (abs(rr - rEff) > 0.14) return;

    float ang = atan(vC, uC) + spin;
    float aNorm = fract(ang / TWO_PI);

    float pxW = (tHit / FOCAL) * (2.0 / max(minDim, 1.0)) / max(abs(denom), 0.34);
    float dr = abs(rr - rEff);
    float wHair = max(isCompact ? 0.009 : 0.0025, pxW * 1.15);
    float wGlow = max(isCompact ? 0.020 : 0.0078, pxW * 3.00);
    float dotR = isCompact ? 0.032 : 0.020;
    float dotR2 = dotR * dotR;

    float sE = 0.0;
    float gE = 0.0;
    float hE = 0.0;

    if (style == 0) {
        float arc1 = smoothstep(0.04, 0.07, aNorm) * (1.0 - smoothstep(0.35, 0.39, aNorm));
        float arc2 = smoothstep(0.55, 0.58, aNorm) * (1.0 - smoothstep(0.83, 0.87, aNorm));
        float arcMask = clamp(arc1 + arc2, 0.0, 1.0);

        float rBase = dr / (wHair * 0.80);
        float baseTrack = exp(-rBase * rBase) * 0.30;
        float rMain = dr / (wHair * 1.12);
        float mainArc = exp(-rMain * rMain) * arcMask * 1.05;
        float rG = dr / wGlow;
        float glow = exp(-rG * rG) * (0.06 + 0.22 * arcMask);

        float twinRail = 0.0;
        float ticks = 0.0;
        if (!isCompact) {
            float drIn = abs(rr - (rEff - 0.038)) / (wHair * 0.72);
            twinRail = exp(-drIn * drIn) * arc1 * 0.70;
            float tickSpan = smoothstep(0.08, 0.10, aNorm) * (1.0 - smoothstep(0.32, 0.34, aNorm));
            float tickBand = smoothstep(rEff - 0.034, rEff - 0.029, rr) * (1.0 - smoothstep(rEff - 0.010, rEff - 0.005, rr));
            float tickComb = pow(max(cos(ang * 56.0), 0.0), 20.0);
            ticks = tickSpan * tickBand * tickComb * 0.82;
        }

        float aB1 = 0.37 * TWO_PI - spin;
        float aB2 = 0.85 * TWO_PI - spin;
        float dx1 = uC - rEff * cos(aB1), dy1 = vC - rEff * sin(aB1);
        float dx2 = uC - rEff * cos(aB2), dy2 = vC - rEff * sin(aB2);
        float b1 = exp(-(dx1 * dx1 + dy1 * dy1) / dotR2);
        float b2 = exp(-(dx2 * dx2 + dy2 * dy2) / (dotR2 * 0.78));

        sE = (baseTrack + mainArc + twinRail + ticks) * intensity;
        gE = (glow + (b1 + b2) * 0.36) * intensity;
        hE = (mainArc * 0.45 + (b1 + b2) * 1.75) * intensity;
    } else if (style == 1) {
        float arc1 = smoothstep(0.10, 0.13, aNorm) * (1.0 - smoothstep(0.46, 0.50, aNorm));
        float arc2 = smoothstep(0.68, 0.71, aNorm) * (1.0 - smoothstep(0.90, 0.94, aNorm));
        float arcMask = clamp(arc1 + arc2, 0.0, 1.0);

        float rBase = dr / (wHair * 0.75);
        float baseTrack = exp(-rBase * rBase) * 0.24;
        float rMain = dr / (wHair * 1.05);
        float mainArc = exp(-rMain * rMain) * arcMask * 0.96;
        float rG = dr / wGlow;
        float glow = exp(-rG * rG) * (0.05 + 0.18 * arcMask);

        float aB1 = 0.48 * TWO_PI - spin;
        float dx1 = uC - rEff * cos(aB1), dy1 = vC - rEff * sin(aB1);
        float b1 = exp(-(dx1 * dx1 + dy1 * dy1) / (dotR2 * 0.85));

        sE = (baseTrack + mainArc) * intensity;
        gE = (glow + b1 * 0.30) * intensity;
        hE = (mainArc * 0.38 + b1 * 1.60) * intensity;
    } else if (style == 2) {
        float arc1 = smoothstep(0.03, 0.06, aNorm) * (1.0 - smoothstep(0.24, 0.28, aNorm));
        float arc2 = smoothstep(0.52, 0.55, aNorm) * (1.0 - smoothstep(0.72, 0.76, aNorm));
        float arcMask = clamp(arc1 + arc2, 0.0, 1.0);

        float rMain = dr / (wHair * 0.90);
        float mainArc = exp(-rMain * rMain) * arcMask * 0.85;
        float rG = dr / wGlow;
        float glow = exp(-rG * rG) * (0.14 * arcMask);

        float tickSpan = smoothstep(0.55, 0.57, aNorm) * (1.0 - smoothstep(0.70, 0.72, aNorm));
        float tickBand = smoothstep(rEff + 0.004, rEff + 0.008, rr) * (1.0 - smoothstep(rEff + 0.022, rEff + 0.027, rr));
        float tickComb = pow(max(cos(ang * 72.0), 0.0), 22.0);
        float ticks = tickSpan * tickBand * tickComb * 0.72;

        sE = (mainArc + ticks) * intensity;
        gE = glow * intensity;
        hE = mainArc * 0.32 * intensity;
    } else {
        float dash = smoothstep(0.15, 0.35, cos(ang * 6.0));
        float rBase = dr / (wHair * 0.72);
        float baseTrack = exp(-rBase * rBase) * (0.18 + 0.65 * dash);
        float rG = dr / wGlow;
        float glow = exp(-rG * rG) * (0.05 + 0.12 * dash);

        sE = baseTrack * intensity;
        gE = glow * intensity;
        hE = baseTrack * 0.35 * intensity;
    }

    float zCue = clamp((hit.z + 1.05) / 2.1, 0.25, 1.0);
    float depthMod = 0.32 + 0.68 * zCue * zCue;
    if (tHit < tCenter) {
        rfSharp += sE * depthMod;
        rfGlow += gE * depthMod;
        rfHot += hE * depthMod;
    } else {
        rbSharp += sE * depthMod * 0.50;
        rbGlow += gE * depthMod * 0.42;
        rbHot += hE * depthMod * 0.40;
    }
}

half4 main(float2 fragCoord) {
    float minDim = min(uResolution.x, uResolution.y);
    float2 uv = (fragCoord - 0.5 * uResolution) / (0.5 * max(minDim, 1.0));
    uv.y = -uv.y;

    float rScreen = length(uv);
    if (rScreen >= 1.0) {
        return half4(0.0);
    }

    bool isCompact = uCompact > 0.5;
    float3 rd = normalize(float3(uv.x, uv.y, -FOCAL));

    float breathScale = 1.0 + 0.014 * sin(uBreath * 1.5) * uActive + 0.045 * uEnergy;
    float b = CAM_Z * rd.z;
    float tCenter = -b;

    float3 pClosest = float3(rd.x * tCenter, rd.y * tCenter, CAM_Z + rd.z * tCenter);
    float dOrigin = length(pClosest) / breathScale;

    float chGlow = 0.0;
    float chSharp = 0.0;
    float chHot = 0.0;

    // 1. Blazing inverse-square singularity core + subtle architectural starburst rays
    float coreR = (isCompact ? 0.115 : 0.068) * (1.0 + 0.24 * uEnergy);
    float coreR2 = coreR * coreR;
    float singularity = coreR2 / (dOrigin * dOrigin + coreR2);
    float corePin = exp(-dOrigin * dOrigin * (isCompact ? 36.0 : 96.0)) * (1.35 + 0.65 * uEnergy);

    float ang2d = atan(uv.y, uv.x);
    float rayPat = 0.5 + 0.5 * cos(ang2d * 12.0 + uCorePhase * 0.65) * cos(ang2d * 7.0 - uOrbitPhase * 0.45);
    float raySharp = pow(max(rayPat, 0.0001), 4.5);
    float radDiff = (dOrigin - 0.17) / 0.24;
    float radialEnv = exp(-radDiff * radDiff) * smoothstep(0.03, 0.13, dOrigin);
    float volRays = raySharp * radialEnv * (0.20 + 0.52 * uEnergy + 0.30 * uSpeak + 0.22 * uThink);

    chGlow += singularity * (0.68 + 0.35 * uEnergy) + volRays * 0.50;
    chSharp += volRays * 0.42;
    chHot += corePin * 1.55 + singularity * singularity * (0.80 + 0.42 * uEnergy);
    float coreOcclude = clamp(singularity * 0.92 + corePin * 0.78, 0.0, 1.0);

    // 2. Concentric open 3D holographic neural shells (single call site per shell type to keep SkSL/SPIR-V compact)
    float3x3 mS1 = rotY(uCorePhase * 0.42) * rotX(0.28 + 0.10 * sin(uCorePhase * 0.35)) * rotZ(uCorePhase * 0.14);
    float3x3 mS2 = rotY(-uOrbitPhase * 0.30 + 0.9) * rotX(-0.46) * rotZ(-uOrbitPhase * 0.12);

    for (int s = 0; s < 2; s++) {
        if (isCompact && s == 1) break;
        float rV = (s == 0)
            ? ((isCompact ? 0.44 : 0.34) * breathScale * (1.0 + 0.028 * uSpeak * sin(uBreath * 4.5 - (isCompact ? 2.64 : 2.04))))
            : (0.54 * breathScale * (1.0 + 0.028 * uSpeak * sin(uBreath * 4.5 - 3.24)));
        float fV = (s == 0) ? (isCompact ? 3.0 : 4.8) : 4.2;
        float wV = (s == 0) ? (isCompact ? 1.15 : 1.18) : 0.96;
        float3x3 mV = (s == 0) ? mS1 : mS2;
        addVoronoiShell(rd, b, rV, fV, mV, wV, coreOcclude, isCompact, chGlow, chSharp, chHot);
    }

    float3x3 mGeo = isCompact ? mS2 : (rotY(uOrbitPhase * 0.18 + 2.1) * rotX(0.62));
    float rGeo = (isCompact ? 0.64 : 0.70) * breathScale * (1.0 + 0.028 * uSpeak * sin(uBreath * 4.5 - (isCompact ? 3.84 : 4.20)));
    float fGeo = isCompact ? 2.2 : 2.5;
    float wGeo = isCompact ? 0.72 : 0.74;
    addGeodesicShell(rd, b, rGeo, fGeo, mGeo, wGeo, coreOcclude, chGlow, chSharp, chHot);

    // 3. Analytical 3D ray-plane Stark-Industries gimbal astrolabe rings (single loop call site)
    float rfSharp = 0.0, rfGlow = 0.0, rfHot = 0.0;
    float rbSharp = 0.0, rbGlow = 0.0, rbHot = 0.0;
    float ringBreath = 1.0 + 0.012 * sin(uBreath * 1.5) * uActive + 0.030 * uEnergy;

    for (int ri = 0; ri < 4; ri++) {
        if (isCompact && ri >= 2) break;
        float rEff = 0.81 * ringBreath;
        float tx = 0.0, ty = 0.0, tz = 0.0, spin = 0.0, inten = 1.0;
        int style = 0;
        if (ri == 0) {
            rEff = (isCompact ? 0.83 : 0.81) * ringBreath;
            tx = isCompact ? 1.02 : (1.14 + 0.05 * sin(uCorePhase * 0.32));
            ty = isCompact ? 0.22 : (0.18 + uOrbitPhase * 0.10);
            tz = isCompact ? 0.26 : 0.22;
            spin = uOrbitPhase * (isCompact ? 0.52 : 0.42);
            style = 0;
            inten = isCompact ? 1.05 : 1.18;
        } else if (ri == 1) {
            rEff = (isCompact ? 0.95 : 0.90) * ringBreath;
            tx = isCompact ? -0.84 : (-0.94 + 0.05 * cos(uCorePhase * 0.28));
            ty = isCompact ? 0.56 : (0.56 - uOrbitPhase * 0.08);
            tz = isCompact ? -0.44 : -0.52;
            spin = -uOrbitPhase * (isCompact ? 0.38 : 0.30);
            style = 1;
            inten = isCompact ? 0.82 : 0.95;
        } else if (ri == 2) {
            rEff = (0.97 + 0.025 * uEnergy) * ringBreath;
            tx = 0.46;
            ty = -0.58 + uOrbitPhase * 0.06;
            tz = 0.84;
            spin = uOrbitPhase * 0.18;
            style = 2;
            inten = 0.72;
        } else {
            rEff = 0.58 * ringBreath;
            tx = -0.68 + 0.06 * sin(uCorePhase * 0.4);
            ty = -0.42 + uCorePhase * 0.16;
            tz = 0.35;
            spin = -uCorePhase * 0.65;
            style = 3;
            inten = 0.76;
        }
        addGimbalRing(rd, tCenter, minDim, isCompact, rEff, tx, ty, tz, spin, style, inten,
            rfSharp, rfGlow, rfHot, rbSharp, rbGlow, rbHot);
    }

    // 4. Composite back rings -> core -> front rings with smooth bounding fade
    float edgeFade = 1.0 - smoothstep(0.87, 0.995, rScreen);
    float backAtt = 1.0 - coreOcclude * 0.70;
    float ambient = exp(-rScreen * rScreen * 5.0) * (0.26 + 0.18 * uEnergy);

    float totGlow = (ambient + chGlow + rbGlow * backAtt + rfGlow) * uActive * edgeFade;
    float totSharp = (chSharp + rbSharp * backAtt + rfSharp) * uActive * edgeFade;
    float totHot = (chHot + rbHot * backAtt + rfHot) * uActive * edgeFade;

    // 5. Hue-preserving chroma lift & spectral grading
    float3 rawBase = clamp(uColor, float3(0.02), float3(1.0));
    float lum = dot(rawBase, float3(0.2126, 0.7152, 0.0722));
    float3 base = clamp(float3(lum) + (rawBase - float3(lum)) * 1.28, float3(0.02), float3(1.0));

    if (uDark > 0.5) {
        float3 deepCol = pow(base, float3(1.72));
        float3 vividCol = clamp(pow(base, float3(0.85)) * 1.15, float3(0.0), float3(1.0));
        float3 hotCol = clamp(vividCol * 0.30 + float3(0.74, 0.76, 0.78), float3(0.0), float3(1.0));

        float3 hdr = totGlow * deepCol * 1.05 + totSharp * vividCol * 1.42 + totHot * hotCol * 1.80;
        float3 rgb = float3(1.0) - exp(-hdr * 1.25);
        float a = clamp(max(rgb.r, max(rgb.g, rgb.b)), 0.0, 1.0);
        return half4(rgb, a);
    } else {
        float3 inkDeep = pow(base, float3(1.60)) * 0.86;
        float3 inkVivid = clamp(pow(base, float3(0.96)) * 1.08, float3(0.0), float3(1.0));
        float3 jewelGlint = clamp(inkVivid * 0.45 + float3(0.55, 0.58, 0.62), float3(0.0), float3(1.0));

        float a1 = clamp(1.0 - exp(-totGlow * 0.30), 0.0, 0.48);
        float a2 = clamp(1.0 - exp(-totSharp * 1.45), 0.0, 0.94);
        float a3 = clamp(1.0 - exp(-totHot * 1.35), 0.0, 0.92) * 0.82;
        float glintMix = smoothstep(0.95, 2.50, totHot) * 0.68;
        float3 c3 = mix(inkVivid, jewelGlint, glintMix);

        // Exact premultiplied SrcOver accumulation over transparent background
        float3 P = inkVivid * a1;
        float A = a1;
        P = inkDeep * a2 + P * (1.0 - a2);
        A = a2 + A * (1.0 - a2);
        P = c3 * a3 + P * (1.0 - a3);
        A = a3 + A * (1.0 - a3);
        return half4(clamp(P, float3(0.0), float3(A)), clamp(A, 0.0, 1.0));
    }
}
"""
