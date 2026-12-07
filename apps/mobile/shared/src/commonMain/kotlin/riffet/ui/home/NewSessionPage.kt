package riffet.ui.home

import androidx.compose.foundation.clickable
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.TextAutoSize
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.takeOrElse
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.i18n.L10n
import riffet.shared.NewSessionStyle
import riffet.ui.app.ClaimScenicPage
import riffet.ui.app.LocalTabContentBottomPadding
import riffet.ui.app.PageBarAction
import riffet.ui.app.RiffetPageScaffold
import riffet.ui.app.blockTouchesWhen
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.NewSessionFoldDistance
import riffet.ui.design.NewSessionPlaceGap
import riffet.ui.design.StyleTopBar
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.timeline.StatusDot
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_open_sidebar
import riffet_mobile.shared.generated.resources.session_projects_running
import riffet_mobile.shared.generated.resources.session_switch_project

/*
 * The new-session page's skeleton (docs/design/system/mobile.md §9.13). Every 首页风格 shares the controls: the
 * composer docked at the bottom where the session page has it, the project and server switchers, the `+` panel,
 * the project sheet and the first-run setup card. A style only draws the scene between the top bar and the
 * composer ([NewSessionScenery.Scene]), its backdrop included.
 *
 * The keyboard drives the page's one fold ([NewSessionFold]): the scene shrinks its centre and moves it up, and the
 * top bar's two-line switcher takes over from the scene's project name. Nothing animates on its own: every part
 * reads the keyboard's inset while placing or drawing, so a keyboard frame re-places the page and measures none of
 * its text.
 */

/** What a 首页风格 draws. */
internal interface NewSessionScenery {
    /**
     * Whether the keyboard folds the scene's project name into the top bar's switcher. A scene that keeps its own,
     * smaller, in place says no and the bar shows the menu alone.
     */
    val foldsIntoBar: Boolean get() = true

    /** Whether the scene runs on to the bottom edge, under the composer and the tab bar, so the bar does not fade the page in. */
    val scenic: Boolean get() = false

    /** The top bar's trailing slot; empty by default, as wide as the menu so a centred switcher stays centred. */
    @Composable
    fun BarAction(place: NewSessionPlace) {
        Spacer(Modifier.width(LocalInterfaceStyle.current.metrics.controlHeight))
    }

    /**
     * Everything between the top bar and the composer, the backdrop included. The scene is laid out from the page's
     * top edge (behind the top bar, whose height is [insets]' top) to the composer's top edge and may draw beyond
     * both. [fold] is read only while placing or drawing.
     */
    @Composable
    fun Scene(place: NewSessionPlace, fold: NewSessionFold, insets: PaddingValues)
}

/** The scenery for [this] (mobile.md §9.13). */
internal fun NewSessionStyle.scenery(): NewSessionScenery = when (this) {
    NewSessionStyle.MIST -> MistScenery
    NewSessionStyle.SKY -> SkyScenery()
    NewSessionStyle.SCENE -> PlaceScenery()
}

/** Where the next session starts, as the scene and the folded top bar both show it. */
@Immutable
internal class NewSessionPlace(
    /** The project's name, or the brand while there is none; null shows the mark alone (still loading). */
    val title: String?,
    /** Opens the project sheet; null when there is nothing to switch to. */
    val onTitle: (() -> Unit)?,
    /** The server's name, or that there is none. */
    val server: String?,
    val online: Boolean,
    /** The project's sessions, as far as the session list has them. */
    val history: NewSessionHistory = NewSessionHistory.None,
    /** Opens the server sheet; null with a single server. */
    val onServer: (() -> Unit)? = null,
    /** 画面's projects; null where there are none to show yet. */
    val deck: PlaceDeck? = null,
) {
    /** Sessions running in the project now. */
    val running: Int get() = history.running
}

/** A project's sessions: how many run now, how many there are in all, and when the latest one was last active. */
@Immutable
internal class NewSessionHistory(val running: Int, val total: Int, val latestAt: Long?) {
    companion object {
        val None = NewSessionHistory(running = 0, total = 0, latestAt = null)
    }
}

