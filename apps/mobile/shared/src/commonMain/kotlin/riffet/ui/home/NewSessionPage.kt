package riffet.ui.home

import androidx.compose.animation.AnimatedVisibility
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
import riffet.ui.page.LocalTabContentBottomPadding
import riffet.ui.page.LocalTabletPanes
import riffet.ui.pickers.PickerAnchor
import riffet.ui.pickers.pickerAnchor
import riffet.ui.page.PageBarAction
import riffet.ui.page.RiffetPageScaffold
import riffet.ui.page.blockTouchesWhen
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.NewSessionFoldDistance
import riffet.ui.design.NewSessionPlaceGap
import riffet.ui.design.StyleTopBar
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.timeline.FailureDisplay
import riffet.ui.timeline.FailureNotice
import riffet.ui.timeline.StatusDot
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.home_open_terminal
import riffet_mobile.shared.generated.resources.session_open_sidebar
import riffet_mobile.shared.generated.resources.session_projects_running
import riffet_mobile.shared.generated.resources.session_switch_project

@Composable
internal fun HomeCreationNotice(
    failure: FailureDisplay?,
    message: String?,
    color: Color,
    modifier: Modifier = Modifier,
    messageModifier: Modifier = Modifier,
) {
    if (failure != null) {
        FailureNotice(failure, modifier = modifier)
    } else {
        val motion = LocalRiffetMotion.current
        // Keep the last message during its exit animation.
        val shown = remember { arrayOfNulls<String>(1) }
        if (message != null) shown[0] = message
        AnimatedVisibility(visible = message != null, enter = motion.expandIn(), exit = motion.collapseOut()) {
            Text(shown[0].orEmpty(), style = LocalRiffetTypography.current.caption, color = color,
                modifier = modifier.then(messageModifier))
        }
    }
}

/*
 * The new-session page (docs/design/system/mobile.md §9.13) places the mist scene between the top bar and the
 * composer or first-run setup card. The project name and server line open their respective pickers.
 *
 * The keyboard drives the page's one fold ([NewSessionFold]): the scene shrinks its centre and moves it up, and the
 * top bar's two-line switcher takes over from the scene's project name. Nothing animates on its own: every part
 * reads the keyboard's inset while placing or drawing, so a keyboard frame re-places the page and measures none of
 * its text.
 */

/** Where the next session starts, as the scene and the folded top bar both show it. */
@Immutable
internal class NewSessionPlace(
    /** The project's name, or the brand while there is none; null shows the mark alone (still loading). */
    val title: String?,
    /** Opens the project sheet; null when there is nothing to switch to. */
    val onTitle: ((PickerAnchor?) -> Unit)?,
    /** The server's name, or that there is none. */
    val server: String?,
    val online: Boolean,
    /** Auth revoked or server error: takes precedence over [online] so the dot is never green. */
    val error: Boolean = false,
    /** Server unreachable / offline (amber dot), distinct from unconnected (neutral grey dot). */
    val offline: Boolean = false,
    /** Sessions running in the project now. */
    val running: Int = 0,
    /** Opens the server sheet; null with a single server. */
    val onServer: (() -> Unit)? = null,
)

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
 * The page: a transparent top bar, the mist scene, and [bottom] (the
 * composer, or the setup card in its place) docked above the tab bar.
 */
@Composable
internal fun NewSessionPage(
    place: NewSessionPlace,
    onOpenMenu: () -> Unit,
    onOpenTerminal: (() -> Unit)? = null,
    terminalEnabled: Boolean = true,
    modifier: Modifier = Modifier,
    bottom: @Composable () -> Unit,
) {
    val fold = rememberNewSessionFold()
    val tablet = LocalTabletPanes.current != null
    RiffetPageScaffold(
        modifier = modifier.fillMaxSize(),
        // The scene runs on under the bar: no fill and no material, so the backdrop is not cut at the bar's edge and
        // nothing blurs it again on every frame it moves.
        solidTopBar = true,
        topBarTint = { Color.Transparent },
        topBar = { NewSessionTopBar(place, fold, onOpenMenu, onOpenTerminal, terminalEnabled) },
    ) { insets ->
        if (tablet) MistScenery(place, fold, insets, centeredDock = bottom)
        else NewSessionStage(insets = insets, scene = { below -> MistScenery(place, fold, insets, below = below) }, bottom = bottom)
    }
}

