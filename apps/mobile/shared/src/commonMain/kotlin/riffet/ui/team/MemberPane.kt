package riffet.ui.team

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentIds
import riffet.contracts.AgentMember
import riffet.contracts.Session
import riffet.contracts.SessionState
import riffet.shared.callerMember
import riffet.shared.downloadsSupported
import riffet.shared.memberMain
import riffet.shared.memberSessions
import riffet.ui.page.PaneAction
import riffet.ui.page.PaneEnd
import riffet.ui.page.PaneFootnote
import riffet.ui.page.PaneIdentity
import riffet.ui.page.PaneMoreSheet
import riffet.ui.page.PaneRow
import riffet.ui.page.PaneSection
import riffet.ui.page.PaneSheetGap
import riffet.ui.page.PaneStatus
import riffet.ui.page.PaneStatusMark
import riffet.ui.page.PaneTiles
import riffet.ui.page.PaneValueRow
import riffet.ui.assistant.AssistantSetup
import riffet.ui.assistant.AssistantSheet
import riffet.ui.design.ConfirmDialog
import riffet.ui.design.Group
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.SidePaneAvatar
import riffet.ui.design.SidePaneBarMark
import riffet.ui.design.SidePaneSheetMark
import riffet.ui.design.SidePaneTilesTop
import riffet.ui.design.materialContentBackground
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.PickerOverlay
import riffet.ui.pickers.SheetActionRow
import riffet.ui.pickers.modelLabel
import riffet.ui.session.backendName
import riffet.ui.sessionlist.activityAt
import riffet.ui.sessionlist.relativeTimeAgo
import riffet.ui.sessionlist.relativeTimeLabel
import riffet.ui.state.SessionStore
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.timeline.platformNowMillis
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.assistant_abilities
import riffet_mobile.shared.generated.resources.assistant_delegations
import riffet_mobile.shared.generated.resources.assistant_memory
import riffet_mobile.shared.generated.resources.assistant_rules
import riffet_mobile.shared.generated.resources.details_created
import riffet_mobile.shared.generated.resources.details_created_active
import riffet_mobile.shared.generated.resources.session_details
import riffet_mobile.shared.generated.resources.session_files
import riffet_mobile.shared.generated.resources.session_permission
import riffet_mobile.shared.generated.resources.team_archive
import riffet_mobile.shared.generated.resources.member_config_edit_title
import riffet_mobile.shared.generated.resources.team_called_by
import riffet_mobile.shared.generated.resources.team_delete
import riffet_mobile.shared.generated.resources.team_delete_message
import riffet_mobile.shared.generated.resources.team_delete_title
import riffet_mobile.shared.generated.resources.team_fact_agent
import riffet_mobile.shared.generated.resources.team_fact_scope
import riffet_mobile.shared.generated.resources.team_pin_member
import riffet_mobile.shared.generated.resources.team_scope_global
import riffet_mobile.shared.generated.resources.team_scope_personal
import riffet_mobile.shared.generated.resources.team_session_current
import riffet_mobile.shared.generated.resources.team_sessions
import riffet_mobile.shared.generated.resources.team_sessions_all
import riffet_mobile.shared.generated.resources.team_sessions_count
import riffet_mobile.shared.generated.resources.team_sessions_total
import riffet_mobile.shared.generated.resources.team_unpin_member

/** Where a member's panel rows lead, and the member they speak for. */
internal class MemberPaneEntries(
    val member: AgentMember,
    val setup: AssistantSetup,
    val onSheet: (AssistantSheet) -> Unit,
    val onAbilities: () -> Unit,
    /** The open conversation, marked 当前 in the list. */
    val currentSessionId: String?,
    val onOpenSession: (Session) -> Unit,
    val onEdit: () -> Unit,
    val onPin: (Boolean) -> Unit,
    /** Takes the member out of the list, which leaves its page. */
    val onArchive: () -> Unit,
    val onDelete: () -> Unit,
)

/** How many conversations the first level lists before 「全部 N 个」. */
private const val InlineSessions = 3

/** The member's head in the right panel: its avatar, unringed, at the head's size or the folded bar's. */
@Composable
internal fun MemberPaneMark(member: AgentMember, folded: Boolean = false) =
    MemberAvatar(member, if (folded) SidePaneBarMark.dp else SidePaneAvatar.dp)

/** The head's paper in the member's own colour, at the 团队 bar's share of it. */
@Composable
internal fun memberPaneTint(member: AgentMember) = teamTint(rememberMemberHue(member)).bar

/**
 * The member's destinations as the panel's tiles (mobile.md §9.12): 记忆 · 规则 · 能力, and 文件 once the member has left
 * something in its `files/` folder (DECISIONS 2026-11-16).
 */
