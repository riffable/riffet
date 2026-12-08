package riffet.ui.team

import androidx.compose.animation.Crossfade
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.runtime.Immutable
import riffet.ui.icons.Icon
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentMember
import riffet.shared.MemberRowMark
import riffet.shared.MemberRowState
import riffet.ui.app.PageBarAction
import riffet.ui.design.ChromeEdgeFade
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.app.LocalTabletPanes
import riffet.ui.pickers.PickerAnchor
import riffet.ui.pickers.pickerAnchor
import riffet.ui.design.materialBackdropEnabled
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_info_actions
import riffet_mobile.shared.generated.resources.session_open_sidebar
import riffet_mobile.shared.generated.resources.team_switch_member
import riffet_mobile.shared.generated.resources.team_topics

/** Between the stack and the name. */
private val NameGap = 10.dp
/** The press highlight's room around the stack and the title, taken out of the gaps so nothing moves. */
private val StackPress = 4.dp
/** The gap cut around each avatar where it lies over another: the bar shows through, no outline is drawn. */
private val StackCut = 1.5.dp
/** The dot on the stack when another member is waiting on you. */
private val MarkSize = 7.dp

/** Where an avatar sits in the stack's box, and how far its face moves off centre to sit in the part that shows. */
private class Spot(val x: Dp, val y: Dp, val size: Dp, val face: Dp = 0.dp)

/**
 * The front avatar and, nearest first, the two behind it, a tight pile to its left: each one behind is two thirds the
 * front's size and shows only its left edge, a crescent about half its width, with its emoji moved into that crescent,
 * so the pile stays narrow and every face in it is whole. About 64dp wide.
 */
private object StackGeometry {
    private val frontSize = 36.dp
    private val backSize = frontSize * 2 / 3
    /** How much of each avatar behind shows: its left edge up to the next one's cut. */
    private val shown = backSize / 2
    private val step = shown + StackCut
    private val backTop = (frontSize - backSize) / 2
    /** The face's centre moves to the middle of the crescent. */
    private val face = shown / 2 - backSize / 2
    private val back = listOf(Spot(step, backTop, backSize, face), Spot(0.dp, backTop, backSize, face))

    fun spots(behind: Int): List<Spot> = listOf(Spot(step * behind, 0.dp, frontSize)) + back.drop(2 - behind)
    fun width(behind: Int): Dp = spots(behind).let { spots -> spots.maxOf { it.x + it.size } - spots.minOf { it.x } } + StackCut * 2
}

/** Whether a member other than the current one is waiting on you (mobile.md §9.12): the stack's one mark. */
internal fun othersWaiting(states: Map<String, MemberRowState>, currentId: String): Boolean =
    states.any { (id, state) -> id != currentId && state.mark == MemberRowMark.WAITING }

/** Where the bar ends, for the members panel that drops from it. Not state: read when the panel opens. */
internal class TeamHeaderAnchor {
    var coordinates: LayoutCoordinates? = null
    val member = PickerAnchor()
}

/**
 * The bar's second line for a fresh member (mobile.md §9.12): the shown topic, or 新话题 before its first message.
 * [sheet]: the title opens the topic sheet (the line ends in ⌄); off while there is nothing to pick.
 */
@Immutable
internal class TopicLine(val label: String, val sheet: Boolean)

/**
 * The 团队 tab's bar (mobile.md §9.12): one 56 row with the stacked avatars, a two-line title (the current member's
 * name at the title size; a fresh member's topic under it in the secondary size, with ⌄), then [status] (the
 * conversation's catching up, offline mark or 恢复, all ⓘ's size) and ⓘ. The stack, or a pull down on the bar, opens
 * the members panel ([onToggle]); the title opens the topic sheet ([onTopics]) where there is one, else the panel.
 * The keyboard leaves the bar alone.
 */