@Composable
private fun NewSessionTopBar(
    place: NewSessionPlace,
    fold: NewSessionFold,
    onOpenMenu: () -> Unit,
    onOpenTerminal: (() -> Unit)?,
    terminalEnabled: Boolean,
) {
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    val typography = LocalRiffetTypography.current
    val tabletPanes = LocalTabletPanes.current
    val showMenu = tabletPanes?.sidebarDocked != true
    val anchor = if (tabletPanes != null) remember { PickerAnchor() } else null
    StyleTopBar(
        background = Color.Transparent,
        navigation = {
            if (showMenu) {
                PageBarAction(RiffetIcons.Menu, stringResource(Res.string.session_open_sidebar), onOpenMenu, tint = colors.fg)
            } else if (onOpenTerminal != null) {
                Spacer(Modifier.width(metrics.controlHeight))
            }
        },
        actions = {
            if (onOpenTerminal != null) {
                PageBarAction(
                    icon = RiffetIcons.Terminal,
                    description = stringResource(Res.string.home_open_terminal),
                    onClick = onOpenTerminal,
                    enabled = terminalEnabled,
                    tint = colors.fg,
                )
            } else if (showMenu) {
                Spacer(Modifier.width(metrics.controlHeight))
            }
        },
        title = {
            Box(
                Modifier.fillMaxWidth()
                    .graphicsLayer { alpha = ((fold.value() - FoldHandover) / (1f - FoldHandover)).coerceIn(0f, 1f) }
                    .blockTouchesWhen { fold.value() < 0.5f },
                contentAlignment = Alignment.Center,
            ) {
                val title = place.title
                if (title != null) androidx.compose.foundation.layout.Column(
                    Modifier.pickerAnchor(anchor).clip(RoundedCornerShape(metrics.controlRadius))
                        .clickable(enabled = place.onTitle != null, onClickLabel = stringResource(Res.string.session_switch_project),
                            role = Role.Button) { place.onTitle?.invoke(anchor) }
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
 * The scene learns how far the page runs on below it (its lights spread over the whole page) while placing.
 */
@Composable
internal fun NewSessionStage(insets: PaddingValues, scene: @Composable (below: () -> Int) -> Unit, bottom: @Composable () -> Unit) {
    val metrics = LocalInterfaceStyle.current.metrics
    val tabBar = LocalTabContentBottomPadding.current
    val windowHeight = LocalWindowInfo.current.containerSize.height
    val merged = riffet.ui.page.LocalTabDockMerge.current != null
    // Written while measuring, read by the scene while placing: never state, so it invalidates nothing.
    val below = remember { IntArray(1) }
    val sceneContent = remember(scene) { @Composable { scene { below[0] } } }
    Layout(contents = listOf(sceneContent, bottom), modifier = Modifier.fillMaxSize()) { (sceneParts, bottomParts), constraints ->
        val width = constraints.maxWidth
        val height = constraints.maxHeight
        val inset = metrics.pageInset.roundToPx()
        val inner = (width - 2 * inset).coerceAtLeast(0)
        val docked = bottomParts.map { it.measure(Constraints(minWidth = inner, maxWidth = inner, maxHeight = maxOf(windowHeight, height))) }
        val dockHeight = docked.maxOfOrNull { it.height } ?: 0
        // Merged with the tab bar (mobile.md §1.1) the dock stands right on it; otherwise a small gap above it.
        val gap = (insets.calculateBottomPadding() + tabBar + if (merged) 0.dp else metrics.controlInset / 2).roundToPx() // compose-pitfalls: allow layout-phase measurement
        val dockTop = (height - gap - dockHeight).coerceAtLeast(0)
        below[0] = height - dockTop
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
) {
    val colors = LocalRiffetColors.current
    val autoSize = remember(minFontSize, style.fontSize) {
        minFontSize?.takeIf { it < style.fontSize }?.let { TextAutoSize.StepBased(minFontSize = it, maxFontSize = style.fontSize) }
    }
    Layout(
        content = {
            BasicText(title, style = style.copy(color = colors.fg), maxLines = 1, overflow = TextOverflow.Ellipsis, autoSize = autoSize)
            if (chevron) Icon(RiffetIcons.ChevronDown, contentDescription = null, tint = colors.fg3, modifier = Modifier.size(chevronSize))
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
private fun NewSessionServerLine(
    place: NewSessionPlace,
    style: TextStyle,
    running: Boolean,
    modifier: Modifier = Modifier,
) {
    val server = place.server ?: return
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2)) {
        val dotColor = when {
            place.error -> colors.danger
            place.online -> colors.success
            place.offline -> colors.warning
            else -> colors.fg4
        }
        StatusDot(dotColor)
        val text = if (running && place.running > 0) "$server · ${stringResource(Res.string.session_projects_running, place.running)}" else server
        // No `tnum`: ColorOS's system sans draws a tabular hyphen, so 「Macbook-Pro-16」 came out spaced apart.
        Text(text, style = style, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** The scene's line under the title: it opens the server sheet when there is more than one server. */
@Composable
internal fun NewSessionServerSwitch(
    place: NewSessionPlace,
    style: TextStyle,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val onServer = place.onServer
    NewSessionServerLine(
        place, style, running = true,
        modifier = Modifier.clip(RoundedCornerShape(metrics.controlRadius))
            .clickable(enabled = onServer != null, onClickLabel = L10n.uiText("servers.pickerTitle"), role = Role.Button) { onServer?.invoke() }
            .padding(horizontal = metrics.controlInset / 2, vertical = NewSessionPlaceGap / 2),
    )
}
