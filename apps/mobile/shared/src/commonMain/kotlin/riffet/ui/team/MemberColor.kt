package riffet.ui.team

import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Canvas
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.drawscope.CanvasDrawScope
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.painter.Painter
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import coil3.compose.LocalPlatformContext
import coil3.compose.asPainter
import coil3.request.ImageRequest
import coil3.request.SuccessResult
import kotlin.math.max
import kotlin.math.min
import riffet.contracts.AgentMember
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.materialBackdropEnabled
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.timeline.rememberRiffetImageLoader

/*
 * A member's colour (mobile.md §1.1「成员色」): the main hue of its avatar, laid thinly over the 团队 tab's top
 * bar. It is read once per avatar from a small render of it, and kept for the process: switching members reads
 * the cache and never waits on a render.
 */

/** How many pixels a side the avatar is rendered at to read its colour. */
private const val SampleSide = 32

/** Avatars already read: the hue, or [NoHue] for one that is too grey or failed. */
private val hues = HashMap<String, Color>()
private val NoHue = Color.Unspecified

/** What the avatar's colour is read from: its emoji or its image, else nothing. */
private fun avatarKey(member: AgentMember, imageUrl: String?): String? {
    val emoji = member.avatar?.takeIf { it.kind == "emoji" }?.value?.takeIf { it.isNotBlank() }
    return when {
        imageUrl != null -> "image:$imageUrl"
        emoji != null -> "emoji:$emoji"
        else -> null
    }
}

/** The main hue of [member]'s avatar, or null when it has none worth showing (no avatar, grey, not loaded yet). */
@Composable
internal fun rememberMemberHue(member: AgentMember): Color? {
    val imageUrl = LocalMemberAvatarUrl.current(member)
    val key = avatarKey(member, imageUrl) ?: return null
    var hue by remember(key) { mutableStateOf(hues[key]) }
    val measurer = rememberTextMeasurer(cacheSize = 0)
    val context = LocalPlatformContext.current
    val loader = rememberRiffetImageLoader()
    LaunchedEffect(key) {
        if (hue != null) return@LaunchedEffect
        val bitmap = ImageBitmap(SampleSide, SampleSide)
        val canvas = Canvas(bitmap)
        val size = Size(SampleSide.toFloat(), SampleSide.toFloat())
        val drawn = if (imageUrl != null) {
            val request = ImageRequest.Builder(context).data(imageUrl).size(SampleSide, SampleSide).readablePixels().build()
            val image = (loader.execute(request) as? SuccessResult)?.image
            image?.asPainter(context)?.let { painter -> drawPainter(canvas, size, painter); true } ?: false
        } else {
            val emoji = key.removePrefix("emoji:")
            val style = TextStyle(fontSize = with(Density(1f)) { (SampleSide * 0.75f).toSp() })
            val layout = measurer.measure(emoji, style, maxLines = 1, density = Density(1f))
            CanvasDrawScope().draw(Density(1f), LayoutDirection.Ltr, canvas, size) {
                drawText(layout, topLeft = Offset((SampleSide - layout.size.width) / 2f, (SampleSide - layout.size.height) / 2f))
            }
            true
        }
        val found = if (drawn) dominantHue(bitmap) ?: NoHue else NoHue
        hues[key] = found
        hue = found
    }
    return hue?.takeIf { it != NoHue }
}

private fun drawPainter(canvas: Canvas, size: Size, painter: Painter) {
    CanvasDrawScope().draw(Density(1f), LayoutDirection.Ltr, canvas, size) {
        with(painter) { draw(size) }
    }
}

/**
 * The hue most of the coloured pixels share, averaged within its twelfth of the wheel; null when fewer than one
 * opaque pixel in twelve has colour (a grey, white or black avatar).
 */
private fun dominantHue(bitmap: ImageBitmap): Color? {
    val pixels = IntArray(bitmap.width * bitmap.height)
    bitmap.readPixels(pixels)
    val bins = 12
    val weight = FloatArray(bins)
    val red = FloatArray(bins)
    val green = FloatArray(bins)
    val blue = FloatArray(bins)
    var opaque = 0
    var coloured = 0
    for (pixel in pixels) {
        val a = pixel ushr 24 and 0xff
        if (a < 128) continue
        opaque++
        val r = (pixel shr 16 and 0xff) / 255f
        val g = (pixel shr 8 and 0xff) / 255f
        val b = (pixel and 0xff) / 255f
        val high = max(r, max(g, b))
        val low = min(r, min(g, b))
        val chroma = high - low
        val saturation = if (high == 0f) 0f else chroma / high
        if (saturation < 0.3f || high < 0.25f) continue
        coloured++
        val hue = when (high) {
            r -> ((g - b) / chroma).mod(6f)
            g -> (b - r) / chroma + 2f
            else -> (r - g) / chroma + 4f
        } / 6f
        val bin = (hue * bins).toInt().coerceIn(0, bins - 1)
        val w = saturation * high
        weight[bin] += w
        red[bin] += r * w
        green[bin] += g * w
        blue[bin] += b * w
    }
    if (opaque == 0 || coloured * 12 < opaque) return null
    val top = weight.indices.maxBy { weight[it] }
    val w = weight[top]
    return Color(red[top] / w, green[top] / w, blue[top] / w)
}

/** The 团队 tab's top bar and the glow behind its page, in one member's colour. */
@Immutable
internal class TeamTint(
    /** The bar's fill: under the glass, or the bar itself without it. */
    val bar: Color,
    /** The page's top edge behind the glass, fading to the page colour; unspecified without glass. */
    val glow: Color,
)

/** [TeamTint] for [hue] on the current page: about 10 % of it under glass, 7 % as a solid bar; the theme's soft accent without a hue. */
@Composable
internal fun teamTint(hue: Color?): TeamTint {
    val page = LocalRiffetSurfaces.current.page
    val soft = LocalRiffetColors.current.accentSoft.compositeOver(page)
    val glass = materialBackdropEnabled
    return remember(hue, page, soft, glass) {
        if (glass) TeamTint(
            bar = hue?.let { lerp(page, it, 0.10f) } ?: soft,
            glow = hue?.let { lerp(page, it, 0.11f) } ?: soft,
        ) else TeamTint(bar = hue?.let { lerp(page, it, 0.07f) } ?: lerp(page, soft, 0.7f), glow = Color.Unspecified)
    }
}

/** A request whose decoded pixels can be read back (no hardware bitmap on Android). */
internal expect fun ImageRequest.Builder.readablePixels(): ImageRequest.Builder
