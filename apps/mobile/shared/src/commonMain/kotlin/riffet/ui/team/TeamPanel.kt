package riffet.ui.team

import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import riffet_mobile.shared.generated.resources.team_waiting
import riffet_mobile.shared.generated.resources.session_running_for
import androidx.compose.foundation.layout.RowScope
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.LocalDensity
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
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentMember
import riffet.contracts.NativeInteraction
import riffet.contracts.Session
import riffet.contracts.SessionState
import riffet.shared.MemberRowMark
import riffet.shared.MemberRowState
import riffet.shared.callerMember
import riffet.shared.memberMain
import riffet.shared.memberOf
import riffet.shared.memberSessions
import riffet.ui.theme.LocalPageActive
import riffet.ui.page.PageBackHandler
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.page.LocalTabletPanes
import riffet.ui.design.AdaptiveSwitcherWidth
import riffet.ui.pickers.RiffetDropdownMenu
import riffet.ui.design.MaterialRole
import riffet.ui.design.RiffetButton
import riffet.ui.design.RiffetMaterialContent
import riffet.ui.design.RiffetMaterialWindow
import riffet.ui.design.RiffetProgressIndicator
import riffet.ui.design.riffetMaterial
import riffet.ui.gesture.swallowTouches
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.sessionlist.activityAt
import riffet.ui.sessionlist.dayTimeLabel
import riffet.ui.sessionlist.relativeTimeLabel
import riffet.ui.state.InteractionChoice
import riffet.ui.state.SessionStore
import riffet.ui.state.interactionChoices
import riffet.ui.theme.EmphasisWeight
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.timeline.instantMillis
import riffet.ui.timeline.localDayStart
import riffet.ui.timeline.rememberTickingNow
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.app_operation_failed
import riffet_mobile.shared.generated.resources.team_approve
import riffet_mobile.shared.generated.resources.team_members
import riffet_mobile.shared.generated.resources.team_new_member
import riffet_mobile.shared.generated.resources.team_no_sessions
import riffet_mobile.shared.generated.resources.team_reject

/** An avatar row (mobile.md §3): a 40 avatar, the text from 68, two lines. */
private val AvatarRowHeight = 64.dp
private val RowAvatar = 40.dp
/** A conversation this recent still says what the member is doing; older, the row says what it is for. */
private const val RecentMillis = 3L * 24 * 60 * 60 * 1000

/** What the panel needs to act: switching (and focusing the composer), opening a conversation, a new member. */
internal class TeamPanelActions(
    val onSwitch: (AgentMember, Boolean) -> Unit,
    val onOpenSession: (Session) -> Unit,
    val onNewMember: () -> Unit,
)

/**
 * The members panel (mobile.md §9.12): a list that drops from under the 团队 bar over a scrim, edge to edge, its
 * bottom corners rounded; the bar stays above it. What waits on the reader comes first, then every member, then
 * 新建成员. A tap on the bar, the scrim or back closes it; [onDismiss] runs once it has left.
 */