@Composable
internal fun TeamHeader(
    current: AgentMember,
    members: List<AgentMember>,
    states: Map<String, MemberRowState>,
    open: Boolean,
    anchor: TeamHeaderAnchor,
    onToggle: (Boolean) -> Unit,
    onOpenDetails: () -> Unit,
    status: @Composable () -> Unit,
    /** A fresh member's topic; null for a continuous member, whose title is its name alone. */
    topic: TopicLine? = null,
    onTopics: () -> Unit = {},
    onOpenMenu: (() -> Unit)? = null,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val motion = LocalRiffetMotion.current
    val density = LocalDensity.current
    val waiting = remember(states, current.id) { othersWaiting(states, current.id) }
    val switchLabel = stringResource(Res.string.team_switch_member)
    val topicsLabel = stringResource(Res.string.team_topics)
    val panes = LocalTabletPanes.current
    if (panes != null) {
        Row(Modifier.fillMaxWidth().height(metrics.barHeight).padding(horizontal = metrics.pageInset),
            verticalAlignment = Alignment.CenterVertically) {
            if (!panes.sidebarDocked && onOpenMenu != null) {
                PageBarAction(RiffetIcons.Menu, stringResource(Res.string.session_open_sidebar), onOpenMenu)
            }
            Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically) {
                Row(Modifier.pickerAnchor(anchor.member).clickable(role = Role.Button, onClickLabel = switchLabel) { onToggle(!open) }
                    .height(metrics.controlHeight).padding(horizontal = metrics.controlInset / 2),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2)) {
                    MemberAvatar(current, metrics.iconSlot)
                    Text(current.name, style = type.barTitle, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Icon(RiffetIcons.ChevronDown, null, Modifier.size(metrics.smallIconSize), colors.fg3)
                }
                if (topic?.sheet == true) Text(topic.label, style = type.subhead, color = colors.fg2,
                    modifier = Modifier.clickable(onClickLabel = topicsLabel, onClick = onTopics).padding(horizontal = metrics.controlInset / 2),
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            status()
            PageBarAction(RiffetIcons.Info, stringResource(Res.string.session_info_actions), onOpenDetails)
        }
        return
    }
    val latestOpen by rememberUpdatedState(open)
    // A pull down on the bar opens the panel, a push up closes it: a third of the bar's height decides.
    val pull = remember { floatArrayOf(0f) }
    val dragState = rememberDraggableState { delta -> pull[0] += delta }
    val threshold = with(density) { (metrics.barHeight / 3).toPx() }
    val glass = materialBackdropEnabled
    val togglePanel = { onToggle(!open) }
    val opensSheet = topic?.sheet == true
    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth().height(metrics.barHeight)
                .onGloballyPositioned { anchor.coordinates = it }
                .draggable(
                    state = dragState,
                    orientation = Orientation.Vertical,
                    onDragStarted = { pull[0] = 0f },
                    onDragStopped = {
                        if (!latestOpen && pull[0] > threshold) onToggle(true)
                        else if (latestOpen && pull[0] < -threshold) onToggle(false)
                    },
                )
                .padding(start = metrics.pageInset - StackPress, end = metrics.controlInset / 3),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            val nameStyle = type.barTitle
            val measurer = rememberTextMeasurer()
            BoxWithConstraints(Modifier.weight(1f)) {
                // The name is what this bar is for: the stack gives up the avatars behind first, and only then the
                // name is cut short.
                val nameWidth = with(density) { measurer.measure(current.name, nameStyle, maxLines = 1).size.width.toDp() }
                val behind = (minOf(2, members.size - 1) downTo 0).firstOrNull { count ->
                    StackGeometry.width(count) + NameGap + StackPress * 2 + nameWidth <= maxWidth
                } ?: 0
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(
                        Modifier.clip(RoundedCornerShape(metrics.rowRadius))
                            .clickable(role = Role.Button, onClickLabel = switchLabel, onClick = togglePanel)
                            .semantics { contentDescription = switchLabel }
                            .padding(StackPress),
                    ) { AvatarStack(current, members, behind, waiting) }
                    // The title opens the topic sheet where there is one, else the members panel as the stack does.
                    Column(
                        Modifier.weight(1f).padding(start = NameGap - StackPress * 2).clip(RoundedCornerShape(metrics.rowRadius))
                            .clickable(role = Role.Button, onClickLabel = if (opensSheet) topicsLabel else switchLabel,
                                onClick = { if (opensSheet) onTopics() else togglePanel() })
                            .padding(horizontal = StackPress, vertical = StackPress / 2),
                    ) {
                        Crossfade(current, animationSpec = motion.medium(), label = "teamName") { member ->
                            Text(member.name, style = nameStyle, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        if (topic != null) Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(topic.label, style = type.subhead, color = colors.fg2, maxLines = 1, overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f, fill = false))
                            if (topic.sheet) Icon(RiffetIcons.ChevronDown, null,
                                Modifier.padding(start = metrics.hairlineWidth * 2).size(metrics.smallIconSize * 7 / 8), colors.fg2)
                        }
                    }
                }
            }
            // The conversation's catching up, offline mark or 恢复 sits by ⓘ, never cut: the title gives way first.
            status()
            PageBarAction(RiffetIcons.Info, stringResource(Res.string.session_info_actions), onOpenDetails)
        }
        // In glass, a band clear of controls where the bar's blur and colour dissolve into the conversation
        // ([ChromeEdgeFade]): nothing is cut under the row. Solid, the bar ends with its row.
        Spacer(Modifier.height(if (glass) ChromeEdgeFade else 0.dp))
    }
}

