package riffet.ui.settings

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import riffet.ui.theme.animatePremultipliedColorAsState
import riffet.ui.theme.LocalRiffetMotion
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.layout.layout
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.roundToInt
import kotlin.math.sin
import org.jetbrains.compose.resources.stringResource
import riffet.i18n.L10n
import riffet.shared.DisplaySettings
import riffet.shared.NewSessionStyle
import riffet.ui.app.LocalTabContentBottomPadding
import riffet.ui.app.LocalTabMenu
import riffet.ui.app.PageBarAction
import riffet.ui.app.RiffetPageScaffold
import riffet.ui.app.pageBackground
import riffet.ui.app.pageColor
import riffet.ui.design.GroupedSurfaces
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.OwnerAvatar
import riffet.ui.design.SettingsCoverAvatar
import riffet.ui.design.SettingsCoverAvatarCenter
import riffet.ui.design.SettingsCoverAvatarFolded
import riffet.ui.design.SettingsCoverBarIn
import riffet.ui.design.SettingsCoverCoverOut
import riffet.ui.design.SettingsCoverSkySquash
import riffet.ui.design.SettingsCoverCollapse
import riffet.ui.design.SettingsCoverFade
import riffet.ui.design.SettingsCoverFarRidgeAlpha
import riffet.ui.design.SettingsCoverHeight
import riffet.ui.design.SettingsCoverListTop
import riffet.ui.design.SettingsCoverNameOut
import riffet.ui.design.SettingsCoverNameShrink
import riffet.ui.design.SettingsCoverNameTop
import riffet.ui.design.SettingsCoverPaperDark
import riffet.ui.design.SettingsCoverPaperLight
import riffet.ui.design.SettingsCoverParallax
import riffet.ui.design.SettingsCoverRidgeBase
import riffet.ui.design.SettingsCoverRidgeFade
import riffet.ui.design.SettingsCoverRidgeLift
import riffet.ui.design.SettingsCoverRidgeShift
import riffet.ui.design.SettingsCoverRidgeSteps
import riffet.ui.design.SettingsCoverRidgeTilt
import riffet.ui.design.SettingsCoverRidgeWaves
import riffet.ui.design.SettingsCoverServerOut
import riffet.ui.design.SettingsCoverServerTop
import riffet.ui.design.SettingsCoverSolid
import riffet.ui.design.SettingsCoverTitleIn
import riffet.ui.design.SettingsCoverTitleRise
import riffet.ui.home.NewSessionTitle
import riffet.ui.home.rememberSkyNow
import riffet.contracts.OwnerInfo
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.Lab
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetDarkTheme
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.SkyFrame
import riffet.ui.theme.lab
import riffet.ui.theme.oklch
import riffet.ui.theme.placeHue
import riffet.ui.theme.toOklch
import riffet.ui.timeline.StatusDot
import riffet.ui.timeline.rememberReducedMotion
import riffet_mobile.shared.generated.resources.*
import riffet.ui.design.Oklch

/*
 * The settings home (docs/design/system/mobile.md §2.4「设置首页」): a cover of paper at the top, the avatar on it with
 * the name and 「● 服务器」 under it, then the groups. The cover is the way to the profile; the server line opens 服务器与设备.
 *
 * The paper takes its colour from the new-session page's 首页风格 (雾面: the theme's hue; 天空: the sky at this hour
 * with far ridges, no sun or moon; 画面: the current project's hue), never a glow. Light or
 * dark is the mode alone.
 *
 * Scrolling folds the cover into the top bar, driven by the scroll position alone and read only while placing and
 * drawing: the paper rides up at half the page's speed and its soft edge shortens, the avatar flies to the bar beside
 * the search key, the server line and then the name fade, and 设置 fades into the bar. With reduced motion the avatar
 * does not fly: it fades out with the cover and fades in at the bar.
 */

