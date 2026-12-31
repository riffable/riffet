package riffet.ui.inbox

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentMember
import riffet.contracts.Session
import riffet.contracts.SessionState
import riffet.ui.design.AvatarStatus
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.icons.RiffetIcons
import riffet.ui.page.DrawerValue
import riffet.ui.page.PaneIcon
import riffet.ui.page.PaneRow
import riffet.ui.page.PaneSection
import riffet.ui.plugins.ServerApproval
import riffet.ui.sessionlist.relativeTimeLabel
import riffet.ui.state.InboxEntry
import riffet.ui.state.InboxSnapshot
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.timeline.rememberTickingNow
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.inbox_kind_approval
import riffet_mobile.shared.generated.resources.inbox_kind_done
import riffet_mobile.shared.generated.resources.inbox_kind_interrupted
import riffet_mobile.shared.generated.resources.inbox_kind_question
import riffet_mobile.shared.generated.resources.inbox_kind_review
import riffet_mobile.shared.generated.resources.inbox_source_agent
import riffet_mobile.shared.generated.resources.inbox_source_session
import riffet_mobile.shared.generated.resources.inbox_source_wakeup
import riffet_mobile.shared.generated.resources.inbox_tab
import riffet_mobile.shared.generated.resources.session_failed
import riffet_mobile.shared.generated.resources.session_waiting_for_you

/**
 * Left-drawer inbox section placed directly below the server switcher:
 * shows a live preview of up to 4 pending items (or collapses to a single clean row when empty)
 * and opens the full Inbox page on tap.
 */
@Composable
internal fun InboxDrawerPreview(
    snapshot: InboxSnapshot,
    active: Boolean,
    onOpenInbox: () -> Unit,
    onOpenSession: (Session) -> Unit,
    onOpenSessionById: (String) -> Unit,
    onOpenApproval: (ServerApproval) -> Unit,
) {
    val colors = LocalRiffetColors.current
    val page = LocalRiffetSurfaces.current.card
    val now = rememberTickingNow(active = active, intervalMillis = 60_000L)
    val preview = remember(snapshot) { snapshot.preview(limit = 4) }
    val hasUrgentAction = remember(snapshot.actionItems) {
        snapshot.actionItems.any { it !is InboxEntry.ReviewSession }
    }

    PaneSection {
        PaneRow(
            title = stringResource(Res.string.inbox_tab),
            leading = { PaneIcon(RiffetIcons.Inbox) },
            trailing = if (snapshot.pendingCount > 0) ({
                DrawerValue(
                    text = if (snapshot.pendingCount > 99) "99+" else snapshot.pendingCount.toString(),
                    color = if (hasUrgentAction) colors.warning else colors.fg3,
                    strong = hasUrgentAction,
                )
            }) else null,
            chevron = true,
            onClick = onOpenInbox,
        )
        preview.forEach { entry ->
            DrawerInboxPreviewRow(
                entry = entry,
                now = now,
                ring = page,
                onClick = {
                    when (entry) {
                        is InboxEntry.WaitingSession -> onOpenSession(entry.entry.session)
                        is InboxEntry.ReviewSession -> onOpenSession(entry.entry.session)
                        is InboxEntry.WorkflowWaiting -> {
                            val sid = entry.item.attempt.sessionId.ifBlank { entry.item.run.sessionId.orEmpty() }
                            if (sid.isNotBlank()) onOpenSessionById(sid) else onOpenInbox()
                        }
                        is InboxEntry.FailedSession -> onOpenSession(entry.entry.session)
                        is InboxEntry.CompletedSession -> onOpenSession(entry.entry.session)
                        is InboxEntry.Approval -> onOpenApproval(entry.entry)
                        is InboxEntry.Question -> onOpenInbox()
                        is InboxEntry.Notice -> {
                            if (entry.notice.sessionId.isNotBlank()) onOpenSessionById(entry.notice.sessionId)
                            else onOpenInbox()
                        }
                    }
                },
            )
        }
    }
}

