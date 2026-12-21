package riffet.ui.timeline

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import riffet.shared.AppLog
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.shared.agentCalls
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentCall
import riffet.contracts.AgentMember
import riffet.core.TimelineItem
import riffet.ui.agents.AgentGlyph
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetProgressIndicator
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.team.MemberAvatar
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.call_card_cancelled
import riffet_mobile.shared.generated.resources.call_card_failed
import riffet_mobile.shared.generated.resources.call_card_replied
import riffet_mobile.shared.generated.resources.call_card_waiting

/** Live `agent_call` records scoped to the currently open caller session. */
internal val LocalAgentCalls = compositionLocalOf<List<AgentCall>> { emptyList() }

/** Team members visible to the current session, used to resolve avatars inside call cards. */
internal val LocalCallTeamMembers = compositionLocalOf<List<AgentMember>> { emptyList() }

/** Opens a callee session from an inline `agent_call` / terminal `agent_wait` card. */
internal val LocalOpenAgentCall = compositionLocalOf<((String) -> Unit)?> { null }

/** Polls `GET /api/sessions/:id/calls` with ETag while [connected] is true for live inline call cards. */
@Composable
internal fun rememberSessionAgentCalls(
    api: RiffetApi?,
    sessionId: String,
    connected: Boolean,
): List<AgentCall> {
    var calls by remember(api, sessionId) { mutableStateOf<List<AgentCall>>(emptyList()) }
    riffet.ui.theme.InteractiveWorkEffect(api, sessionId, enabled = api != null && connected) {
        val currentApi = api ?: return@InteractiveWorkEffect
        var etag: String? = null
        while (true) {
            try {
                val result = currentApi.agentCalls(sessionId, etag)
                etag = result.etag
                result.calls?.let { next -> if (next != calls) calls = next }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (http: RiffetHttpException) {
                if (http.status == 404) return@InteractiveWorkEffect
                AppLog.log("calls", "agentCalls failed: ${http.message}")
            } catch (failure: Throwable) {
                AppLog.log("calls", "agentCalls failed: ${failure.message}")
            }
            val hasWorking = calls.any { it.isWorking }
            delay(if (hasWorking) 2_500L else 15_000L)
        }
    }
    return calls
}

/**
 * Dedicated compact call card rendered directly inside the transcript for `agent_call` and
 * terminal `agent_wait` items (matching Web/macOS/iOS).
 */
@Composable
internal fun AgentCallCard(
    item: TimelineItem.Tool,
    stale: Boolean,
    modifier: Modifier = Modifier,
) {
    val calls = LocalAgentCalls.current
    val members = LocalCallTeamMembers.current
    val onOpenCall = LocalOpenAgentCall.current
    val projection = remember(item, calls, stale) {
        projectAgentCallRow(item, calls, stale)
    } ?: return

    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    val member = remember(projection.memberId, members) {
        projection.memberId?.let { id -> members.firstOrNull { it.id == id } }
    }
    val actorName = member?.name
        ?: projection.memberName
        ?: projection.backendId
        ?: projection.outputAgentLabel
        ?: "Agent"
    val detailLine = remember(actorName, projection.model) {
        listOfNotNull(
            actorName.takeIf { it.isNotBlank() },
            projection.model?.trim()?.takeIf { it.isNotEmpty() },
        ).joinToString(" · ")
    }
    val isWorking = projection.state == "working"
    val isWaiting = projection.state == "input-required"
    val isFailed = projection.state == "failed"
    val isCancelled = projection.state == "cancelled"
    val callId = projection.callId
    val canOpen = callId != null && onOpenCall != null
    val hasPreview = !projection.answerPreview.isNullOrBlank()
    var previewOpen by rememberSaveable(item.key) { mutableStateOf(false) }

    val statusText = when {
        isWaiting -> stringResource(Res.string.call_card_waiting)
        isFailed -> stringResource(Res.string.call_card_failed)
        isCancelled -> stringResource(Res.string.call_card_cancelled)
        projection.kind == "wait" && projection.state == "completed" -> stringResource(Res.string.call_card_replied)
        else -> null
    }
    val liveLine = projection.latest?.trim()?.takeIf { it.isNotEmpty() }
    val hasDetails = detailLine.isNotEmpty() || (isWorking && liveLine != null) || hasPreview
    val shape = RoundedCornerShape(metrics.rowRadius)

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.bgMuted)
            .then(if (isWaiting) Modifier.border(1.dp, colors.warning.copy(alpha = 0.45f), shape) else Modifier)
            .clickable(enabled = canOpen || hasDetails, role = Role.Button) {
                if (callId != null && onOpenCall != null) onOpenCall(callId) else if (hasDetails) previewOpen = !previewOpen
            }
            .padding(horizontal = 10.dp, vertical = 7.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            when {
                isWorking -> RiffetProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                member != null -> MemberAvatar(member, size = 18.dp)
                projection.backendId != null -> AgentGlyph(projection.backendId, size = 16.dp)
                else -> Icon(
                    RiffetIcons.Bot,
                    contentDescription = null,
                    modifier = Modifier.size(16.dp),
                    tint = if (isFailed) colors.danger else colors.fg3,
                )
            }

            Text(
                text = projection.title,
                style = type.bodySmall.copy(fontWeight = FontWeight.Medium),
                color = colors.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )

            if (statusText != null) {
                if (isWaiting) {
                    Box(
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(colors.warning.copy(alpha = 0.14f))
                            .border(1.dp, colors.warning.copy(alpha = 0.45f), CircleShape)
                            .padding(horizontal = 7.dp, vertical = 1.dp),
                    ) {
                        Text(
                            text = statusText,
                            style = type.caption.copy(fontWeight = FontWeight.Medium),
                            color = colors.warning,
                            maxLines = 1,
                        )
                    }
                } else {
                    Text(
                        text = statusText,
                        style = type.caption,
                        color = if (isFailed) colors.danger else colors.fg3,
                        maxLines = 1,
                    )
                }
            }

            if (hasDetails) {
                Box(
                    modifier = Modifier
                        .size(24.dp)
                        .clip(CircleShape)
                        .clickable(role = Role.Button) { previewOpen = !previewOpen },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        RiffetIcons.ChevronDown,
                        contentDescription = null,
                        modifier = Modifier
                            .size(14.dp)
                            .graphicsLayer { rotationZ = if (previewOpen) 180f else 0f },
                        tint = colors.fg3,
                    )
                }
            }

            if (canOpen) {
                Icon(
                    RiffetIcons.ChevronRight,
                    contentDescription = null,
                    modifier = Modifier.size(14.dp),
                    tint = colors.fg3,
                )
            }
        }

        AnimatedVisibility(visible = previewOpen && hasDetails) {
            Column(
                modifier = Modifier.padding(start = 24.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                if (detailLine.isNotEmpty()) {
                    Text(
                        text = detailLine,
                        style = type.caption,
                        color = colors.fg3,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (isWorking && liveLine != null) {
                    Text(
                        text = liveLine,
                        style = type.caption,
                        color = colors.fg2,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (hasPreview) {
                    if (detailLine.isNotEmpty() || (isWorking && liveLine != null)) {
                        HorizontalDivider(color = colors.lineSoft, thickness = 0.5.dp)
                    }
                    Text(
                        text = projection.answerPreview.orEmpty(),
                        style = type.caption,
                        color = colors.fg2,
                        maxLines = 8,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}
