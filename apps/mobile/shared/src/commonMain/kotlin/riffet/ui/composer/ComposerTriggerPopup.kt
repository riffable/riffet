package riffet.ui.composer

import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.rememberTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.FileEntry
import riffet.contracts.NativeSlashItem
import riffet.contracts.Project
import riffet.contracts.Session
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.MaterialRole
import riffet.ui.design.RiffetMaterialContent
import riffet.ui.design.RiffetMaterialWindow
import riffet.ui.design.floatingShadow
import riffet.ui.design.riffetMaterial
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.page.PageBackHandler
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.composer_mention_files
import riffet_mobile.shared.generated.resources.session_reference_group
import riffet_mobile.shared.generated.resources.session_reference_no_match
import riffet_mobile.shared.generated.resources.team_mention_agents
import riffet_mobile.shared.generated.resources.team_mention_members

/** What is currently docked above the composer card, if anything. */
internal sealed interface ComposerTriggerState {
    data class Slash(
        val trigger: SlashTrigger,
        val groups: List<Pair<Boolean, List<NativeSlashItem>>>,
    ) : ComposerTriggerState

    data class Mention(
        val query: String,
        val members: List<MentionMember>,
        val agents: List<MentionAgent>,
        val sessions: List<Session>,
        val files: List<FileEntry>,
        val hasMentionsSource: Boolean,
    ) : ComposerTriggerState
}

/**
 * Floating `/` or `@` panel docked directly above [ComposerCard].
 *
 * Rendered in a non-focusable `Popup` outside the composer card's `animateContentSize` so opening,
 * filtering, async file search, picking, and closing never shift the input field or the transcript
 * behind it. Enter/exit uses a short, non-bouncy fade + 8dp glide and stays immediately tappable.
 */