@Composable
internal fun TeamPanel(
    store: SessionStore,
    members: List<AgentMember>,
    states: Map<String, MemberRowState>,
    current: AgentMember,
    anchor: TeamHeaderAnchor,
    actions: TeamPanelActions,
    onDismiss: () -> Unit,
) {
    val motion = LocalRiffetMotion.current
    val metrics = LocalInterfaceStyle.current.metrics
    val surfaces = LocalRiffetSurfaces.current
    if (LocalTabletPanes.current != null) {
        RiffetDropdownMenu(expanded = true, onDismissRequest = onDismiss, anchor = anchor.member, panelWidth = AdaptiveSwitcherWidth) {
            members.forEach { member ->
                val card = MemberCard(member, MemberRowMark.NONE, member.description, false, null)
                MemberRow(card, member.id == current.id, now = 0L, dayStart = 0L, switcher = true) {
                    actions.onSwitch(member, false)
                    onDismiss()
                }
            }
            NewMemberRow { actions.onNewMember(); onDismiss() }
        }
        return
    }
    val density = LocalDensity.current
    val latestDismiss by rememberUpdatedState(onDismiss)
    val pageActive = LocalPageActive.current
    // The bar's bottom edge in the window, read once: the bar does not move while the panel is open.
    val top = remember { anchor.coordinates?.takeIf { it.isAttached }?.let { (it.positionInWindow().y + it.size.height).toInt() } ?: 0 }
    val shown = remember { Animatable(0f) }
    var closing by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val dismiss: () -> Unit = {
        if (!closing) {
            closing = true
            scope.launch {
                shown.animateTo(0f, motion.exit())
                latestDismiss()
            }
        }
    }
    LaunchedEffect(Unit) { shown.animateTo(1f, motion.settleFraction()) }
    LaunchedEffect(pageActive) { if (!pageActive) latestDismiss() }
    PageBackHandler(onBack = dismiss)
    // Choosing a member applies at once and then lets the panel leave.
    val chosen = remember(actions) {
        TeamPanelActions(
            onSwitch = { member, focus -> actions.onSwitch(member, focus); dismiss() },
            onOpenSession = { session -> actions.onOpenSession(session); dismiss() },
            onNewMember = { actions.onNewMember(); dismiss() },
        )
    }
    val shape = RoundedCornerShape(bottomStart = metrics.composerRadius, bottomEnd = metrics.composerRadius)
    val topDp = with(density) { top.toDp() }
    Popup(
        popupPositionProvider = remember { object : PopupPositionProvider {
            override fun calculatePosition(anchorBounds: IntRect, windowSize: IntSize, layoutDirection: LayoutDirection, popupContentSize: IntSize) = IntOffset.Zero
        } },
        onDismissRequest = dismiss,
        properties = PopupProperties(focusable = true, dismissOnClickOutside = false, clippingEnabled = false),
    ) {
        RiffetMaterialWindow {
            Box(Modifier.fillMaxSize().swallowTouches { closing }) {
                // Over the bar: transparent, and a tap on it closes the panel as a tap on the stack would.
                Box(Modifier.fillMaxWidth().height(topDp).clickable(remember { MutableInteractionSource() }, indication = null, onClick = dismiss))
                // Below the bar, clipped at its edge: the panel slides out from under it.
                BoxWithConstraints(Modifier.fillMaxSize().padding(top = topDp).clipToBounds()) {
                    Box(
                        Modifier.fillMaxSize()
                            .graphicsLayer { alpha = shown.value }
                            .background(surfaces.scrim)
                            .clickable(remember { MutableInteractionSource() }, indication = null, onClick = dismiss),
                    )
                    Column(
                        Modifier.align(Alignment.TopCenter).widthIn(max = metrics.sheetMaxWidth).fillMaxWidth()
                            // The scrim stays in sight under the longest list, a bar's height of it.
                            .heightIn(max = maxHeight - metrics.barHeight)
                            .graphicsLayer { translationY = -(1f - shown.value) * size.height }
                            .clip(shape)
                            .riffetMaterial(MaterialRole.SHEET, shape, surfaces.floating)
                            // Taps between the rows stay on the panel.
                            .clickable(remember { MutableInteractionSource() }, indication = null) {},
                    ) {
                        RiffetMaterialContent {
                            PanelBody(store, members, states, current, chosen)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PanelBody(
    store: SessionStore,
    members: List<AgentMember>,
    states: Map<String, MemberRowState>,
    current: AgentMember,
    actions: TeamPanelActions,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val list by store.list.collectAsState() // compose-pitfalls: allow mounted only while team panel is open
    val now = rememberTickingNow(active = true, intervalMillis = 60_000L)
    val dayStart = localDayStart(now)
    // Conversations of the team that wait on the reader, a member's own or an Agent one of them called.
    val pending = remember(list.sessions, list.projects, members, list.objectServers) {
        list.sessions.asSequence()
            .filter { it.state == SessionState.WAITING && it.archivedAt == null && it.id !in list.objectServers }
            .mapNotNull { session ->
                val member = memberOf(session, list.projects, members) ?: callerMember(session, list.sessions, list.projects, members)
                member?.let { session to it }
            }
            .sortedByDescending { (session, _) -> activityAt(session) }
            .toList()
    }
    val cards = remember(members, states, list.sessions, list.projects, now) { members.map { memberCard(it, states[it.id], list.projects, list.sessions, now) } }
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = metrics.controlInset / 2)) {
        if (pending.isNotEmpty()) {
            PanelLabel(stringResource(Res.string.team_waiting), pending.size)
            pending.forEach { (session, member) -> PendingRow(store, session, member, now, dayStart) { actions.onOpenSession(session) } }
        }
        PanelLabel(stringResource(Res.string.team_members), members.size)
        cards.forEach { card -> MemberRow(card, card.member.id == current.id, now, dayStart) { actions.onSwitch(card.member, false) } }
        NewMemberRow(actions.onNewMember)
    }
}

/** What one member's row says: the conversation it speaks for (or what it is for), and its mark. */
private class MemberCard(
    val member: AgentMember,
    val mark: MemberRowMark,
    /** The line under the name; null when the member has nothing to show yet. */
    val line: String?,
    /** [line] is a conversation's title (what it is doing), not what the member is for. */
    val active: Boolean,
    /** The conversation the time is from. */
    val session: Session?,
)

/**
 * A member running or busy in the last three days speaks for that conversation; otherwise its row says what it is
 * for. One waiting on the reader is already at the top of the panel: its row speaks for its latest other
 * conversation instead.
 */
private fun memberCard(member: AgentMember, state: MemberRowState?, projects: List<riffet.contracts.Project>, sessions: List<Session>, now: Long): MemberCard {
    val waiting = state?.mark == MemberRowMark.WAITING
    val mark = if (waiting) MemberRowMark.NONE else state?.mark ?: MemberRowMark.NONE
    val owned = memberSessions(member, sessions)
    val session = if (waiting) owned.firstOrNull { it.id != state?.session?.id }
        else state?.session ?: memberMain(member, projects, sessions) ?: owned.firstOrNull()
    val recent = session != null && (mark == MemberRowMark.RUNNING ||
        (instantMillis(activityAt(session))?.let { now - it < RecentMillis } ?: false))
    val description = member.description?.takeIf { it.isNotBlank() }
    // A member without a description falls back to its conversation's title, quiet like the description would be.
    return MemberCard(member, mark, if (recent) session?.shownTitle else description ?: session?.shownTitle, recent, session)
}

/** A group's title in the panel, as every group title (13 / 500 `fg`), its count at the end where the times are. */
@Composable
private fun PanelLabel(text: String, count: Int) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    Row(
        Modifier.fillMaxWidth().padding(start = metrics.pageInset, end = metrics.pageInset, top = metrics.controlInset, bottom = metrics.controlInset / 3),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text, style = type.footnote, color = colors.fg, fontWeight = EmphasisWeight, maxLines = 1, modifier = Modifier.weight(1f))
        Text(count.toString(), style = type.caption.copy(fontFeatureSettings = "tnum"), color = colors.fg3, maxLines = 1)
    }
}

/**
 * The two lines of an avatar row: the name (or title) with the time at its end, and under it the line with the mark at
 * its end. Everything else about the row is the caller's.
 */
@Composable
private fun RowScope.AvatarRowText(title: String, time: String?, line: String?, lineColor: Color, mark: @Composable () -> Unit = {}) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val timeStyle = remember(type) { type.caption.copy(fontFeatureSettings = "tnum") }
    Column(Modifier.weight(1f)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.controlInset * 2 / 3)) {
            Text(title, style = type.row, fontWeight = EmphasisWeight, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f))
            if (time != null) Text(time, style = timeStyle, color = colors.fg3, maxLines = 1)
        }
        if (line != null) Row(Modifier.padding(top = metrics.hairlineWidth * 2), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(metrics.controlInset * 2 / 3)) {
            Text(line, style = type.subhead, color = lineColor, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            mark()
        }
    }
}