@Composable
internal fun MemberPaneTiles(entries: MemberPaneEntries, modifier: Modifier = Modifier) {
    val setup = entries.setup
    LaunchedEffect(setup) { setup.load() }
    val colors = LocalRiffetColors.current
    var filesOpen by remember(entries.member.id) { mutableStateOf(false) }
    val files = setup.files.takeIf { downloadsSupported }.orEmpty()
    PaneTiles(listOfNotNull(
        PaneAction(RiffetIcons.Brain, stringResource(Res.string.assistant_memory)) { entries.onSheet(AssistantSheet.MEMORY) },
        PaneAction(RiffetIcons.FileText, stringResource(Res.string.assistant_rules)) { entries.onSheet(AssistantSheet.RULES) },
        PaneAction(RiffetIcons.Puzzle, stringResource(Res.string.assistant_abilities), onClick = entries.onAbilities),
        if (files.isEmpty()) null else PaneAction(RiffetIcons.Folder, stringResource(Res.string.session_files)) { filesOpen = true },
    ), modifier)
    if (filesOpen) PickerOverlay(title = stringResource(Res.string.session_files), onDismiss = { filesOpen = false }, fullHeight = true) {
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState())) {
            Group {
                files.forEach { file ->
                    PaneRow(
                        file.path.substringAfterLast('/'),
                        subtitle = file.path.substringBeforeLast('/', "").ifEmpty { null },
                        trailing = { Icon(RiffetIcons.Download, null, Modifier.size(18.dp), colors.fg3) },
                    ) { setup.download(file); filesOpen = false }
                }
            }
        }
    }
}

/** The member's conversations, current first: the first few under 会话 with what each is doing, the rest in a sheet. */
@Composable
internal fun MemberPaneSessions(entries: MemberPaneEntries, store: SessionStore) {
    val member = entries.member
    val list by store.list.collectAsState() // compose-pitfalls: allow mounted only inside open member detail pane
    val now = platformNowMillis()
    var allOpen by remember(member.id) { mutableStateOf(false) }
    val sessions = remember(member, list.sessions, list.projects) {
        val owned = memberSessions(member, list.sessions)
        val main = memberMain(member, list.projects, list.sessions)
        if (main == null) owned else listOf(main) + owned.filter { it.id != main.id }
    }
    if (sessions.isEmpty()) return
    val running = sessions.count(::sessionRunning)
    PaneSection(stringResource(Res.string.team_sessions), figure = if (running > 0) stringResource(Res.string.team_sessions_count, running, sessions.size) else stringResource(Res.string.team_sessions_total, sessions.size)) {
        sessions.take(InlineSessions).forEach { session -> PaneSessionRow(store, entries, session, now, detailed = false) }
        if (sessions.size > InlineSessions) PaneRow(stringResource(Res.string.team_sessions_all, sessions.size), chevron = true) { allOpen = true }
    }
    if (allOpen) PickerOverlay(title = stringResource(Res.string.team_sessions), onDismiss = { allOpen = false }, fullHeight = true) {
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState())) {
            Group {
                sessions.forEach { session -> PaneSessionRow(store, entries, session, now, detailed = true, onOpened = { allOpen = false }) }
            }
        }
    }
}

/**
 * The facts that say what the member runs on and where: its Agent by name with the model's ([model], the catalog's
 * name when a conversation has read one), its permission mode ([approval], when known), its scope, and its
 * delegations once there are any.
 */
@Composable
internal fun MemberPaneFacts(entries: MemberPaneEntries, store: SessionStore, model: String?, approval: String?) {
    val member = entries.member
    val setup = entries.setup
    val list by store.list.collectAsState() // compose-pitfalls: allow mounted only inside open member detail pane
    val target = member.target
    val agent = target?.backendId?.let { riffet.ui.agents.agentName(it) }
    val active = setup.delegations?.count { it.state == "active" } ?: 0
    val projectNames = member.scope.projectIds.orEmpty().mapNotNull { id -> list.projects.firstOrNull { it.id == id }?.name }
    val scopeLabel = when (member.scope.kind) {
        "global" -> stringResource(Res.string.team_scope_global)
        "personal" -> stringResource(Res.string.team_scope_personal)
        else -> projectNames.joinToString(", ").ifEmpty { member.scope.kind }
    }
    PaneSection(stringResource(Res.string.session_details)) {
        val shownModel = model ?: target?.model?.takeIf(String::isNotBlank)?.let { modelLabel(emptyList(), it) }
        agent?.let { PaneValueRow(stringResource(Res.string.team_fact_agent), listOfNotNull(it, shownModel?.takeIf(String::isNotBlank)).joinToString(" · ")) }
        approval?.takeIf { it.isNotBlank() }?.let { PaneValueRow(stringResource(Res.string.session_permission), it) }
        PaneValueRow(stringResource(Res.string.team_fact_scope), scopeLabel)
        if (active > 0) PaneValueRow(stringResource(Res.string.assistant_delegations), active.toString()) { entries.onSheet(AssistantSheet.DELEGATIONS) }
    }
}

/** Shared by the standalone and conversation panes. */
@Composable
internal fun MemberSettingsRows(entries: MemberPaneEntries, act: (() -> Unit) -> Unit) {
    SheetActionRow(stringResource(Res.string.member_config_edit_title), RiffetIcons.Pencil, onClick = { act(entries.onEdit) })
    val pinned = entries.member.pinned == true
    SheetActionRow(
        stringResource(if (pinned) Res.string.team_unpin_member else Res.string.team_pin_member),
        if (pinned) RiffetIcons.PinOff else RiffetIcons.Pin,
        onClick = { act { entries.onPin(!pinned) } },
    )
}

