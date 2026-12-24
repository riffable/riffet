package riffet.ui.timeline

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.rememberResourceEnvironment
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentMember
import riffet.core.TimelineItem
import riffet.core.isInFlight
import riffet.core.isSteer
import riffet.core.timelineItemTime
import riffet.shared.CallDelivery
import riffet.shared.PeerMessage
import riffet.shared.deliveryFilePath
import riffet.ui.agents.AgentGlyph
import riffet.ui.agents.agentName
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.state.messageRecovery
import riffet.ui.team.MemberAvatar
import riffet.ui.theme.LocalRiffetColors
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.timeline_copy_message
import riffet_mobile.shared.generated.resources.timeline_steer

/** Who answered a call delivery: the member of the called conversation; null for an Agent, which the delivery names. */
internal val LocalDeliveryMember = compositionLocalOf<((CallDelivery) -> AgentMember?)?> { null }
internal val LocalDeliveryWorktree = compositionLocalOf<((CallDelivery, String) -> String?)?> { null }

/**
 * Another conversation's Agent messaging this one (`[Riffet Session Message]` / `[Riffet 会话消息]`,
 * docs/SESSION-MESSAGES.md §4.2): the envelope is stripped, the body renders as markdown in a muted
 * bubble distinct from the owner's own, and the sender's Agent mark, session title (tapping opens
 * that session) and time sit under it — matching Web's `UserMessage` peer-sender view.
 */
@Composable
internal fun PeerMessageRow(
    item: TimelineItem.User,
    peer: PeerMessage,
    stopShown: Boolean = true,
    hasTurnOutput: Boolean = false,
) {
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    val openSession = LocalSessionReferenceOpen.current
    val senderLabel = peer.title.ifBlank { agentName(peer.backendId) }
    val badgeSize = metrics.rowPadding
    AgentDeliveredRow(
        item = item,
        body = peer.body.trimEnd(),
        senderLabel = senderLabel,
        files = LocalFileAccess.current,
        stopShown = stopShown,
        hasTurnOutput = hasTurnOutput,
        onOpenSender = if (openSession != null && peer.sessionId.isNotBlank()) ({ openSession(peer.sessionId) }) else null,
        senderMark = {
            Box(
                modifier = Modifier.size(badgeSize).clip(CircleShape).background(colors.accentSoft),
                contentAlignment = Alignment.Center,
            ) {
                AgentGlyph(peer.backendId, size = badgeSize * 0.7f, tint = colors.accent)
            }
        },
    )
}

/**
 * Another member's or Agent's answer handed back into this conversation (docs/AGENT-CALLS.md): the body as markdown
 * in a muted bubble, so it reads apart from the owner's own, and the answerer's avatar, name and time under it.
 */
@Composable
internal fun CallDeliveryRow(
    item: TimelineItem.User,
    delivery: CallDelivery,
    stopShown: Boolean = true,
    hasTurnOutput: Boolean = false,
) {
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    val answerer = LocalDeliveryMember.current?.invoke(delivery)
    val openSession = LocalSessionReferenceOpen.current
    val callerFiles = LocalFileAccess.current
    val deliveryWorktree = LocalDeliveryWorktree.current
    val files = remember(delivery, item.event.sessionId, callerFiles, deliveryWorktree) {
        if (delivery.branch == null) callerFiles else {
            val root = deliveryWorktree?.invoke(delivery, item.event.sessionId)
            callerFiles?.copy(resolve = { it }, filePath = { deliveryFilePath(it, root) })
        }
    }
    val badgeSize = metrics.rowPadding
    AgentDeliveredRow(
        item = item,
        body = delivery.body,
        senderLabel = answerer?.name ?: delivery.agentName,
        branch = delivery.branch,
        files = files,
        stopShown = stopShown,
        hasTurnOutput = hasTurnOutput,
        onOpenSender = if (openSession != null && delivery.callId.isNotBlank()) ({ openSession(delivery.callId) }) else null,
        senderMark = {
            if (answerer != null) {
                MemberAvatar(answerer, badgeSize)
            } else {
                Box(
                    modifier = Modifier.size(badgeSize).clip(CircleShape).background(colors.accentSoft),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(RiffetIcons.Bot, contentDescription = null, modifier = Modifier.size(badgeSize * 0.7f), tint = colors.accent)
                }
            }
        },
    )
}