/** What the cover names: the server the settings are on, and the project whose colour 画面 uses. */
@Immutable
internal data class SettingsCoverInfo(val server: String, val online: Boolean, val project: String?) {
    companion object {
        val None = SettingsCoverInfo(server = "", online = false, project = null)
    }
}

@Composable
internal fun SettingsHomePage(
    owner: OwnerController,
    cover: SettingsCoverInfo,
    onBack: () -> Unit,
    onOwner: () -> Unit,
    onServer: () -> Unit,
    onSearch: () -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    val typography = LocalRiffetTypography.current
    CompositionLocalProvider(LocalRiffetTypography provides typography.copy(subhead = typography.bodySmall, caption = typography.bodySmall)) {
        GroupedSurfaces {
            val page = pageColor()
            val paper = rememberCoverPaper(cover.project)
            RiffetPageScaffold(
                modifier = Modifier.fillMaxSize().pageBackground(page),
                // The bar is drawn over the cover by the page itself: the scaffold's stays empty, without fill or material.
                solidTopBar = true,
                topBarTint = { Color.Transparent },
                topBar = {},
            ) { insets ->
                CoverBody(insets, paper, page, owner, cover, onBack, onOwner, onServer, onSearch, content)
            }
        }
    }
}

@Composable
private fun CoverBody(
    insets: PaddingValues,
    paper: CoverPaper,
    page: Color,
    owner: OwnerController,
    cover: SettingsCoverInfo,
    onBack: () -> Unit,
    onOwner: () -> Unit,
    onServer: () -> Unit,
    onSearch: () -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    val style = LocalInterfaceStyle.current
    val metrics = style.metrics
    val scroll = rememberScrollState()
    val fold = remember(scroll) { CoverFold(scroll) }
    val ownerState by owner.state.collectAsState()
    val name = ownerState.owner?.name?.takeIf { it.isNotBlank() } ?: L10n.uiText("owner.title")
    val profile = L10n.uiText("owner.title")
    Box(Modifier.fillMaxSize()) {
        Spacer(Modifier.fillMaxSize().coverBackdrop(paper, page, insets, style.barHeight, fold))
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
            Column(
                Modifier.widthIn(max = metrics.contentMaxWidth).fillMaxWidth().verticalScroll(scroll)
                    .padding(insets)
                    .padding(start = metrics.pageInset, end = metrics.pageInset, bottom = metrics.sectionGap + LocalTabContentBottomPadding.current),
            ) {
                CoverHead(name, profile, cover, style.barHeight, fold, onOwner, onServer)
                content()
            }
        }
        Spacer(Modifier.fillMaxSize().coverBar(page, insets, style.barHeight, fold))
        CoverTopBar(insets, fold, onBack, onSearch)
        CoverAvatar(owner, ownerState.owner, profile, insets, style.barHeight, fold, onOwner)
    }
}

/** How far the cover has folded, 0 at rest and 1 once the page has scrolled [SettingsCoverCollapse]. Read while placing or drawing. */
private class CoverFold(private val scroll: ScrollState) {
    val scrolled: Int get() = scroll.value
    fun value(density: Float): Float = (scroll.value / (SettingsCoverCollapse * density)).coerceIn(0f, 1f)
}

/** 0 → 1 between [from] and [to], eased at both ends. */
private fun ease(from: Float, to: Float, x: Float): Float {
    val u = ((x - from) / (to - from)).coerceIn(0f, 1f)
    return u * u * (3f - 2f * u)
}

private fun lerp(a: Float, b: Float, t: Float) = a + (b - a) * t

/**
 * The cover's text, in the page's flow so it scrolls with the list: the name and 「● 服务器」 under the place the
 * avatar flies from. The whole block opens the profile; the server line opens 服务器与设备.
 */