/** The member's removal, last in a ⋯ sheet, behind a confirmation. */
@Composable
internal fun MemberDeleteRow(entries: MemberPaneEntries, act: (() -> Unit) -> Unit, onAsk: () -> Unit) {
    PaneSheetGap()
    SheetActionRow(stringResource(Res.string.team_delete), RiffetIcons.Trash, danger = true, onClick = { act(onAsk) })
}

/** The confirmation [MemberDeleteRow] asks for. */
@Composable
internal fun MemberDeleteDialog(entries: MemberPaneEntries, open: Boolean, onDismiss: () -> Unit) {
    if (open) ConfirmDialog(
        title = stringResource(Res.string.team_delete_title, entries.member.name),
        message = stringResource(Res.string.team_delete_message),
        confirmLabel = stringResource(Res.string.team_delete),
        danger = true,
        onConfirm = { onDismiss(); entries.onDelete() },
        onDismiss = onDismiss,
    )
}

private fun sessionRunning(session: Session) =
    session.state == SessionState.RUNNING || session.state == SessionState.STARTING || session.state == SessionState.CANCELLING

/**
 * One conversation in the member's list: what it is doing, its title, and 当前 or when it last moved. In the full list
 * ([detailed]) the second line says who called it in.
 */
@Composable
private fun PaneSessionRow(store: SessionStore, entries: MemberPaneEntries, session: Session, now: Long, detailed: Boolean, onOpened: () -> Unit = {}) {
    val list by store.list.collectAsState() // compose-pitfalls: allow mounted only inside open member detail pane
    val caller = if (detailed) remember(session, list.sessions, list.projects, list.teamMembers) {
        callerMember(session, list.sessions, list.projects, list.teamMembers.orEmpty())
    } else null
    val time = relativeTimeLabel(session.lastActivityAt ?: session.createdAt, now)
    PaneRow(
        title = session.shownTitle,
        titleLines = 2,
        subtitle = caller?.let { stringResource(Res.string.team_called_by, it.name) },
        leading = {
            PaneStatusMark(when {
                sessionRunning(session) -> PaneStatus.RUNNING
                session.state == SessionState.FAILED -> PaneStatus.FAILED
                else -> PaneStatus.DONE
            })
        },
        value = if (session.id == entries.currentSessionId) stringResource(Res.string.team_session_current) else time,
    ) { onOpened(); entries.onOpenSession(session) }
}

/** The footnote under a member's last card: when it was made and when one of its conversations last moved. */
@Composable
private fun MemberFootnote(entries: MemberPaneEntries, store: SessionStore) {
    val list by store.list.collectAsState() // compose-pitfalls: allow mounted only inside open member detail pane
    val now = platformNowMillis()
    val member = entries.member
    val latest = remember(member, list.sessions) { memberSessions(member, list.sessions).maxOfOrNull { activityAt(it) } }
    val created = relativeTimeAgo(member.createdAt, now) ?: return
    val active = relativeTimeAgo(latest, now)
    PaneFootnote(if (active != null) stringResource(Res.string.details_created_active, created, active) else stringResource(Res.string.details_created, created))
}

/**
 * The panel of a member's own page, which has no conversation open: the member's head (avatar, name, 职责 on the
 * member's colour), its tiles, conversations and facts; 归档, 置顶成员 and 删除 under ⋯.
 */
@Composable
internal fun MemberPaneStandalone(entries: MemberPaneEntries, store: SessionStore, modifier: Modifier = Modifier, onClose: (() -> Unit)? = null) {
    val member = entries.member
    var moreOpen by remember(member.id) { mutableStateOf(false) }
    var deleting by remember(member.id) { mutableStateOf(false) }
    Column(modifier.fillMaxHeight().background(materialContentBackground(LocalRiffetSurfaces.current.groupedPage))) {
        PaneIdentity(
            title = member.name,
            subtitle = member.description,
            markSize = SidePaneAvatar.dp,
            mark = { MemberPaneMark(member) },
            barMark = { MemberPaneMark(member, folded = true) },
            onMore = { moreOpen = true },
            onClose = onClose,
            tint = null,
        ) {
            Spacer(Modifier.height(SidePaneTilesTop.dp))
            MemberPaneTiles(entries)
            MemberPaneSessions(entries, store)
            MemberPaneFacts(entries, store, model = null, approval = null)
            MemberFootnote(entries, store)
            PaneEnd()
        }
    }
    if (moreOpen) PaneMoreSheet(
        title = member.name,
        meta = member.description,
        mark = { MemberAvatar(member, SidePaneSheetMark.dp) },
        onDismiss = { moreOpen = false },
    ) { act ->
        SheetActionRow(stringResource(Res.string.team_archive), RiffetIcons.Archive, onClick = { act(entries.onArchive) })
        MemberSettingsRows(entries, act)
        MemberDeleteRow(entries, act) { deleting = true }
    }
    MemberDeleteDialog(entries, deleting) { deleting = false }
}
