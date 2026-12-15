package riffet.ui.settings

import androidx.compose.foundation.background
import riffet.ui.page.LocalTabletSettingsDismiss

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import riffet.ui.theme.animatePremultipliedColorAsState
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.collectAsStateWhileShown
import riffet.ui.theme.warmTabViewport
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
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.layout.layout
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import org.jetbrains.compose.resources.stringResource
import riffet.i18n.L10n
import riffet.ui.page.LocalTabContentBottomPadding
import riffet.ui.page.LocalTabMenu
import riffet.ui.page.PageBarAction
import riffet.ui.page.RiffetPageScaffold
import riffet.ui.page.pageBackground
import riffet.ui.page.pageColor
import riffet.ui.page.plus
import riffet.ui.design.GroupedSurfaces
import riffet.ui.design.MaterialRole
import riffet.ui.design.riffetMaterial
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.OwnerAvatar
import riffet.ui.design.SettingsCoverAvatar
import riffet.ui.design.SettingsCoverAvatarCenter
import riffet.ui.design.SettingsCoverAvatarFolded
import riffet.ui.design.SettingsCoverBarIn
import riffet.ui.design.SettingsCoverCoverOut
import riffet.ui.design.SettingsCoverCollapse
import riffet.ui.design.SettingsCoverFade
import riffet.ui.design.SettingsCoverHeight
import riffet.ui.design.SettingsCoverListTop
import riffet.ui.design.SettingsCoverNameOut
import riffet.ui.design.SettingsCoverNameShrink
import riffet.ui.design.SettingsCoverNameTop
import riffet.ui.design.SettingsCoverParallax
import riffet.ui.design.SettingsCoverServerOut
import riffet.ui.design.SettingsCoverServerTop
import riffet.ui.design.SettingsCoverSolid
import riffet.ui.design.SettingsCoverTabletAvatar
import riffet.ui.design.SettingsCoverTitleIn
import riffet.ui.design.SettingsCoverTitleRise
import riffet.ui.home.NewSessionTitle
import riffet.contracts.OwnerInfo
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetDarkTheme
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.toOklab
import riffet.ui.theme.toOklch
import riffet.ui.timeline.StatusDot
import riffet.ui.theme.rememberReducedMotion
import riffet_mobile.shared.generated.resources.*

/*
 * The settings home (docs/design/system/mobile.md §2.4「设置首页」): a cover of paper at the top, the avatar on it with
 * the name and 「● 服务器」 under it, then the groups. The cover is the way to the profile; the server line opens 服务器与设备.
 *
 * The paper takes its hue from the theme and its lightness from the light or dark mode.
 *
 * Scrolling folds the cover into the top bar, driven by the scroll position alone and read only while placing and
 * drawing: the paper rides up at half the page's speed and its soft edge shortens, the avatar flies to the bar beside
 * the search key, the server line and then the name fade, and 设置 fades into the bar. With reduced motion the avatar
 * does not fly: it fades out with the cover and fades in at the bar.
 */

