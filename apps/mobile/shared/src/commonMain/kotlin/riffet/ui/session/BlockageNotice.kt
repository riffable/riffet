package riffet.ui.session

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import riffet.contracts.SessionBlockage
import riffet.contracts.SessionBlockageAction
import riffet.i18n.L10n
import riffet.ui.design.ConfirmDialog
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.Notice
import riffet.ui.design.NoticeActionLink
import riffet.ui.design.NoticeKind
import riffet.ui.design.floatingShadow
import org.jetbrains.compose.resources.rememberResourceEnvironment

/** One server-owned wait and its available exits, floating above the input dock. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun BlockageNotice(
    blockage: SessionBlockage,
    pending: Boolean,
    enabled: Boolean,
    onAction: (SessionBlockageAction) -> Unit,
    modifier: Modifier = Modifier,
    floating: Boolean = false,
    terminalToken: String? = null,
    onOpenTerminal: (() -> Unit)? = null,
) {
    rememberResourceEnvironment()
    val metrics = LocalInterfaceStyle.current.metrics
    val surfaces = LocalRiffetSurfaces.current
    var confirmation by remember(blockage.id) { mutableStateOf<SessionBlockageAction?>(null) }
    val offered = if (blockage.deadline != null) emptyList() else blockage.actions.filter { action ->
        action.token.isNotBlank() && L10n.blockageActionTitle(action.kind) != null && when (action.kind) {
            "end-runtime", "check-status" -> !blockage.target?.runId.isNullOrBlank()
            "open-terminal" -> onOpenTerminal != null && action.token == terminalToken
            else -> true
        }
    }.distinctBy { it.kind }
    val end = offered.firstOrNull { it.kind == "end-runtime" }
    val actions = if (end != null && offered.none { it.kind == "check-status" })
        listOf(SessionBlockageAction(kind = "check-status", token = end.token)) + offered else offered
    val cardModifier = if (floating) modifier.floatingShadow(RoundedCornerShape(metrics.groupRadius)) else modifier
    val trigger: (SessionBlockageAction) -> Unit = { action ->
        if (L10n.blockageConfirmation(action.kind) != null) confirmation = action
        else if (action.kind == "open-terminal") onOpenTerminal?.invoke()
        else onAction(action)
    }
    val singleAction = actions.singleOrNull()
    val singleLabel = singleAction?.let { L10n.blockageActionTitle(it.kind) }
    val actionEnabled = enabled && !pending
    val inlineAction = if (singleAction != null && singleLabel != null) singleAction else null
    Notice(
        message = L10n.blockageTitle(blockage),
        kind = NoticeKind.INFO,
        modifier = cardModifier,
        background = if (floating) surfaces.floating else surfaces.card,
        action = inlineAction?.let { singleLabel },
        onAction = inlineAction?.let { action -> ({ trigger(action) }) },
        actionEnabled = actionEnabled,
        actions = when {
            actions.isEmpty() || inlineAction != null -> null
            else -> {
                {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(metrics.controlInset)) {
                        actions.forEach { action ->
                            NoticeActionLink(
                                text = L10n.blockageActionTitle(action.kind).orEmpty(),
                                enabled = actionEnabled,
                                onClick = { trigger(action) },
                            )
                        }
                    }
                }
            }
        },
    )
    confirmation?.let { action ->
        ConfirmDialog(
            title = L10n.blockageConfirmationTitle(action.kind).orEmpty(),
            message = L10n.blockageConfirmation(action.kind),
            confirmLabel = L10n.blockageActionTitle(action.kind).orEmpty(),
            danger = true,
            enabled = enabled && !pending,
            onDismiss = { confirmation = null },
            onConfirm = { confirmation = null; onAction(action) },
        )
    }
}