@Composable
internal fun ComposerTriggerPopup(
    state: ComposerTriggerState?,
    sessionProjects: List<Project>,
    canReferenceFiles: Boolean,
    onPickSlash: (SlashTrigger, NativeSlashItem) -> Unit,
    onPickMember: (MentionMember) -> Unit,
    onPickAgent: (MentionAgent) -> Unit,
    onPickSession: (Session) -> Unit,
    onPickFile: (FileEntry) -> Unit,
    onDismiss: () -> Unit,
) {
    PageBackHandler(enabled = state != null, onBack = onDismiss)
    val last = remember { arrayOfNulls<ComposerTriggerState>(1) }
    if (state != null) last[0] = state
    val visible = remember { MutableTransitionState(false) }
    visible.targetState = state != null
    if (!visible.currentState && !visible.targetState) return
    val shown = state ?: last[0] ?: return

    val style = LocalInterfaceStyle.current
    val metrics = style.metrics
    val colors = LocalRiffetColors.current
    val surfaces = LocalRiffetSurfaces.current
    val density = LocalDensity.current
    val containerWidthPx = LocalWindowInfo.current.containerSize.width
    val shape = RoundedCornerShape(style.composerRadius)
    val sideMargin = metrics.floatingShadowRadius
    val topMargin = (sideMargin - metrics.floatingShadowOffset).coerceAtLeast(0.dp)
    val bottomMargin = sideMargin + metrics.floatingShadowOffset
    val sidePx = with(density) { sideMargin.roundToPx() }
    val topPx = with(density) { topMargin.roundToPx() }
    val bottomPx = with(density) { bottomMargin.roundToPx() }
    val gapPx = with(density) { (metrics.controlInset * 2 / 3).roundToPx() }
    val insetTop = WindowInsets.safeDrawing.getTop(density)
    var anchorWidthPx by remember { mutableIntStateOf(0) }
    var leftPadPx by remember { mutableIntStateOf(0) }
    var rightPadPx by remember { mutableIntStateOf(0) }
    var availableAbovePx by remember { mutableIntStateOf(0) }

    val position = remember(sidePx, topPx, bottomPx, gapPx, insetTop, containerWidthPx) {
        object : PopupPositionProvider {
            override fun calculatePosition(
                anchorBounds: IntRect,
                windowSize: IntSize,
                layoutDirection: LayoutDirection,
                popupContentSize: IntSize,
            ): IntOffset {
                val rootWidth = if (containerWidthPx > 0) containerWidthPx else windowSize.width
                // Cap left/right shadow padding to the composer card's own screen margins so the
                // Popup window never overflows the screen width and squishes the panel narrower than
                // the composer card below it.
                val nextLeftPad = minOf(sidePx, anchorBounds.left.coerceAtLeast(0))
                val nextRightPad = minOf(sidePx, (rootWidth - anchorBounds.right).coerceAtLeast(0))
                if (anchorBounds.width > 0 && anchorWidthPx != anchorBounds.width) anchorWidthPx = anchorBounds.width
                if (leftPadPx != nextLeftPad) leftPadPx = nextLeftPad
                if (rightPadPx != nextRightPad) rightPadPx = nextRightPad
                val room = (anchorBounds.top - insetTop - gapPx * 2).coerceAtLeast(0)
                if (room > 0 && availableAbovePx != room) {
                    availableAbovePx = room
                }
                val panelHeight = (popupContentSize.height - topPx - bottomPx).coerceAtLeast(0)
                val x = (anchorBounds.left - nextLeftPad).coerceAtLeast(0)
                val minY = insetTop + gapPx
                val y = (anchorBounds.top - gapPx - panelHeight).coerceAtLeast(minY) - topPx
                return IntOffset(x, y)
            }
        }
    }

    RiffetMaterialWindow {
        Popup(
            popupPositionProvider = position,
            onDismissRequest = onDismiss,
            properties = PopupProperties(
                focusable = false,
                dismissOnBackPress = false,
                dismissOnClickOutside = false,
            ),
        ) {
            RiffetMaterialWindow {
                val transition = rememberTransition(visible, label = "composer-trigger")
                val progress by transition.animateFloat(
                    transitionSpec = {
                        if (targetState) tween(150, easing = FastOutSlowInEasing)
                        else tween(110, easing = FastOutSlowInEasing)
                    },
                    label = "composer-trigger-progress",
                ) { if (it) 1f else 0f }
                val glidePx = with(density) { 8.dp.toPx() }
                val maxHeight = with(density) {
                    val cap = if (availableAbovePx > 0) availableAbovePx.toDp() else 220.dp
                    minOf(220.dp, cap).coerceAtLeast(96.dp)
                }
                val widthModifier = if (anchorWidthPx > 0) {
                    Modifier.width(with(density) { anchorWidthPx.toDp() })
                } else {
                    Modifier.fillMaxWidth()
                }
                val startPad = with(density) { leftPadPx.toDp() }
                val endPad = with(density) { rightPadPx.toDp() }
                Box(
                    Modifier
                        .graphicsLayer {
                            alpha = progress.coerceIn(0f, 1f)
                            translationY = (1f - progress) * glidePx
                        }
                        .padding(start = startPad, end = endPad, top = topMargin, bottom = bottomMargin),
                ) {
                    Box(
                        widthModifier
                            .floatingShadow(shape, outlined = false)
                            .clip(shape)
                            .riffetMaterial(MaterialRole.MENU, shape, surfaces.floating)
                            .border(metrics.hairlineWidth, colors.line, shape),
                    ) {
                        RiffetMaterialContent {
                            when (shown) {
                                is ComposerTriggerState.Slash -> {
                                    SlashMenu(
                                        groups = shown.groups,
                                        onPick = { item -> onPickSlash(shown.trigger, item) },
                                        queryKey = shown.trigger.query,
                                        maxHeight = maxHeight,
                                    )
                                }
                                is ComposerTriggerState.Mention -> {
                                    MentionMenuContent(
                                        state = shown,
                                        sessionProjects = sessionProjects,
                                        canReferenceFiles = canReferenceFiles,
                                        panelHeight = minOf(208.dp, maxHeight),
                                        onPickMember = onPickMember,
                                        onPickAgent = onPickAgent,
                                        onPickSession = onPickSession,
                                        onPickFile = onPickFile,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun MentionMenuContent(
    state: ComposerTriggerState.Mention,
    sessionProjects: List<Project>,
    canReferenceFiles: Boolean,
    panelHeight: androidx.compose.ui.unit.Dp,
    onPickMember: (MentionMember) -> Unit,
    onPickAgent: (MentionAgent) -> Unit,
    onPickSession: (Session) -> Unit,
    onPickFile: (FileEntry) -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val rowShape = RoundedCornerShape(LocalInterfaceStyle.current.controlRadius)
    val sectionModifier = Modifier.padding(start = metrics.rowPadding, end = metrics.rowPadding, top = 6.dp, bottom = 2.dp)
    val scroll = rememberScrollState()
    LaunchedEffect(state.query) { scroll.scrollTo(0) }

    // Fixed height + synchronous sections (members / agents / sessions) before async files prevent
    // the panel or rows under the finger from jumping when the 180ms file search completes.
    Column(
        Modifier
            .fillMaxWidth()
            .height(panelHeight)
            .verticalScroll(scroll)
            .padding(vertical = 4.dp),
    ) {
        if (state.members.isNotEmpty()) {
            Text(stringResource(Res.string.team_mention_members), style = typography.caption, color = colors.fg4, modifier = sectionModifier)
            state.members.forEach { target ->
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 42.dp)
                        .clip(rowShape)
                        .clickable(role = Role.Button) { onPickMember(target) }
                        .padding(horizontal = metrics.rowPadding, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
                ) {
                    riffet.ui.team.MemberAvatar(target.member, 22.dp)
                    Text(target.member.name, style = typography.bodySmall, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                    target.projectName?.let { Text(it, style = typography.caption, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis) }
                }
            }
        }
        if (state.agents.isNotEmpty()) {
            Text(stringResource(Res.string.team_mention_agents), style = typography.caption, color = colors.fg4, modifier = sectionModifier)
            state.agents.forEach { target ->
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 42.dp)
                        .clip(rowShape)
                        .clickable(role = Role.Button) { onPickAgent(target) }
                        .padding(horizontal = metrics.rowPadding, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
                ) {
                    Box(Modifier.size(22.dp), contentAlignment = Alignment.Center) {
                        riffet.ui.agents.AgentGlyph(target.agent, size = 18.dp)
                    }
                    Text(target.label, style = typography.bodySmall, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
        if (state.sessions.isNotEmpty() || (!state.hasMentionsSource && state.files.isEmpty())) {
            Text(stringResource(Res.string.session_reference_group), style = typography.caption, color = colors.fg4, modifier = sectionModifier)
        }
        state.sessions.forEach { candidate ->
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 42.dp)
                    .clip(rowShape)
                    .clickable(role = Role.Button) { onPickSession(candidate) }
                    .padding(horizontal = metrics.rowPadding, vertical = 8.dp),
                verticalArrangement = Arrangement.Center,
            ) {
                Text(candidate.title, style = typography.bodySmall, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    listOfNotNull(sessionProjects.firstOrNull { it.id == candidate.projectId }?.name, candidate.agent).joinToString(" · "),
                    style = typography.caption,
                    color = colors.fg3,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (state.files.isNotEmpty() && canReferenceFiles) {
            Text(stringResource(Res.string.composer_mention_files), style = typography.caption, color = colors.fg4, modifier = sectionModifier)
            state.files.forEach { entry ->
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 42.dp)
                        .clip(rowShape)
                        .clickable(role = Role.Button) { onPickFile(entry) }
                        .padding(horizontal = metrics.rowPadding, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
                ) {
                    Icon(RiffetIcons.FileText, null, tint = colors.fg3, modifier = Modifier.size(16.dp))
                    Column(Modifier.weight(1f)) {
                        Text(entry.name, style = typography.bodySmall, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        val parent = entry.path.substringBeforeLast('/', "")
                        if (parent.isNotEmpty()) {
                            Text(parent, style = typography.caption, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }
        }
        if (state.sessions.isEmpty() && state.members.isEmpty() && state.agents.isEmpty() && state.files.isEmpty()) {
            Text(
                stringResource(Res.string.session_reference_no_match),
                style = typography.caption,
                color = colors.fg3,
                modifier = Modifier.padding(horizontal = metrics.rowPadding, vertical = 8.dp),
            )
        }
    }
}