/** How far the keyboard has folded the page: 0 at rest, 1 once it has risen [NewSessionFoldDistance]. */
@Stable
internal class NewSessionFold(private val ime: WindowInsets, private val density: Density, private val distance: Float) {
    /** Read while placing or drawing only: it changes on every keyboard frame. */
    fun value(): Float = (ime.getBottom(density) / distance).coerceIn(0f, 1f)
}

@Composable
internal fun rememberNewSessionFold(): NewSessionFold {
    val ime = WindowInsets.ime
    val density = LocalDensity.current
    return remember(ime, density) { NewSessionFold(ime, density, with(density) { NewSessionFoldDistance.toPx() }) }
}

/**
 * The page: a transparent top bar (the menu, and the switcher once folded), the style's scene, and [bottom] (the
 * composer, or the setup card in its place) docked above the tab bar.
 */
@Composable
internal fun NewSessionPage(
    style: NewSessionStyle,
    place: NewSessionPlace,
    onOpenMenu: () -> Unit,
    modifier: Modifier = Modifier,
    bottom: @Composable () -> Unit,
) {
    val fold = rememberNewSessionFold()
    val scenery = remember(style) { style.scenery() }
    if (scenery.scenic) ClaimScenicPage()
    RiffetPageScaffold(
        modifier = modifier.fillMaxSize(),
        // The scene runs on under the bar: no fill and no material, so the backdrop is not cut at the bar's edge and
        // nothing blurs it again on every frame it moves.
        solidTopBar = true,
        topBarTint = { Color.Transparent },
        topBar = { NewSessionTopBar(place, scenery, fold, onOpenMenu) },
    ) { insets ->
        NewSessionStage(insets = insets, scene = { scenery.Scene(place, fold, insets) }, bottom = bottom)
    }
}

/** The menu, and centred over the page the two-line switcher the scene's project name folds into (none without [place]). */
@Composable
private fun NewSessionTopBar(shown: NewSessionPlace, scenery: NewSessionScenery, fold: NewSessionFold, onOpenMenu: () -> Unit) {
    val place = shown.takeIf { scenery.foldsIntoBar }
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    val typography = LocalRiffetTypography.current
    StyleTopBar(
        background = Color.Transparent,
        navigation = { PageBarAction(RiffetIcons.Menu, stringResource(Res.string.session_open_sidebar), onOpenMenu, tint = colors.fg) },
        actions = { scenery.BarAction(shown) },
        title = title@{
            if (place == null) return@title
            Box(
                Modifier.fillMaxWidth()
                    .graphicsLayer { alpha = ((fold.value() - FoldHandover) / (1f - FoldHandover)).coerceIn(0f, 1f) }
                    .blockTouchesWhen { fold.value() < 0.5f },
                contentAlignment = Alignment.Center,
            ) {
                val title = place.title
                if (title != null) androidx.compose.foundation.layout.Column(
                    Modifier.clip(RoundedCornerShape(metrics.controlRadius))
                        .clickable(enabled = place.onTitle != null, onClickLabel = stringResource(Res.string.session_switch_project),
                            role = Role.Button) { place.onTitle?.invoke() }
                        .padding(horizontal = metrics.controlInset / 2),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    NewSessionTitle(title, chevron = place.onTitle != null, style = typography.barTitle, chevronSize = metrics.smallIconSize)
                    NewSessionServerLine(place, typography.caption, running = false)
                }
            }
        },
    )
}

/** Where the top bar's switcher starts to come in, as the scene's name goes out: they never show at once. */
internal const val FoldHandover = 0.4f

/**
 * The scene and, docked under it, the composer. The composer is measured at the width alone and the scene at the
 * room the composer leaves, so a keyboard frame (the page's height) re-places them without measuring their text.
 */