/** The settings server and whether it answers. */
@Immutable
internal data class SettingsCoverInfo(val server: String, val online: Boolean, val error: Boolean = false) {
    companion object {
        val None = SettingsCoverInfo(server = "", online = false, error = false)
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
    openChoice: SettingsSection? = null,
    content: LazyListScope.() -> Unit,
) {
    val typography = LocalRiffetTypography.current
    CompositionLocalProvider(LocalRiffetTypography provides typography.copy(subhead = typography.bodySmall)) {
        GroupedSurfaces {
            val categoryPane = LocalTabletSettingsDismiss.current != null
            val page = if (categoryPane) LocalRiffetSurfaces.current.groupedCard else pageColor()
            val paper = rememberCoverPaper()
            val listState = rememberLazyListState()
            LaunchedEffect(openChoice) {
                val choice = openChoice ?: return@LaunchedEffect
                val groupIndex = availableSectionGroups.indexOfFirst { (group, _) -> group == choice.group }
                if (groupIndex >= 0) listState.scrollToItem(1 + groupIndex)
            }
            val scale = (if (categoryPane) SettingsCoverTabletAvatar else SettingsCoverAvatar) / SettingsCoverAvatar
            val fold = remember(listState, scale) { CoverFold(listState, scale) }
            RiffetPageScaffold(
                modifier = Modifier.fillMaxSize().pageBackground(page),
                // The page draws its own bar, which folds in over the cover: the scaffold's stays empty, without fill or
                // material. It lies in the overlay, outside the recorded body, so its material samples the list as the
                // other roots' bars do.
                solidTopBar = true,
                topBarTint = { Color.Transparent },
                topBar = {},
                overlay = { insets -> CoverChrome(insets, page, owner, scale, fold, onBack, onOwner, onSearch) },
            ) { insets ->
                CoverBody(insets, paper, page, cover, categoryPane, listState, scale, fold, owner, onOwner, onServer, content)
            }
        }
    }
}

@Composable
private fun CoverBody(
    insets: PaddingValues,
    paper: Color,
    page: Color,
    cover: SettingsCoverInfo,
    categoryPane: Boolean,
    listState: LazyListState,
    scale: Float,
    fold: CoverFold,
    owner: OwnerController,
    onOwner: () -> Unit,
    onServer: () -> Unit,
    content: LazyListScope.() -> Unit,
) {
    val style = LocalInterfaceStyle.current
    val metrics = style.metrics
    val ownerState by owner.state.collectAsStateWhileShown()
    val name = ownerState.owner?.name?.takeIf { it.isNotBlank() } ?: L10n.uiText("owner.title")
    val profile = L10n.uiText("owner.title")
    val tabBottomPadding = LocalTabContentBottomPadding.current
    val listContentPadding = remember(insets, metrics.pageInset, metrics.sectionGap, tabBottomPadding) {
        insets.plus(
            start = metrics.pageInset,
            end = metrics.pageInset,
            bottom = metrics.sectionGap + tabBottomPadding,
        )
    }
    Box(Modifier.fillMaxSize().then(if (categoryPane) Modifier.background(page) else Modifier)) {
        Spacer(Modifier.fillMaxSize().coverBackdrop(paper, page, insets, style.barHeight, scale, fold))
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
            LazyColumn(
                state = listState,
                modifier = Modifier.widthIn(max = metrics.contentMaxWidth).fillMaxSize().warmTabViewport(immediate = categoryPane),
                contentPadding = listContentPadding,
            ) {
                item(key = "cover", contentType = "cover") {
                    CoverHead(name, profile, cover, style.barHeight, scale, categoryPane, fold, onOwner, onServer)
                }
                content()
            }
        }
    }
}

/** What stays put over the scrolling cover: the folded bar, its keys and the avatar that flies into it. */
@Composable
private fun BoxScope.CoverChrome(
    insets: PaddingValues,
    page: Color,
    owner: OwnerController,
    scale: Float,
    fold: CoverFold,
    onBack: () -> Unit,
    onOwner: () -> Unit,
    onSearch: () -> Unit,
) {
    val style = LocalInterfaceStyle.current
    val ownerState by owner.state.collectAsStateWhileShown()
    val profile = L10n.uiText("owner.title")
    CoverBar(page, insets, style.barHeight, fold)
    CoverTopBar(insets, fold, onBack, onSearch)
    CoverAvatar(owner, ownerState.owner, profile, insets, style.barHeight, SettingsCoverAvatar * scale, scale, fold, onOwner)
}

/** How far the cover has folded, 0 at rest and 1 once the page has scrolled [SettingsCoverCollapse]. Read while placing or drawing. */
private class CoverFold(private val listState: LazyListState, private val scale: Float) {
    // CoverHead height (barHeight + SettingsCoverListTop * scale - sectionGap) exceeds SettingsCoverCollapse * scale
    // across all styles and tablet scale, so value() reaches 1f before firstVisibleItemIndex can advance past 0.
    fun scrolled(density: Float): Float {
        val max = SettingsCoverCollapse * scale * density
        return if (listState.firstVisibleItemIndex == 0) listState.firstVisibleItemScrollOffset.toFloat().coerceAtMost(max) else max
    }