/** One member: avatar, name and time; its conversation (`fg2`) or what it is for (`fg3`), running or unread at the end. */
@Composable
private fun MemberRow(card: MemberCard, current: Boolean, now: Long, dayStart: Long, switcher: Boolean = false, onClick: () -> Unit) {
    val style = LocalInterfaceStyle.current
    val metrics = style.metrics
    val rounded = style.components.lists.roundedSelection
    val rowInset = if (rounded) metrics.controlInset / 2 else 0.dp
    val rowShape = if (rounded) RoundedCornerShape(style.rowRadius) else RectangleShape
    val colors = LocalRiffetColors.current
    val surfaces = LocalRiffetSurfaces.current
    val session = card.session
    val time = when {
        session == null -> null
        card.mark == MemberRowMark.RUNNING -> instantMillis(session.activeSince)?.let { stringResource(Res.string.session_running_for, relativeTimeLabel(it, now)) }
        else -> dayTimeLabel(activityAt(session), now, dayStart)
    }
    Row(
        Modifier.fillMaxWidth()
            .padding(horizontal = rowInset)
            .height(AvatarRowHeight)
            .clip(rowShape)
            // The current member: the neutral selected fill; the others keep the node with no colour.
            .background(if (current && !switcher) surfaces.rowSelected else Color.Transparent)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = (metrics.pageInset - rowInset).coerceAtLeast(0.dp)),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
    ) {
        MemberAvatar(card.member, RowAvatar)
        AvatarRowText(
            title = card.member.name,
            time = time,
            line = if (switcher) card.line?.takeIf(String::isNotBlank) else card.line ?: stringResource(Res.string.team_no_sessions),
            lineColor = if (card.active) colors.fg2 else colors.fg3,
        ) {
            when (card.mark) {
                MemberRowMark.RUNNING -> RiffetProgressIndicator(Modifier.size(metrics.smallIconSize * 3 / 4), color = colors.fg3, strokeWidth = metrics.hairlineWidth * 1.25f)
                MemberRowMark.UNREAD -> Box(Modifier.size(metrics.hairlineWidth * 8).background(colors.accent, CircleShape))
                else -> Unit
            }
        }
        if (switcher && current) Icon(RiffetIcons.Check, null, Modifier.size(metrics.smallIconSize), colors.accent)
    }
}