@Composable
private fun AgentDeliveredRow(
    item: TimelineItem.User,
    body: String,
    senderLabel: String,
    files: FileAccess?,
    stopShown: Boolean,
    hasTurnOutput: Boolean,
    branch: String? = null,
    onOpenSender: (() -> Unit)? = null,
    senderMark: @Composable () -> Unit,
) {
    rememberResourceEnvironment()
    val colors = LocalRiffetColors.current
    val type = TimelineTheme.type
    val designMetrics = LocalInterfaceStyle.current.metrics
    val metaGap = designMetrics.controlInset / 3
    val time = formatDateTime(timelineItemTime(item))
    val delivery = if (item.failureShown) null else deliveryLabel(item.run, stopShown, hasTurnOutput)
    val sending = delivery != null && item.run?.let { run -> run.isInFlight() && !messageRecovery(run).needsCheck } == true

    // On the owner's side like their own messages (the prototype and the web): it arrives in the conversation as one.
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
        Column(
            Modifier.padding(start = designMetrics.rowPadding * 2)
                .clip(RoundedCornerShape(LocalInterfaceStyle.current.groupRadius))
                .background(colors.bgMuted)
                .padding(horizontal = 14.dp, vertical = 10.dp),
        ) {
            CompositionLocalProvider(LocalFileAccess provides files) {
                PlainText(
                    text = body,
                    row = MarkdownRow(item),
                    color = TimelineTheme.colors.fg,
                    style = TimelineTheme.prose.body,
                    codeStyle = TimelineTheme.prose.code,
                    streaming = false,
                )
            }
        }
        if (item.attachments.isNotEmpty()) {
            Spacer(Modifier.height(designMetrics.controlInset / 2))
            MessageAttachments(item.attachments)
        }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.End,
            modifier = Modifier.fillMaxWidth().padding(top = metaGap).heightIn(min = designMetrics.inlineControlHeight),
        ) {
            CopyTextButton(body, stringResource(Res.string.timeline_copy_message), size = designMetrics.inlineControlHeight)
            Spacer(Modifier.width(metaGap))
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(metaGap),
                modifier = Modifier
                    .weight(1f, fill = false)
                    .heightIn(min = designMetrics.inlineControlHeight)
                    .then(
                        if (onOpenSender != null) Modifier
                            .clip(RoundedCornerShape(LocalInterfaceStyle.current.controlRadius))
                            .clickable(role = Role.Button, onClick = onOpenSender)
                            .padding(horizontal = metaGap)
                        else Modifier,
                    ),
            ) {
                senderMark()
                Text(
                    text = senderLabel,
                    style = type.caption,
                    color = colors.fg2,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
            }
            if (!branch.isNullOrBlank()) {
                Text("·", style = type.caption, color = colors.fg4, modifier = Modifier.padding(horizontal = metaGap))
                Text(
                    text = branch,
                    style = type.codeSmall,
                    color = colors.fg4,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            val isSteer = item.run?.isSteer() == true
            if (isSteer || delivery != null) {
                Text("·", style = type.caption, color = colors.fg4, modifier = Modifier.padding(horizontal = metaGap))
            }
            if (isSteer) {
                Icon(RiffetIcons.Steer, stringResource(Res.string.timeline_steer), modifier = Modifier.size(designMetrics.controlInset), tint = colors.fg3)
                if (delivery != null) Spacer(Modifier.width(metaGap))
            }
            if (delivery != null) {
                Text(text = delivery, style = type.caption, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            if (time != null && !sending) {
                Text("·", style = type.caption, color = colors.fg4, modifier = Modifier.padding(horizontal = metaGap))
                Text(text = time, style = type.caption, color = colors.fg3, softWrap = false)
            }
        }
    }
}