@Composable
private fun NewSessionStage(insets: PaddingValues, scene: @Composable () -> Unit, bottom: @Composable () -> Unit) {
    val metrics = LocalInterfaceStyle.current.metrics
    val tabBar = LocalTabContentBottomPadding.current
    val windowHeight = LocalWindowInfo.current.containerSize.height
    val merged = riffet.ui.app.LocalTabDockMerge.current != null
    Layout(contents = listOf(scene, bottom), modifier = Modifier.fillMaxSize()) { (sceneParts, bottomParts), constraints ->
        val width = constraints.maxWidth
        val height = constraints.maxHeight
        val inset = metrics.pageInset.roundToPx()
        val inner = (width - 2 * inset).coerceAtLeast(0)
        val docked = bottomParts.map { it.measure(Constraints(minWidth = inner, maxWidth = inner, maxHeight = maxOf(windowHeight, height))) }
        val dockHeight = docked.maxOfOrNull { it.height } ?: 0
        // Merged with the tab bar (mobile.md §1.1) the dock stands right on it; otherwise a small gap above it.
        val below = (insets.calculateBottomPadding() + tabBar + if (merged) 0.dp else metrics.controlInset / 2).roundToPx()
        val dockTop = (height - below - dockHeight).coerceAtLeast(0)
        val scenes = sceneParts.map { it.measure(Constraints.fixed(width, dockTop)) }
        layout(width, height) {
            scenes.forEach { it.place(0, 0) }
            docked.forEach { it.place(inset, dockTop) }
        }
    }
}

/**
 * The project's name with the way to switch it: the ⌄ follows the last letter and the two are centred as one. With
 * [minFontSize] a name too long for the width steps down from the style's size to that one before it is cut short;
 * the text measures that once per name and width, and keeps the style's line height so the line never changes height.
 */
@Composable
internal fun NewSessionTitle(
    title: String,
    chevron: Boolean,
    style: TextStyle,
    chevronSize: Dp,
    modifier: Modifier = Modifier,
    minFontSize: TextUnit? = null,
    color: Color = Color.Unspecified,
    chevronColor: Color = Color.Unspecified,
) {
    val colors = LocalRiffetColors.current
    val autoSize = remember(minFontSize, style.fontSize) {
        minFontSize?.takeIf { it < style.fontSize }?.let { TextAutoSize.StepBased(minFontSize = it, maxFontSize = style.fontSize) }
    }
    Layout(
        content = {
            BasicText(title, style = style.copy(color = color.takeOrElse { colors.fg }), maxLines = 1, overflow = TextOverflow.Ellipsis, autoSize = autoSize)
            if (chevron) Icon(RiffetIcons.ChevronDown, contentDescription = null, tint = chevronColor.takeOrElse { colors.fg3 }, modifier = Modifier.size(chevronSize))
        },
        modifier = modifier,
    ) { parts, constraints ->
        val mark = parts.getOrNull(1)?.measure(Constraints())
        val gap = if (mark != null) (chevronSize / 4).roundToPx() else 0
        val markWidth = (mark?.width ?: 0) + gap
        val text = parts[0].measure(Constraints(maxWidth = (constraints.maxWidth - markWidth).coerceAtLeast(0)))
        val width = text.width + markWidth
        val height = maxOf(text.height, mark?.height ?: 0)
        layout(width, height) {
            text.place(0, (height - text.height) / 2)
            mark?.place(text.width + gap, (height - mark.height) / 2)
        }
    }
}

/** 「● 服务器 · N 个运行中」: whether the server answers, its name, and what is running in the project. */
@Composable
internal fun NewSessionServerLine(
    place: NewSessionPlace,
    style: TextStyle,
    running: Boolean = true,
    color: Color = Color.Unspecified,
    modifier: Modifier = Modifier,
) {
    val server = place.server ?: return
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2)) {
        StatusDot(if (place.online) colors.success else colors.fg4)
        val text = if (running && place.running > 0) "$server · ${stringResource(Res.string.session_projects_running, place.running)}" else server
        // No `tnum`: ColorOS's system sans draws a tabular hyphen, so 「Macbook-Pro-16」 came out spaced apart.
        Text(text, style = style, color = color.takeOrElse { colors.fg3 }, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** The scene's line under the title: it opens the server sheet when there is more than one server. */
@Composable
internal fun NewSessionServerSwitch(
    place: NewSessionPlace,
    style: TextStyle,
    modifier: Modifier = Modifier,
    running: Boolean = true,
    color: Color = Color.Unspecified,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val onServer = place.onServer
    NewSessionServerLine(
        place, style, running = running, color = color,
        modifier = modifier.clip(RoundedCornerShape(metrics.controlRadius))
            .clickable(enabled = onServer != null, onClickLabel = L10n.uiText("servers.pickerTitle"), role = Role.Button) { onServer?.invoke() }
            .padding(horizontal = metrics.controlInset / 2, vertical = NewSessionPlaceGap / 2),
    )
}
