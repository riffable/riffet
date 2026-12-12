package riffet.ui.team

import riffet.ui.theme.animatePremultipliedColorAsState
import androidx.compose.runtime.Composable
import riffet.ui.page.LocalTabletPanes
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.isSpecified
import riffet.contracts.AgentMember
import riffet.contracts.Session
import riffet.shared.MemberRowState
import riffet.shared.memberRowState
import riffet.shared.memberSessions
import riffet.shared.sortTeamMembers
import riffet.ui.composer.ComposerFocusRequest
import riffet.ui.composer.LocalComposerFocusRequest
import riffet.ui.design.materialBackdropEnabled
import riffet.ui.session.SessionHeader
import riffet.ui.state.SessionStore
import riffet.ui.theme.LocalRiffetMotion
import org.jetbrains.compose.resources.stringResource
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.team_new_topic

/** What the 团队 bar shows, swapped as one value so the bar reads the newest without rebuilding its header. */
@Immutable
private class TeamBar(
    val current: AgentMember,
    val members: List<AgentMember>,
    val states: Map<String, MemberRowState>,
    val open: Boolean,
    /** A fresh member's topic line under the name; null for a continuous member. */
    val topic: TopicLine?,
)

/**
 * The 团队 tab (mobile.md §9.12): the conversation of the member it rests on, under the team's bar. [root] is that
 * conversation (a continuous member's main one, a fresh member's shown topic) through [conversation]; without one
 * the member is its own page ([page]). The bar opens the members panel, which switches [current] in place through
 * [onSwitch], asking for a new topic when a fresh member's + was the way in.
 */
@Composable
internal fun TeamTab(
    store: SessionStore,
    members: List<AgentMember>,
    current: AgentMember,
    root: Session?,
    onSwitch: (member: AgentMember, newTopic: Boolean) -> Unit,
    /** Shows one of a fresh member's topics in place. */
    onPickTopic: (Session) -> Unit,
    onOpenDetails: () -> Unit,
    onOpenSession: (Session) -> Unit,
    onNewMember: () -> Unit,
    onOpenMenu: (() -> Unit)? = null,
    conversation: @Composable (Session, SessionHeader) -> Unit,
    page: @Composable (AgentMember, SessionHeader) -> Unit,
) {
    val list by store.list.collectAsState()
    val motion = LocalRiffetMotion.current
    val sorted = remember(members, list.settings?.teamMemberOrder) { sortTeamMembers(members, list.settings?.teamMemberOrder) }
    val states = remember(sorted, members, list.projects, list.sessions, list.objectServers) {
        sorted.associate { it.id to memberRowState(it, list.projects, list.sessions, members, list.objectServers) }
    }
    var panelOpen by remember { mutableStateOf(false) }
    var topicsOpen by remember { mutableStateOf(false) }
    // A fresh member's topics: the bar's second line and its sheet (mobile.md §9.12).
    val topics = remember(current, list.sessions) { if (current.continuous) null else memberSessions(current, list.sessions) }
    val anchor = remember { TeamHeaderAnchor() }
    val focusRequest = remember { ComposerFocusRequest() }

    // The member's colour, crossfading with the name when the member changes.
    val tint = teamTint(rememberMemberHue(current))
    val bar = animatePremultipliedColorAsState(tint.bar, motion.medium(), label = "teamBar")
    val glow = animatePremultipliedColorAsState(tint.glow.takeIf { it.isSpecified } ?: tint.bar.copy(alpha = 0f), motion.medium(), label = "teamGlow")
    val glass = materialBackdropEnabled && LocalTabletPanes.current == null
    val glowShown = rememberUpdatedState(glass)

    val newTopicLabel = stringResource(Res.string.team_new_topic)
    val model = rememberUpdatedState(TeamBar(current, sorted, states, panelOpen, topics?.let { list ->
        // The shown topic, or 新话题 before its first message; ⌄ and the sheet only once there is a topic to pick.
        TopicLine(root?.shownTitle ?: newTopicLabel, sheet = list.isNotEmpty() || root != null)
    }))
    val newTopic = rememberUpdatedState {
        focusRequest.pending = true
        onSwitch(current, true)
    }
    val latestDetails = rememberUpdatedState(onOpenDetails)
    val latestMenu = rememberUpdatedState(onOpenMenu)
    val header = remember {
        SessionHeader(
            tint = { bar.value },
            glow = { if (glowShown.value) glow.value else Color.Unspecified },
            content = { status ->
                val shown = model.value
                TeamHeader(
                    current = shown.current,
                    members = shown.members,
                    states = shown.states,
                    open = shown.open,
                    anchor = anchor,
                    onToggle = { panelOpen = it },
                    onOpenDetails = { latestDetails.value() },
                    status = status,
                    topic = shown.topic,
                    onTopics = { topicsOpen = true },
                    onOpenMenu = latestMenu.value,
                )
            },
        )
    }

    CompositionLocalProvider(LocalComposerFocusRequest provides focusRequest) {
        if (root != null) key(root.id) { conversation(root, header) }
        else key(current.id) { page(current, header) }
    }

    if (topicsOpen && topics != null) TopicSheet(
        member = current,
        topics = topics,
        shown = root,
        onPick = onPickTopic,
        onNewTopic = { newTopic.value() },
        onDismiss = { topicsOpen = false },
    )

    if (panelOpen) TeamPanel(
        store = store,
        members = sorted,
        states = states,
        current = current,
        anchor = anchor,
        actions = remember(current.id, onSwitch, onOpenSession, onNewMember) {
            TeamPanelActions(
                onSwitch = { member, focus ->
                    if (focus) focusRequest.pending = true
                    if (member.id != current.id || focus && !member.continuous) onSwitch(member, focus && !member.continuous)
                },
                onOpenSession = onOpenSession,
                onNewMember = onNewMember,
            )
        },
        onDismiss = { panelOpen = false },
    )
}