/** 新建成员: a + where the avatar would be, the label at the row size. */
@Composable
private fun NewMemberRow(onNew: () -> Unit) {
    val style = LocalInterfaceStyle.current
    val metrics = style.metrics
    val rounded = style.components.lists.roundedSelection
    val rowInset = if (rounded) metrics.controlInset / 2 else 0.dp
    val rowShape = if (rounded) RoundedCornerShape(style.rowRadius) else RectangleShape
    val colors = LocalRiffetColors.current
    Row(
        Modifier.fillMaxWidth()
            .padding(horizontal = rowInset)
            .height(AvatarRowHeight - metrics.controlInset * 2 / 3)
            .clip(rowShape)
            .clickable(role = Role.Button, onClick = onNew)
            .padding(horizontal = (metrics.pageInset - rowInset).coerceAtLeast(0.dp)),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
    ) {
        Box(Modifier.size(RowAvatar).background(colors.bgActive, CircleShape), contentAlignment = Alignment.Center) {
            Icon(RiffetIcons.Plus, null, Modifier.size(metrics.buttonIconSize), colors.fg2)
        }
        Text(stringResource(Res.string.team_new_member), style = LocalRiffetTypography.current.row, color = colors.fg2, maxLines = 1)
    }
}

/**
 * One conversation waiting on the reader, as an avatar row under 待确认: who asked and what about, then since when. A
 * dialog two buttons can answer honestly is answered here; anything else opens the conversation.
 */