    fun value(density: Float): Float =
        if (listState.firstVisibleItemIndex > 0) 1f
        else (listState.firstVisibleItemScrollOffset / (SettingsCoverCollapse * scale * density)).coerceIn(0f, 1f)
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
    scale: Float,
    categoryPane: Boolean,
    fold: CoverFold,
    onOwner: () -> Unit,
    onServer: () -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    Box(
        Modifier.fillMaxWidth().height(barHeight + (SettingsCoverListTop * scale).dp - metrics.sectionGap)
            .clickable(interactionSource = null, indication = null, onClickLabel = profile, role = Role.Button, onClick = onOwner),
    ) {
        NewSessionTitle(
            name, chevron = false, style = if (categoryPane) typography.pageTitle else typography.largeTitle, chevronSize = metrics.smallIconSize,
            minFontSize = typography.pageTitle.fontSize,
            modifier = Modifier.align(Alignment.TopCenter).padding(top = barHeight + (SettingsCoverNameTop * scale).dp)
                .graphicsLayer {
                    val t = fold.value(density)
                    alpha = 1f - ease(0f, SettingsCoverNameOut, t)
                    scaleX = 1f - SettingsCoverNameShrink * t
                    scaleY = scaleX
                },
        )
        if (cover.server.isNotEmpty()) Row(
            Modifier.align(Alignment.TopCenter).padding(top = barHeight + (SettingsCoverServerTop * scale).dp)
                .graphicsLayer { alpha = 1f - ease(0f, SettingsCoverServerOut, fold.value(density)) }
                .clip(RoundedCornerShape(metrics.controlRadius))
                .clickable(onClick = onServer, role = Role.Button)
                .padding(horizontal = metrics.controlInset / 2),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
        ) {
            StatusDot(
                when {
                    cover.error -> colors.danger
                    cover.online -> colors.success
                    else -> colors.fg4
                },
            )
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
    val dismiss = LocalTabletSettingsDismiss.current
    Row(
        Modifier.fillMaxWidth().padding(top = insets.calculateTopPadding()).height(style.barHeight).padding(horizontal = BarEdge), // compose-pitfalls: allow overlay top bar reads status bar inset
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (dismiss != null) PageBarAction(RiffetIcons.Close, stringResource(Res.string.details_dismiss), dismiss, tint = colors.fg)
        else if (menu != null) PageBarAction(RiffetIcons.Menu, stringResource(Res.string.session_open_sidebar), menu, tint = colors.fg)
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
    avatarSize: Float,
    coverScale: Float,
    fold: CoverFold,
    onOwner: () -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val reduced = rememberReducedMotion()
    val full = avatarSize.dp
    Box(
        Modifier.layout { measurable, constraints ->
            val size = full.roundToPx()
            val avatar = measurable.measure(Constraints.fixed(size, size))
            layout(constraints.maxWidth, constraints.maxHeight) {
                val t = fold.value(density)
                val top = insets.calculateTopPadding().toPx() // compose-pitfalls: allow layout-phase placement
                val bar = barHeight.toPx()
                val width = constraints.maxWidth.toFloat()
                val fromX = width / 2f
                val fromY = top + bar + (SettingsCoverAvatarCenter * coverScale).dp.toPx()
                val toX = width - BarEdge.toPx() - metrics.controlHeight.toPx() * 1.5f
                val toY = top + bar / 2f
                val folded = SettingsCoverAvatarFolded / avatarSize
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
                    y = fromY - fold.scrolled(density)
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

@Composable
private fun rememberCoverPaper(): Color {
    val dark = LocalRiffetDarkTheme.current
    val accent = LocalRiffetColors.current.accent
    val page = LocalRiffetSurfaces.current.page
    return remember(dark, accent, page) {
        val (_, accentChroma, _) = accent.toOklch()
        val strength = (accentChroma / ReferenceAccentChroma).coerceIn(0f, 1f)
        // Blend into the actual page color so pure-black AMOLED never gets a grey wash.
        lerp(page, accent, (if (dark) 0.08f else 0.06f) * strength)
    }
}

/** The accent chroma the paper's chroma is written for (the default cobalt), as the 雾面 glow scales its own. */
private const val ReferenceAccentChroma = 0.12f

/**
 * The paper and its soft lower edge. The paper gradient is cached by size and colour; scrolling moves the paper
 * and its edge.
 */
private fun Modifier.coverBackdrop(paper: Color, page: Color, insets: PaddingValues, barHeight: Dp, scale: Float, fold: CoverFold): Modifier =
    drawWithCache {
        val d = density
        val width = size.width
        val barBottom = insets.calculateTopPadding().toPx() + barHeight.toPx() // compose-pitfalls: allow draw-phase cache
        val coverBottom = barBottom + SettingsCoverHeight * scale * d
        val fill = Brush.verticalGradient(
            *paperStops(paper, page),
            startY = barBottom + SettingsCoverSolid * scale * d,
            endY = coverBottom,
        )
        onDrawBehind {
            val t = fold.value(d)
            val shift = fold.scrolled(d) * SettingsCoverParallax
            val visible = lerp(coverBottom, barBottom, t)
            val edge = SettingsCoverFade * scale * d * (1f - t)
            translate(0f, -shift) { drawRect(fill, size = Size(width, coverBottom)) }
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
    val from = top.toOklab()
    val to = page.toOklab()
    return Array(PaperSteps + 1) { step ->
        val t = step / PaperSteps.toFloat()
        val eased = t * t * (3f - 2f * t)
        t to from.mix(to, eased).color()
    }
}

private const val PaperSteps = 8

/**
 * The folded bar over the list, taking over as the cover folds: the top bar's material in the page's colour, as on
 * the other tab roots, ending at its lower edge without a line.
 */
@Composable
private fun CoverBar(page: Color, insets: PaddingValues, barHeight: Dp, fold: CoverFold) {
    Spacer(Modifier.fillMaxWidth().height(insets.calculateTopPadding() + barHeight) // compose-pitfalls: allow overlay bar height
        .graphicsLayer { alpha = ease(SettingsCoverBarIn, 1f, fold.value(density)) }
        .riffetMaterial(MaterialRole.TOP_BAR, RectangleShape, page))
}
