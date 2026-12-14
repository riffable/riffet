package riffet.ui.app

import riffet.ui.agents.AgentGlyph
import riffet.ui.page.pageBackground
import riffet.ui.page.pageColor
import riffet.ui.page.systemBarsPadding

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import kotlinx.coroutines.CancellationException
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.NativeInteraction
import riffet.contracts.NativeInteractionKind
import riffet.contracts.NativeInteractionResultStatus
import riffet.contracts.Session
import riffet.contracts.SessionState
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.icons.Icon
import riffet.ui.icons.LiveBrandMark
import riffet.ui.icons.RiffetIcons
import riffet.ui.interaction.InteractionCard
import riffet.ui.interaction.inlineApprovalActions
import riffet.ui.plugins.shownTitle
import riffet.ui.state.SessionStore
import riffet.ui.state.canSend
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.design.Spinner
import riffet_mobile.shared.generated.resources.*

@Composable
internal fun SmallWindowHome(store: SessionStore, sessions: List<Session>, onOpenSession: (Session) -> Unit) {
    val awaiting = sessions.filter { it.archivedAt == null && it.state == SessionState.WAITING }
    val running = sessions.filter {
        it.archivedAt == null && (it.state == SessionState.RUNNING || it.state == SessionState.STARTING || it.state == SessionState.CANCELLING)
    }
    val safe = systemBarsPadding()
    val colors = LocalRiffetColors.current
    if (awaiting.isEmpty() && running.isEmpty()) {
        Box(Modifier.fillMaxSize().pageBackground(pageColor()).padding(safe), contentAlignment = Alignment.Center) {
            LiveBrandMark(Modifier.size(LocalInterfaceStyle.current.metrics.barHeight), fg = colors.fg, accent = colors.accent)
        }
        return
    }
    val connection by store.listConnection.collectAsState()
    LazyColumn(Modifier.fillMaxSize().pageBackground(pageColor()), contentPadding = safe) {
        items(awaiting, key = { it.id }) { session ->
            SmallWindowSessionRow(session, store, connection.canSend, awaiting = true, onClick = { onOpenSession(session) })
        }
        items(running, key = { it.id }) { session ->
            SmallWindowSessionRow(session, store, connection.canSend, awaiting = false, onClick = { onOpenSession(session) })
        }
    }
}

@Composable
private fun SmallWindowSessionRow(
    session: Session, store: SessionStore, connected: Boolean, awaiting: Boolean, onClick: () -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    var pending by remember(session.id) { mutableStateOf<NativeInteraction?>(null) }
    LaunchedEffect(session.id, session.state, session.lastActivityAt, connected) {
        if (awaiting && connected) {
            pending = try {
                store.currentInteraction(session.id)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                null
            }
        }
    }
    Row(
        Modifier.fillMaxWidth().heightIn(min = if (awaiting) metrics.rowSubtitleHeight else metrics.rowHeight)
            .clickable(role = Role.Button, onClick = onClick).padding(horizontal = metrics.pageInset),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
    ) {
        AgentGlyph(session.agent ?: session.backendId?.name?.lowercase().orEmpty(), metrics.iconSize)
        Column(Modifier.weight(1f)) {
            Text(session.shownTitle, style = type.row, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (awaiting) {
                Row(horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 3)) {
                    Text(stringResource(Res.string.session_waiting_for_you), style = type.caption, color = colors.warning, fontWeight = FontWeight.Medium)
                    val detail = when (pending?.kind) {
                        NativeInteractionKind.PERMISSION -> pending?.message
                        NativeInteractionKind.CHOICE, NativeInteractionKind.QUESTION ->
                            stringResource(Res.string.timeline_interaction_need_answer)
                        else -> pending?.title
                    }
                    detail?.takeIf { it.isNotBlank() }?.let {
                        Text("· $it", style = type.caption, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        }
        val interaction = pending
        when {
            !awaiting -> Spinner(metrics.smallIconSize)
            interaction?.inlineApprovalActions() != null -> InteractionCard(
                interaction, connected,
                onRespond = { response ->
                    store.respondToInteraction(session.id, response).also { result ->
                        if (result.status == NativeInteractionResultStatus.COMPLETED) pending = result.interaction
                    }
                },
                onSync = { store.currentInteraction(session.id).also { pending = it } },
                inlineApproval = true,
            )
            else -> Icon(RiffetIcons.ChevronRight, null, Modifier.size(metrics.smallIconSize), tint = colors.fg3)
        }
    }
}
