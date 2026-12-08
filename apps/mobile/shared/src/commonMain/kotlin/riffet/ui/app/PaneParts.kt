package riffet.ui.app

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import org.jetbrains.compose.resources.stringResource
import riffet.ui.design.Group
import riffet.ui.design.GroupInset
import riffet.ui.design.GroupRow
import riffet.ui.design.GroupShape
import riffet.ui.design.GroupSpacer
import riffet.ui.design.GroupTitle
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.cardEdge
import riffet.ui.design.materialContentBackground
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.*
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.remember
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.isSpecified
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.unit.Dp
import riffet.ui.design.SidePaneBarFade
import riffet.ui.design.SidePaneBarGap
import riffet.ui.design.SidePaneFootnoteTop
import riffet.ui.design.SidePaneHeadTop
import riffet.ui.design.SidePaneRoleInset
import riffet.ui.design.SidePaneSheetMark
import riffet.ui.design.SidePaneSheetTop
import riffet.ui.design.SidePaneSubtitleGap
import riffet.ui.design.SidePaneTileGap
import riffet.ui.design.SidePaneTileHeight
import riffet.ui.design.SidePaneTileLabelGap
import riffet.ui.design.SidePaneTintDark
import riffet.ui.design.SidePaneTintEnd
import riffet.ui.design.SidePaneTintLight
import riffet.ui.design.SidePaneTintSolid
import riffet.ui.design.SidePaneTitleInset
import riffet.ui.design.SidePaneTitleTop
import riffet.ui.design.agentMarkTint
import riffet.ui.icons.AgentMark
import riffet.ui.pickers.LocalPickerHost
import riffet.ui.pickers.PickerSheetFrame
import riffet.ui.pickers.SheetInset
import riffet.ui.theme.EmphasisWeight
import riffet.ui.theme.LocalRiffetDarkTheme
import riffet.ui.theme.oklch
import riffet.ui.theme.toOklch
import riffet.ui.timeline.Spinner

/*
 * The parts both side panels are built from (mobile.md §2.7). A panel is the same app as the page
 * beside it, so it uses the page's list: [Group] cards, [GroupTitle] labels and [GroupRow] rows, at
 * the page's type scale and row height, in whatever form the interface style gives them. Both panels
 * stand on the grouped page with the head printed on a soft paper ([rememberPaneTint]). What is the
 * right panel's own: the identity head that folds into a bar ([PaneIdentity]), its destination tiles
 * ([PaneTiles]), its status marks and its ⋯ sheet ([PaneMoreSheet]). Object rows (a project) are one
 * line and truncate; a subagent's or a member conversation's title takes two.
 * Where things sit comes from `MOBILE_SIDE_PANES` (mobile-styles.ts).
 */

/**
 * The panel's fixed header: [leading] (an avatar) or a back arrow, a one-line title and status, then
 * [actions]; no close (the panel closes by back, a tap outside or a drag). A [contentTitle] is text someone else wrote (a conversation's title): the
 * conversation bar beside the panel cuts it short, so here it is whole, wrapping at the bar title's
 * size; its first line keeps the bar's centre line, and the controls stay level with that line.
 */