@Composable
private fun CoverHead(
    name: String,
    profile: String,
    cover: SettingsCoverInfo,
    barHeight: Dp,
    fold: CoverFold,
    onOwner: () -> Unit,
    onServer: () -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    Box(
        Modifier.fillMaxWidth().height(barHeight + SettingsCoverListTop.dp - metrics.sectionGap)
            .clickable(interactionSource = null, indication = null, onClickLabel = profile, role = Role.Button, onClick = onOwner),
    ) {
        NewSessionTitle(
            name, chevron = false, style = typography.largeTitle, chevronSize = metrics.smallIconSize,
            minFontSize = typography.pageTitle.fontSize,
            modifier = Modifier.align(Alignment.TopCenter).padding(top = barHeight + SettingsCoverNameTop.dp)
                .graphicsLayer {
                    val t = fold.value(density)
                    alpha = 1f - ease(0f, SettingsCoverNameOut, t)
                    scaleX = 1f - SettingsCoverNameShrink * t
                    scaleY = scaleX
                },
        )
        if (cover.server.isNotEmpty()) Row(
            Modifier.align(Alignment.TopCenter).padding(top = barHeight + SettingsCoverServerTop.dp)
                .graphicsLayer { alpha = 1f - ease(0f, SettingsCoverServerOut, fold.value(density)) }
                .clip(RoundedCornerShape(metrics.controlRadius))
                .clickable(onClick = onServer, role = Role.Button)
                .padding(horizontal = metrics.controlInset / 2),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
        ) {
            StatusDot(if (cover.online) colors.success else colors.fg4)
            // No `tnum`: ColorOS's system sans draws a tabular hyphen wide (see NewSessionServerLine).
            Text(cover.server, style = typography.bodySmall, color = colors.fg2, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

/** The bar over the cover: the drawer's menu, 设置 fading in as the cover folds, and the search key, which never moves. */
@Composable
private fun CoverTopBar(insets: PaddingValues, fold: CoverFold, onBack: () -> Unit, onSearch: () -> Unit) {
    val style = LocalInterfaceStyle.current
    val metrics = style.metrics
    val colors = LocalRiffetColors.current
    val menu = LocalTabMenu.current
    Row(
        Modifier.fillMaxWidth().padding(top = insets.calculateTopPadding()).height(style.barHeight).padding(horizontal = BarEdge),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (menu != null) PageBarAction(RiffetIcons.Menu, stringResource(Res.string.session_open_sidebar), menu, tint = colors.fg)
        else PageBarAction(RiffetIcons.ArrowLeft, stringResource(Res.string.app_back), onBack, tint = colors.fg)
        Text(
            stringResource(Res.string.settings_title), style = LocalRiffetTypography.current.pageTitle, color = colors.fg,
            maxLines = 1, overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f).graphicsLayer {
                val shown = ease(SettingsCoverTitleIn, 1f, fold.value(density))
                alpha = shown
                translationY = SettingsCoverTitleRise * density * (1f - shown)
            },
        )
        // The folded avatar's place, left of the search key.
        Spacer(Modifier.size(metrics.controlHeight))
        PageBarAction(RiffetIcons.Search, stringResource(Res.string.settings_search), onSearch, tint = colors.fg)
    }
}

/** Material's top bar keeps its icons this far from the screen's edges; the folded avatar lines up with them. */
private val BarEdge = 4.dp

/**
 * The avatar: one image, measured once at its full size and only moved, scaled and faded while the cover folds. It
 * flies on a curve (straight up first, then across) to the bar, left of the search key; with reduced motion it fades
 * out with the cover and fades in at the bar.
 */
@Composable
private fun CoverAvatar(
    owner: OwnerController,
    info: OwnerInfo?,
    profile: String,
    insets: PaddingValues,
    barHeight: Dp,
    fold: CoverFold,
    onOwner: () -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val reduced = rememberReducedMotion()
    val full = SettingsCoverAvatar.dp
    Box(
        Modifier.layout { measurable, constraints ->
            val size = full.roundToPx()
            val avatar = measurable.measure(Constraints.fixed(size, size))
            layout(constraints.maxWidth, constraints.maxHeight) {
                val t = fold.value(density)
                val top = insets.calculateTopPadding().toPx()
                val bar = barHeight.toPx()
                val width = constraints.maxWidth.toFloat()
                val fromX = width / 2f
                val fromY = top + bar + SettingsCoverAvatarCenter.dp.toPx()
                val toX = width - BarEdge.toPx() - metrics.controlHeight.toPx() * 1.5f
                val toY = top + bar / 2f
                val folded = SettingsCoverAvatarFolded / SettingsCoverAvatar
                val x: Float
                val y: Float
                val scale: Float
                val shown: Float
                if (!reduced) {
                    x = lerp(fromX, toX, t * t)
                    y = lerp(fromY, toY, 1f - (1f - t) * (1f - t))
                    scale = lerp(1f, folded, ease(0f, 1f, t))
                    shown = 1f
                } else if (t < 0.5f) {
                    x = fromX
                    y = fromY - fold.scrolled
                    scale = 1f
                    shown = 1f - ease(0f, SettingsCoverNameOut, t)
                } else {
                    x = toX
                    y = toY
                    scale = folded
                    shown = ease(SettingsCoverTitleIn, 1f, t)
                }
                avatar.placeWithLayer((x - size / 2f).roundToInt(), (y - size / 2f).roundToInt()) {
                    scaleX = scale
                    scaleY = scale
                    alpha = shown
                }
            }
        },
    ) {
        // Folded beside the search key, the avatar's light ground is the page's own colour and the small circle melts
        // into the bar. It takes the neutral step a selected row uses: as the fill behind a transparent picture or a
        // monogram, and, in light mode, multiplied into a picture's own light ground. The cover's large avatar keeps
        // its own ground. In dark mode a light picture already stands off the page.
        val muted = LocalRiffetColors.current.bgMuted
        val plate = LocalRiffetSurfaces.current.rowSelected
        val dark = LocalRiffetDarkTheme.current
        val screen = LocalDensity.current.density
        val folded by remember(fold, screen) { derivedStateOf { fold.value(screen) >= SettingsCoverBarIn } }
        val tone by animatePremultipliedColorAsState(if (folded && !dark) plate else Color.White, LocalRiffetMotion.current.effects(), label = "avatarTone")
        Box(
            Modifier.size(full).clip(CircleShape)
                .drawBehind { drawRect(lerp(muted, plate, ease(SettingsCoverBarIn, 1f, fold.value(density)))) }
                .clickable(onClickLabel = profile, role = Role.Button, onClick = onOwner),
        ) { OwnerAvatar(info, owner.avatarUrl(info), full, fill = Color.Transparent, imageTone = tone.takeIf { it != Color.White }) }
    }
}

/** How the cover is painted for the current 首页风格 and mode; resolved once per change, drawn from caches. */
@Immutable
private class CoverPaper(
    /** The paper's colour at its top (雾面, 画面), or null for 天空. */
    val paper: Color?,
    /** 天空 at this minute, brought down to the paper's chroma and lightness, or null. */
    val sky: SkyFrame?,
    val dark: Boolean,
)

@Composable
private fun rememberCoverPaper(project: String?): CoverPaper {
    val dark = LocalRiffetDarkTheme.current
    val accent = LocalRiffetColors.current.accent
    val style = DisplaySettings.shared.newSessionStyle
    val sky = if (style == NewSessionStyle.SKY) rememberSkyNow(dark) else null
    return remember(style, dark, accent, project, sky) {
        val (lightness, chroma) = (if (dark) SettingsCoverPaperDark else SettingsCoverPaperLight).let { it[0] to it[1] }
        when {
            sky != null -> CoverPaper(paper = null, sky = paperSky(sky, lightness, chroma), dark = dark)
            // 画面: the project's hue, at the same low chroma as any paper (not the new-session page's field).
            style == NewSessionStyle.SCENE && project != null -> CoverPaper(oklch(lightness, chroma, placeHue(project)), null, dark)
            else -> {
                // 雾面: the theme accent's hue; a near-grey accent gives a near-grey paper.
                val (_, accentChroma, hue) = accent.toOklch()
                CoverPaper(oklch(lightness, chroma * (accentChroma / ReferenceAccentChroma).coerceIn(0f, 1f), hue), null, dark)
            }
        }
    }
}

/**
 * The sky on paper: its hues kept, its most coloured stop brought down to the paper's [chroma] and every colour
 * scaled with it; lightness squeezed towards the paper's by [SettingsCoverSkySquash], so the sky reads as a tint of
 * the time of day rather than the new-session page's sky.
 */
private fun paperSky(sky: SkyFrame, lightness: Float, chroma: Float): SkyFrame {
    fun Lab.chroma() = kotlin.math.sqrt(a * a + b * b)
    val strongest = sky.sky.maxOf { it.chroma() }.coerceAtLeast(0.0001f)
    val scale = (chroma / strongest).coerceAtMost(1f)
    val top = sky.sky[0].l
    fun Lab.paper() = Lab(lightness + (l - top) * SettingsCoverSkySquash, a * scale, b * scale)
    return SkyFrame(
        sky = sky.sky.map { it.paper() },
        sunX = sky.sunX, sunY = sky.sunY, sunScale = sky.sunScale,
        halo = sky.halo, haloAlpha = sky.haloAlpha, core = sky.core.paper(), coreAlpha = sky.coreAlpha,
        horizon = sky.horizon.paper(), horizonAlpha = sky.horizonAlpha,
        stars = sky.stars, mist = sky.mist,
        mountains = sky.mountains.map { it.paper() }, haze = sky.haze.paper(),
        horse = sky.horse, dark = sky.dark, ink = sky.ink, ink3 = sky.ink3,
    )
}

/** The accent chroma the paper's chroma is written for (the default cobalt), as the 雾面 glow scales its own. */
private const val ReferenceAccentChroma = 0.12f

/**
 * The paper: its colour (or the sky and its far ridges) and the soft lower edge into the page.
 * Gradients and ridges are recorded once per paper and size; a scroll frame only moves the
 * paper and moves the edge.
 */
private fun Modifier.coverBackdrop(paper: CoverPaper, page: Color, insets: PaddingValues, barHeight: Dp, fold: CoverFold): Modifier =
    drawWithCache {
        val d = density
        val width = size.width
        val barBottom = insets.calculateTopPadding().toPx() + barHeight.toPx()
        val coverBottom = barBottom + SettingsCoverHeight * d
        val fill: Brush = paper.paper?.let { top ->
            Brush.verticalGradient(*paperStops(top, page), startY = barBottom + SettingsCoverSolid * d, endY = coverBottom)
        } ?: paper.sky!!.let { sky ->
            val horizon = barBottom + SettingsCoverListTop * d
            Brush.verticalGradient(0f to sky.sky[0].color(), 0.4f to sky.sky[1].color(), 0.72f to sky.sky[2].color(), 1f to sky.sky[3].color(),
                startY = 0f, endY = horizon)
        }
        val ridges = paper.sky?.let { coverRidges(it, width, barBottom, d) }.orEmpty()
        onDrawBehind {
            val t = fold.value(d)
            val shift = fold.scrolled * SettingsCoverParallax
            val visible = lerp(coverBottom, barBottom, t)
            val edge = SettingsCoverFade * d * (1f - t)
            translate(0f, -shift) {
                drawRect(fill, size = Size(width, coverBottom))
                for (ridge in ridges) drawPath(ridge.path, ridge.brush, alpha = ridge.alpha)
            }
            // The whole cover fades into the page as it folds; it leaves no colour on the bar.
            val gone = ease(SettingsCoverCoverOut, 1f, t)
            if (gone > 0f) drawRect(page, size = Size(width, coverBottom - shift), alpha = gone)
            // The paper ends at [visible]: a soft edge into the page over [edge], the page below it.
            if (edge > 0.5f) drawRect(
                Brush.verticalGradient(0f to page.copy(alpha = 0f), 1f to page, startY = visible - edge, endY = visible),
                topLeft = Offset(0f, visible - edge), size = Size(width, edge),
            )
            if (coverBottom > visible) drawRect(page, topLeft = Offset(0f, visible), size = Size(width, coverBottom - visible))
        }
    }

/** The paper's colour eased into the page in OKLab, so a hue fades out instead of passing through grey. */
private fun paperStops(top: Color, page: Color): Array<Pair<Float, Color>> {
    val from = top.labOf()
    val to = page.labOf()
    return Array(PaperSteps + 1) { step ->
        val t = step / PaperSteps.toFloat()
        val eased = t * t * (3f - 2f * t)
        t to from.mix(to, eased).color()
    }
}

private const val PaperSteps = 8

private fun Color.labOf(): Lab = toOklch().let { (l, c, h) -> Oklch(l, c, h).lab() }

/**
 * The folded bar over the list: the page's own colour, solid, taking over as the cover folds, as the other tab roots'
 * solid bars. Its lower edge is plain, so nothing half-read shows under it.
 */
private fun Modifier.coverBar(page: Color, insets: PaddingValues, barHeight: Dp, fold: CoverFold): Modifier =
    drawBehind {
        val shown = ease(SettingsCoverBarIn, 1f, fold.value(density))
        if (shown > 0f) drawRect(page, size = Size(size.width, insets.calculateTopPadding().toPx() + barHeight.toPx()), alpha = shown)
    }

private class CoverRidge(val path: Path, val brush: Brush, val alpha: Float)

/**
 * 天空's far ridges on the cover, far to near: a valley under the name that rises to both sides, two small waves on
 * each, every layer from its colour into the haze. Shapes are fixed (not the project's): the cover is about the person.
 */
private fun coverRidges(sky: SkyFrame, width: Float, barBottom: Float, d: Float): List<CoverRidge> {
    val mountains = sky.mountains
    val haze = sky.haze
    val fills = listOf(mountains[0].mix(haze, 0.55f), mountains[0], mountains[1], mountains[2])
    val center = width / 2f
    val step = 3f * d
    return List(4) { layer ->
        val base = barBottom + (SettingsCoverRidgeBase + SettingsCoverRidgeSteps[layer]) * d
        val waves = SettingsCoverRidgeWaves[layer]
        fun wave(x: Float, cycles: Float, phase: Float) = sin(x / width * PI.toFloat() * 2f * cycles + phase)
        fun ridge(x: Float): Float {
            val across = (x - center - SettingsCoverRidgeShift[layer] * d) / center
            val valley = across * across * (if (across > 0f) SettingsCoverRidgeTilt[layer] else 1f)
            return base + (-SettingsCoverRidgeLift[layer] * valley + waves[0] * wave(x, waves[1], waves[2]) + waves[3] * wave(x, waves[4], waves[5])) * d
        }
        val path = Path()
        var top = Float.MAX_VALUE
        var x = -step
        path.moveTo(x, ridge(x))
        while (x <= width + step) {
            val y = ridge(x)
            top = minOf(top, y)
            path.lineTo(x, y)
            x += step
        }
        // The nearest layer runs to the paper's lower edge, where the page's soft edge takes it.
        val bottom = barBottom + SettingsCoverHeight * d
        path.lineTo(x, bottom)
        path.lineTo(-step, bottom)
        path.close()
        val fill = fills[layer]
        val brush = Brush.verticalGradient(0f to fill.color(), 1f to fill.mix(haze, 0.5f).color(), startY = top, endY = top + SettingsCoverRidgeFade * d)
        CoverRidge(path, brush, if (layer == 0) SettingsCoverFarRidgeAlpha else 1f)
    }
}