/**
 * The current member in front, largest and next to its name; behind it the first [count] in the team's order (never
 * reshuffled by state). Where one avatar lies over another a thin gap is cut out of the one below, so the bar shows
 * through in either material. [waiting]: one `warning` dot on the pile's leading edge; who is waiting is in the panel.
 */
@Composable
private fun AvatarStack(current: AgentMember, members: List<AgentMember>, count: Int, waiting: Boolean) {
    val disc = LocalRiffetSurfaces.current.floating
    val colors = LocalRiffetColors.current
    val behind = remember(current.id, members, count) { members.filter { it.id != current.id }.take(count) }
    val spots = StackGeometry.spots(behind.size)
    val left = spots.minOf { it.x }
    val top = spots.minOf { it.y }
    val width = spots.maxOf { it.x + it.size } - left
    val height = spots.maxOf { it.y + it.size } - top
    // The layer clips to its bounds, so it leaves room for the cut around the outermost avatars; shifted left by the
    // cut, so the outermost avatar's edge lines up with the page's text.
    Box(Modifier.offset(x = -StackCut).size(width + StackCut * 2, height + StackCut * 2)
        .graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }) {
        // Farthest first, so each nearer avatar cuts its gap out of the ones already drawn.
        behind.indices.reversed().forEach { index ->
            val spot = spots[index + 1]
            CutOut(spot.x - left, spot.y - top, spot.size) { MemberAvatar(behind[index], spot.size, background = disc, faceOffset = spot.face) }
        }
        CutOut(spots[0].x - left, spots[0].y - top, spots[0].size) {
            Crossfade(current, animationSpec = LocalRiffetMotion.current.medium(), label = "teamFront") { member ->
                MemberAvatar(member, spots[0].size, background = disc)
            }
        }
        val far = spots.last()
        if (waiting) CutOut(far.x - left, far.y - top + far.size - MarkSize, MarkSize) {
            Box(Modifier.size(MarkSize).background(colors.warning, CircleShape))
        }
    }
}

/** Something of [size] at ([x], [y]) in the stack, first clearing a ring around itself out of whatever lies under it. */
@Composable
private fun CutOut(x: Dp, y: Dp, size: Dp, content: @Composable () -> Unit) {
    Box(
        Modifier.offset(x, y).size(size + StackCut * 2)
            .drawBehind { drawCircle(Color.Black, radius = this.size.minDimension / 2, blendMode = BlendMode.Clear) },
        contentAlignment = Alignment.Center,
    ) { content() }
}