@Composable
internal fun PaneHeader(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    subtitleColor: Color? = null,
    onBack: (() -> Unit)? = null,
    leading: (@Composable () -> Unit)? = null,
    onTitleClick: (() -> Unit)? = null,
    contentTitle: Boolean = false,
    actions: @Composable RowScope.() -> Unit = {},
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val titleStyle = type.barTitle
    // A wrapped title grows downward from the bar's row; a one-line one sits centred in it.
    val barInset = (metrics.barHeight - metrics.controlHeight).coerceAtLeast(0.dp) / 2
    val firstLineInset = with(LocalDensity.current) { (metrics.controlHeight - titleStyle.lineHeight.toDp()).coerceAtLeast(0.dp) / 2 }
    Row(
        modifier.fillMaxWidth().heightIn(min = metrics.barHeight)
            .padding(start = if (onBack != null) metrics.controlInset / 3 else metrics.pageInset, end = metrics.controlInset / 3)
            .padding(top = if (contentTitle) barInset else 0.dp),
        verticalAlignment = if (contentTitle) Alignment.Top else Alignment.CenterVertically,
    ) {
        if (onBack != null) PageBarAction(RiffetIcons.ArrowLeft, stringResource(Res.string.app_back), onBack)
        Row(
            Modifier.weight(1f)
                .then(if (onTitleClick != null) Modifier.clip(RoundedCornerShape(metrics.controlRadius)).clickable(role = Role.Button, onClick = onTitleClick) else Modifier)
                // A content title and its status line stand off the first card by half a section: flush against it they read as its caption.
                .padding(top = if (contentTitle) firstLineInset else metrics.controlInset / 3, bottom = if (contentTitle) metrics.sectionGap / 2 else metrics.controlInset / 3),
            verticalAlignment = if (contentTitle) Alignment.Top else Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
        ) {
            leading?.invoke()
            Column(Modifier.weight(1f)) {
                Text(title, style = titleStyle, color = colors.fg, maxLines = if (contentTitle) Int.MAX_VALUE else 1, overflow = TextOverflow.Ellipsis)
                if (!subtitle.isNullOrEmpty()) Text(subtitle, style = type.bodySmall, color = subtitleColor ?: colors.fg3,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        actions()
    }
}

/**
 * A block of the panel: an optional group label with an optional figure at its end (`26`, `2 个运行中`),
 * then its rows on one [Group] card.
 */
@Composable
internal fun PaneSection(title: String? = null, figure: String? = null, content: @Composable () -> Unit) {
    if (title != null) {
        val metrics = LocalInterfaceStyle.current.metrics
        GroupTitle(title, action = figure?.let { {
            Text(it, style = LocalRiffetTypography.current.footnote, color = LocalRiffetColors.current.fg3, maxLines = 1,
                modifier = Modifier.padding(end = metrics.rowPadding - metrics.controlInset / 4))
        } })
    }
    Group(content = content)
}

/**
 * The panel's one row, a [GroupRow] whose title stays on one line: a [leading] mark, a title with an
 * optional [subtitle], then at most one of [value], [trailing] or a chevron. [tone] colours the
 * title for an action (accent) or a removal (danger).
 */
@Composable
internal fun PaneRow(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    subtitleMono: Boolean = false,
    /** One line, as every list row (mobile.md §3); a subagent's or a member conversation's title takes two (§2.7). */
    titleLines: Int = 1,
    leading: (@Composable () -> Unit)? = null,
    value: String? = null,
    trailing: (@Composable () -> Unit)? = null,
    chevron: Boolean = false,
    tone: Color? = null,
    enabled: Boolean = true,
    onLongClick: (() -> Unit)? = null,
    onLongClickLabel: String? = null,
    onClick: (() -> Unit)? = null,
) = GroupRow(
    title = title, modifier = modifier, subtitle = subtitle, subtitleMono = subtitleMono, titleLines = titleLines, leading = leading, value = value,
    chevron = chevron, trailing = trailing, enabled = enabled, titleColor = tone,
    onLongClick = onLongClick, onLongClickLabel = onLongClickLabel, onClick = onClick,
)

/** A leading icon for [PaneRow], at the size a settings row draws a plain icon, in the secondary tone unless [tint] says otherwise. */
@Composable
internal fun PaneIcon(icon: ImageVector, tint: Color? = null) {
    Icon(icon, contentDescription = null, tint = tint ?: LocalRiffetColors.current.fg2,
        modifier = Modifier.size(LocalInterfaceStyle.current.metrics.iconSize))
}

/**
 * A fact in a panel, laid out as a [GroupRow] with a value: the label in the main tone, the value at
 * the end in the third. [mono] for what is code (a path, a branch); a long path keeps its end.
 */
@Composable
internal fun PaneValueRow(label: String, value: String, mono: Boolean = false, onClick: (() -> Unit)? = null) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    Row(
        Modifier.fillMaxWidth().then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .heightIn(min = maxOf(metrics.controlHeight, metrics.rowHeight))
            .padding(horizontal = metrics.rowPadding),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(metrics.rowPadding),
    ) {
        Text(label, style = type.row, color = colors.fg, maxLines = 1)
        // The value's step, as on a settings row: smaller than the label as well as lighter.
        Text(value, style = if (mono) type.monoSmall else type.bodySmall, color = colors.fg3, maxLines = 1,
            overflow = TextOverflow.StartEllipsis.takeIf { mono } ?: TextOverflow.Ellipsis,
            textAlign = TextAlign.End, modifier = Modifier.weight(1f))
    }
}

/** One cell of a [PaneActionBar]. */
internal class PaneAction(
    val icon: ImageVector,
    val label: String,
    val enabled: Boolean = true,
    val onClick: () -> Unit,
)

/**
 * A row of two to four equal cells on a group card, icon over a short label: the panel's
 * destinations (变更, 文件, 终端, 查找) and, in a second bar, its small actions (置顶, 重命名…).
 * One component for both, so the panel has one rhythm. Icons and labels at the page's sizes;
 * labels are one line, so keep them to a word.
 */
@Composable
internal fun PaneActionBar(actions: List<PaneAction>) {
    if (actions.isEmpty()) return
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val surfaces = LocalRiffetSurfaces.current
    val type = LocalRiffetTypography.current
    Row(
        Modifier.fillMaxWidth().padding(horizontal = GroupInset).cardEdge(GroupShape).clip(GroupShape)
            .background(materialContentBackground(surfaces.card)),
    ) {
        actions.take(4).forEach { action ->
            Column(
                Modifier.weight(1f).clickable(enabled = action.enabled, role = Role.Button, onClick = action.onClick)
                    .heightIn(min = metrics.rowHeight * 3 / 2).padding(horizontal = metrics.controlInset / 4, vertical = metrics.controlInset),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(metrics.controlInset / 2, Alignment.CenterVertically),
            ) {
                val tint = if (action.enabled) colors.fg else surfaces.disabledContent
                Icon(action.icon, contentDescription = null, tint = tint, modifier = Modifier.size(metrics.iconSize))
                Text(action.label, style = type.bodySmall, color = tint,
                    maxLines = 1, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center)
            }
        }
    }
}

/** Space between a panel's blocks: the page's gap between groups. */
@Composable
internal fun PaneGap() = GroupSpacer()

/** Room for the last block above the gesture bar. */
@Composable
internal fun PaneEnd() = Box(Modifier.width(LocalInterfaceStyle.current.metrics.pageInset).height(LocalInterfaceStyle.current.metrics.sectionGap))

/** The status bar's height over a side panel, which draws its own paper behind it and pads its content itself. */
internal val LocalPaneTopInset = compositionLocalOf { 0.dp }

/** A left-panel row's figure at its end: a count (12, `fg3`, figures in step), or a phrase ([phrase], 13) such as a quota. */
@Composable
internal fun DrawerValue(text: String, phrase: Boolean = false, color: Color? = null, strong: Boolean = false) {
    val type = LocalRiffetTypography.current
    Text(text, style = (if (phrase) type.bodySmall else type.caption).copy(fontFeatureSettings = "tnum"),
        color = color ?: LocalRiffetColors.current.fg3, fontWeight = if (strong) EmphasisWeight else null, maxLines = 1)
}

/**
 * An Agent's mark in its own colour, the way the session list draws it; a mark with no brand colour takes the
 * secondary ink.
 */
@Composable
internal fun PaneAgentMark(backendId: String, size: Dp) {
    val colors = LocalRiffetColors.current
    riffet.ui.agents.AgentGlyph(backendId, size = size, tint = colors.agentMarkTint(backendId)?.takeIf { it.isSpecified } ?: colors.fg2)
}

/** What a listed item is doing, in the row's leading slot: a turning accent arc, a quiet check, or a failure. */
internal enum class PaneStatus { RUNNING, DONE, FAILED }

@Composable
internal fun PaneStatusMark(status: PaneStatus) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    when (status) {
        PaneStatus.RUNNING -> Spinner(size = metrics.smallIconSize)
        PaneStatus.DONE -> Icon(RiffetIcons.Check, null, Modifier.size(metrics.smallIconSize), colors.fg3)
        PaneStatus.FAILED -> Icon(RiffetIcons.Error, null, Modifier.size(metrics.smallIconSize), colors.danger)
    }
}

/**
 * The right panel's destinations: up to four separate rounded tiles in one row of equal widths, icon over a word. The
 * only tiles in the panel; everything rarer is in the head's ⋯ sheet.
 */
@Composable
internal fun PaneTiles(actions: List<PaneAction>, modifier: Modifier = Modifier) {
    if (actions.isEmpty()) return
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val surfaces = LocalRiffetSurfaces.current
    val type = LocalRiffetTypography.current
    Row(
        modifier.fillMaxWidth().padding(horizontal = GroupInset),
        horizontalArrangement = Arrangement.spacedBy(SidePaneTileGap.dp),
    ) {
        actions.take(4).forEach { action ->
            Column(
                Modifier.weight(1f).height(SidePaneTileHeight.dp).clip(GroupShape)
                    .background(materialContentBackground(surfaces.card))
                    .clickable(enabled = action.enabled, role = Role.Button, onClick = action.onClick)
                    .padding(horizontal = metrics.controlInset / 4),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(SidePaneTileLabelGap.dp, Alignment.CenterVertically),
            ) {
                val tint = if (action.enabled) colors.fg else surfaces.disabledContent
                Icon(action.icon, contentDescription = null, tint = tint, modifier = Modifier.size(metrics.iconSize))
                Text(action.label, style = type.bodySmall, color = tint, maxLines = 1, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center)
            }
        }
    }
}

/** The line under the panel's last card: when the object was made and last moved (12, `fg3`). */
@Composable
internal fun PaneFootnote(text: String) {
    val metrics = LocalInterfaceStyle.current.metrics
    Text(text, style = LocalRiffetTypography.current.caption.copy(fontFeatureSettings = "tnum"), color = LocalRiffetColors.current.fg3,
        modifier = Modifier.fillMaxWidth().padding(start = GroupInset + metrics.rowPadding, end = GroupInset + metrics.rowPadding, top = SidePaneFootnoteTop.dp))
}

/** The paper behind a session's head: the theme accent's hue at the settings cover's low chroma, a step lighter. */
@Composable
internal fun rememberPaneTint(): Color {
    val dark = LocalRiffetDarkTheme.current
    val accent = LocalRiffetColors.current.accent
    return remember(dark, accent) {
        val (lightness, chroma) = (if (dark) SidePaneTintDark else SidePaneTintLight).let { it[0] to it[1] }
        val (_, accentChroma, hue) = accent.toOklch()
        oklch(lightness, chroma * (accentChroma / ReferencePaneAccentChroma).coerceIn(0f, 1f), hue)
    }
}

/** The default accent's OKLCH chroma: a theme this colourful gets the full paper chroma, a greyer one less (as the settings cover). */
private const val ReferencePaneAccentChroma = 0.12f

/** Where the head's first line of controls sits for a mark of [markSize]: level with the mark's centre. */
private fun paneControlsTop(markSize: Dp, controlHeight: Dp): Dp = (SidePaneHeadTop.dp + markSize / 2 - controlHeight / 2).coerceAtLeast(0.dp)

/**
 * The right panel's body under an identity head (mobile.md §2.7): [mark] centred, the whole [title] under it, and a
 * line of [subtitle] that wraps too; ⋯ ([onMore]) sits on the first line, level with the mark's centre. No close: the
 * panel closes by back, a tap outside or a drag, and TalkBack by the drawer's dismiss action. With [tint] the head is
 * printed on a soft paper that fades into the panel. Scrolled past the title, the head folds into one bar: [barMark],
 * the title on one line and ⋯, on the panel's own colour with a soft lower edge and no line. The paper does not follow
 * into the bar. [content] scrolls under the head.
 */
@Composable
internal fun PaneIdentity(
    title: String,
    subtitle: String?,
    markSize: Dp,
    mark: @Composable () -> Unit,
    barMark: @Composable () -> Unit,
    onMore: (() -> Unit)?,
    tint: Color?,
    modifier: Modifier = Modifier,
    onClose: (() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val page = LocalRiffetSurfaces.current.page
    val topInset = LocalPaneTopInset.current
    val scroll = rememberScrollState()
    val tablet = LocalTabletPanes.current != null
    val controlsTop = if (tablet) (metrics.barHeight - metrics.controlHeight) / 2 else paneControlsTop(markSize, metrics.controlHeight)
    val barBottom = topInset + controlsTop + metrics.controlHeight + (metrics.barHeight - metrics.controlHeight).coerceAtLeast(0.dp) / 2
    // The title's lower edge in the scrolled column, written at placement and read while drawing: no recomposition.
    val fold = remember { PaneFoldLine() }
    Box(modifier.fillMaxSize()) {
        Column(
            Modifier.fillMaxSize().verticalScroll(scroll)
                .drawBehind {
                    if (tint != null) {
                        val solid = (topInset + SidePaneTintSolid.dp).toPx()
                        val end = (topInset + SidePaneTintEnd.dp).toPx()
                        drawRect(Brush.verticalGradient(0f to tint, solid / end to tint, 1f to tint.copy(alpha = 0f), endY = end),
                            size = Size(size.width, end))
                    }
                },
        ) {
            Spacer(Modifier.height(topInset + if (tablet) metrics.barHeight + metrics.controlInset / 2 else SidePaneHeadTop.dp))
            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) { mark() }
            Text(title, style = type.barTitle, color = colors.fg, textAlign = TextAlign.Center,
                modifier = Modifier.fillMaxWidth().padding(start = SidePaneTitleInset.dp, end = SidePaneTitleInset.dp, top = SidePaneTitleTop.dp)
                    .onPlaced { fold.bottom = it.positionInParent().y + it.size.height })
            if (!subtitle.isNullOrBlank()) Text(subtitle, style = type.bodySmall, color = colors.fg2, textAlign = TextAlign.Center,
                modifier = Modifier.fillMaxWidth().padding(start = SidePaneRoleInset.dp, end = SidePaneRoleInset.dp, top = SidePaneSubtitleGap.dp))
            content()
        }
        // The folded bar: in once the title has gone under it.
        Box(Modifier.fillMaxWidth().height(barBottom + SidePaneBarFade.dp).graphicsLayer {
            val start = fold.bottom - barBottom.toPx()
            alpha = ((scroll.value - start) / SidePaneBarFade.dp.toPx()).coerceIn(0f, 1f)
        }) {
            Box(Modifier.fillMaxWidth().height(barBottom).background(page))
            Box(Modifier.fillMaxWidth().offset(y = barBottom).height(SidePaneBarFade.dp)
                .background(Brush.verticalGradient(listOf(page, page.copy(alpha = 0f)))))
            Row(
                Modifier.fillMaxWidth().padding(top = topInset + controlsTop, start = GroupInset, end = if (onMore != null) metrics.controlHeight + metrics.controlInset / 3 else GroupInset)
                    .height(metrics.controlHeight),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(SidePaneBarGap.dp),
            ) {
                barMark()
                Text(title, style = type.barTitle, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            }
        }
        if (onMore != null || onClose != null) Row(Modifier.align(Alignment.TopEnd).padding(top = topInset + controlsTop, end = metrics.controlInset / 3)) {
            if (onMore != null) PageBarAction(RiffetIcons.Ellipsis, stringResource(Res.string.app_more), onMore)
            if (onClose != null) PageBarAction(RiffetIcons.Close, stringResource(Res.string.details_dismiss), onClose)
        }
    }
}

/** Where the identity head's title ends, in the scrolled column's pixels. */
private class PaneFoldLine { var bottom = Float.MAX_VALUE }

/**
 * The right panel's ⋯: a bottom sheet headed by what it acts on ([mark], the whole [title], [meta]), then its actions.
 * [content] lays out [SheetActionRow]s; it gets `act`, which runs an action and then lets the sheet slide away. A
 * removal goes last, after [PaneSheetGap].
 */
@Composable
internal fun PaneMoreSheet(
    title: String,
    meta: String?,
    mark: @Composable () -> Unit,
    onDismiss: () -> Unit,
    content: @Composable ColumnScope.(act: (() -> Unit) -> Unit) -> Unit,
) {
    PickerSheetFrame(onDismiss = onDismiss) {
        val host = LocalPickerHost.current
        val metrics = LocalInterfaceStyle.current.metrics
        val colors = LocalRiffetColors.current
        val type = LocalRiffetTypography.current
        val act: (() -> Unit) -> Unit = { action -> action(); host?.dismiss?.invoke() }
        Row(
            Modifier.fillMaxWidth().padding(start = SheetInset, end = SheetInset, top = SidePaneSheetTop.dp, bottom = metrics.controlInset),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
        ) {
            Box(Modifier.size(SidePaneSheetMark.dp), contentAlignment = Alignment.Center) { mark() }
            Column(Modifier.weight(1f)) {
                Text(title, style = type.barTitle, color = colors.fg)
                if (!meta.isNullOrBlank()) Text(meta, style = type.bodySmall, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(top = metrics.hairlineWidth * 2))
            }
        }
        content(act)
        Spacer(Modifier.height(metrics.controlInset / 2))
    }
}

/** The space before a removal in a [PaneMoreSheet]. */
@Composable
internal fun PaneSheetGap() = Spacer(Modifier.height(LocalInterfaceStyle.current.metrics.menuGroupGap * 2))