@Composable
private fun PendingRow(store: SessionStore, session: Session, member: AgentMember, now: Long, dayStart: Long, onOpen: () -> Unit) {
    val style = LocalInterfaceStyle.current
    val metrics = style.metrics
    val rounded = style.components.lists.roundedSelection
    val rowInset = if (rounded) metrics.controlInset / 2 else 0.dp
    val rowShape = if (rounded) RoundedCornerShape(style.rowRadius) else RectangleShape
    val colors = LocalRiffetColors.current
    val scope = rememberCoroutineScope()
    val failed = stringResource(Res.string.app_operation_failed)
    val interaction by produceState<NativeInteraction?>(null, session.id, session.updatedAt) {
        value = try {
            store.currentInteraction(session.id)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Throwable) {
            null
        }
    }
    val choices = remember(interaction) { interaction?.let { interactionChoices(it, limit = 2) }?.takeIf { it.size == 2 }.orEmpty() }
    var answering by remember(session.id) { mutableStateOf(false) }
    fun answer(choice: InteractionChoice) {
        val asked = interaction ?: return
        answering = true
        scope.launch {
            try {
                store.respondFor(session.id, asked.id, asked.revision, choice.action, choice.selectedIds)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                store.reportListError(failure.message?.takeIf { it.isNotBlank() } ?: failed)
            } finally {
                answering = false
            }
        }
    }
    Row(
        Modifier.fillMaxWidth()
            .padding(horizontal = rowInset)
            .height(AvatarRowHeight)
            .clip(rowShape)
            .clickable(role = Role.Button, onClick = onOpen)
            .padding(horizontal = (metrics.pageInset - rowInset).coerceAtLeast(0.dp)),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
    ) {
        MemberAvatar(member, RowAvatar)
        val time = dayTimeLabel(activityAt(session), now, dayStart)
        AvatarRowText(
            title = session.shownTitle,
            time = time.takeIf { choices.isEmpty() },
            line = if (choices.isEmpty() || time == null) member.name else "${member.name} · $time",
            lineColor = colors.fg3,
        )
        if (choices.isNotEmpty()) {
            val (refuse, accept) = orderChoices(choices)
            RiffetButton(choiceLabel(refuse, accept = false), onClick = { answer(refuse) }, enabled = !answering)
            RiffetButton(choiceLabel(accept, accept = true), onClick = { answer(accept) }, enabled = !answering, primary = true)
        }
    }
}

private val AcceptIds = setOf("approve", "allow", "allow-once", "accept", "yes")
private val RefuseIds = setOf("deny", "decline", "reject", "cancel", "no")

/** The refusal first and the acceptance last, as the buttons stand; the server's order when neither is known. */
private fun orderChoices(choices: List<InteractionChoice>): Pair<InteractionChoice, InteractionChoice> {
    val accept = choices.firstOrNull { it.action in AcceptIds && it.selectedIds == null }
    val refuse = choices.firstOrNull { it.action in RefuseIds && it.selectedIds == null }
    return if (accept != null && refuse != null) refuse to accept else choices[0] to choices[1]
}

/** 批准 / 拒绝 for the dialog's plain yes and no; any other choice keeps the CLI's own words. */
@Composable
private fun choiceLabel(choice: InteractionChoice, accept: Boolean): String = when {
    accept && choice.action in AcceptIds && choice.selectedIds == null -> stringResource(Res.string.team_approve)
    !accept && choice.action in RefuseIds && choice.selectedIds == null -> stringResource(Res.string.team_reject)
    else -> choice.label
}