@Composable
private fun DrawerInboxPreviewRow(
    entry: InboxEntry,
    now: Long,
    ring: Color,
    onClick: () -> Unit,
) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    val timeStyle = remember(typography) { typography.caption.copy(fontFeatureSettings = "tnum") }

    val title: String
    val tag: String?
    val tagColor: Color
    val source: String
    val member: AgentMember?
    val agent: String?
    val serverId: String
    val fallbackIcon: ImageVector
    val fallbackTint: Color

    when (entry) {
        is InboxEntry.WaitingSession -> {
            title = entry.entry.session.shownTitle
            tag = stringResource(Res.string.session_waiting_for_you)
            tagColor = colors.warning
            source = entry.entry.sourceLabel
            member = entry.entry.member
            agent = entry.entry.session.agent
            serverId = entry.entry.serverId
            fallbackIcon = RiffetIcons.Message
            fallbackTint = colors.warning
        }
        is InboxEntry.Question -> {
            title = entry.sourceLabel.ifBlank { stringResource(Res.string.inbox_source_session) }
            tag = stringResource(Res.string.inbox_kind_question)
            tagColor = colors.accent
            source = entry.question.text.trim().replace('\n', ' ')
            member = entry.member
            agent = entry.agent
            serverId = ""
            fallbackIcon = RiffetIcons.MessageQuestion
            fallbackTint = colors.accent
        }
        is InboxEntry.Approval -> {
            title = entry.entry.approval.title
            tag = stringResource(Res.string.inbox_kind_approval)
            tagColor = colors.warning
            source = listOfNotNull(entry.entry.approval.pluginLabel().takeIf { it.isNotBlank() }, entry.serverName).joinToString(" · ")
            member = null
            agent = null
            serverId = entry.entry.serverId
            fallbackIcon = RiffetIcons.Shield
            fallbackTint = colors.warning
        }
        is InboxEntry.ReviewSession -> {
            title = entry.entry.session.shownTitle
            tag = stringResource(Res.string.inbox_kind_review)
            tagColor = colors.fg3
            source = entry.entry.sourceLabel
            member = entry.entry.member
            agent = entry.entry.session.agent
            serverId = entry.entry.serverId
            fallbackIcon = RiffetIcons.Check
            fallbackTint = colors.fg3
        }
        is InboxEntry.WorkflowWaiting -> {
            title = entry.item.step.title.ifBlank { entry.item.run.plan.name }
            tag = stringResource(Res.string.session_waiting_for_you)
            tagColor = colors.warning
            source = entry.item.run.plan.name
            member = null
            agent = entry.item.attempt.agent ?: entry.item.step.agent
            serverId = ""
            fallbackIcon = RiffetIcons.MessageQuestion
            fallbackTint = colors.warning
        }
        is InboxEntry.FailedSession -> {
            val isInterrupted = entry.entry.session.state == SessionState.INTERRUPTED
            title = entry.entry.session.shownTitle
            tag = stringResource(if (isInterrupted) Res.string.inbox_kind_interrupted else Res.string.session_failed)
            tagColor = if (isInterrupted) colors.warning else colors.danger
            source = entry.entry.sourceLabel
            member = entry.entry.member
            agent = entry.entry.session.agent
            serverId = entry.entry.serverId
            fallbackIcon = RiffetIcons.Message
            fallbackTint = tagColor
        }
        is InboxEntry.CompletedSession -> {
            title = entry.entry.session.shownTitle
            tag = stringResource(Res.string.inbox_kind_done)
            tagColor = colors.accent
            source = entry.entry.sourceLabel
            member = entry.entry.member
            agent = entry.entry.session.agent
            serverId = entry.entry.serverId
            fallbackIcon = RiffetIcons.Message
            fallbackTint = colors.accent
        }
        is InboxEntry.Notice -> {
            val notice = entry.notice
            val who = entry.member?.name
                ?: notice.senderName?.takeIf { it.isNotBlank() }
                ?: entry.sessionTitle?.takeIf { it.isNotBlank() }
                ?: if (notice.source == "wakeup") stringResource(Res.string.inbox_source_wakeup) else stringResource(Res.string.inbox_source_agent)
            title = who
            tag = null
            tagColor = colors.fg3
            source = notice.title?.trim()?.takeIf { it.isNotEmpty() && it != who } ?: notice.body.trim().replace('\n', ' ')
            member = entry.member
            agent = entry.agent
            serverId = ""
            fallbackIcon = if (notice.source == "wakeup") RiffetIcons.Clock else RiffetIcons.Bell
            fallbackTint = colors.accent
        }
    }

    val time = relativeTimeLabel(entry.timestamp, now)
    val detailLine = remember(tag, tagColor, source) {
        buildAnnotatedString {
            if (tag != null) {
                withStyle(SpanStyle(color = tagColor, fontWeight = FontWeight.Medium)) { append(tag) }
                if (source.isNotBlank()) append(" · ")
            }
            if (source.isNotBlank()) append(source)
        }
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = metrics.groupInset, vertical = metrics.rowPadding * 5 / 8),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
    ) {
        InboxSourceMark(
            member = member,
            agent = agent,
            avatarStatus = if (entry is InboxEntry.WaitingSession) AvatarStatus.WAITING else AvatarStatus.NONE,
            ring = ring,
            serverId = serverId,
            fallbackIcon = fallbackIcon,
            fallbackTint = fallbackTint,
            slotSize = 24.dp,
            glyphSize = 20.dp,
        )
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    text = title,
                    style = typography.bodySmall,
                    fontWeight = FontWeight.Medium,
                    color = colors.fg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (time != null) {
                    Text(text = time, style = timeStyle, color = colors.fg3, maxLines = 1)
                }
            }
            if (detailLine.isNotEmpty()) {
                Text(
                    text = detailLine,
                    style = typography.caption,
                    color = colors.fg3,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}
