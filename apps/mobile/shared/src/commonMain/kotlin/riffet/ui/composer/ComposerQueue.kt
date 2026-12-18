package riffet.ui.composer

import riffet.ui.design.cardEdge
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.timeline.Chevron
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.EmphasisWeight
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import riffet.i18n.L10n
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import riffet.ui.icons.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet_mobile.shared.generated.resources.*
import riffet.contracts.Run
import riffet.contracts.SessionControlSnapshot
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.RiffetDropdownMenu
import riffet.ui.pickers.RiffetMenuSeparator
import riffet.ui.pickers.RiffetMenuItem
import riffet.ui.state.inQueue
import riffet.ui.state.queuedActions
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography

@Composable
internal fun QueueSection(
    queued: List<Run>,
    running: Boolean,
    /** Authoritative inbox actions. Null keeps the local stop/steer rules. */
    control: SessionControlSnapshot? = null,
    canSendNow: Boolean = true,
    /** An earlier message whose delivery is unconfirmed holds the queue; it is settled on that message. */
    unconfirmed: Boolean = false,
    pendingRunIds: Set<String>,
    enabled: Boolean,
    onSendNow: (Run) -> Unit,
    onSteer: ((Run) -> Unit)? = null,
    steerEnabled: Boolean = false,
    canSteerRun: (Run) -> Boolean = { true },
    onEdit: (Run) -> Unit,
    onCancel: (Run) -> Unit,
) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        if (queued.isNotEmpty()) {
            QueueDock(
                runs = queued,
                running = running,
                control = control,
                canSendNow = canSendNow,
                unconfirmed = unconfirmed,
                pendingRunIds = pendingRunIds,
                enabled = enabled,
                onSendNow = onSendNow,
                onSteer = onSteer,
                steerEnabled = steerEnabled,
                canSteerRun = canSteerRun,
                onEdit = onEdit,
                onRemove = onCancel,
            )
        }


    }
}

/**
 * The web's `QueueDock`: one card above the input. A single message is one row; several fold
 * under a "N 条排队消息" header. Each row keeps its actions as always-visible icons — 停止并发送
 * (only while a turn runs, since it interrupts it), 编辑 (back into the input) and 移出队列.
 */
@Composable
private fun QueueDock(
    runs: List<Run>,
    running: Boolean,
    /** When set, each row's buttons are that entry's `actions`. `send_now` stays hidden without it. */
    control: SessionControlSnapshot? = null,
    canSendNow: Boolean = true,
    /** An earlier message whose delivery is unconfirmed holds the queue; it is settled on that message. */
    unconfirmed: Boolean = false,
    pendingRunIds: Set<String>,
    enabled: Boolean,
    onSendNow: (Run) -> Unit,
    onSteer: ((Run) -> Unit)? = null,
    steerEnabled: Boolean = false,
    canSteerRun: (Run) -> Boolean = { true },
    onEdit: (Run) -> Unit,
    onRemove: (Run) -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val motion = LocalRiffetMotion.current
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    var open by remember { mutableStateOf(false) }
    val expandable = runs.size > 1
    val shape = RoundedCornerShape(LocalInterfaceStyle.current.groupRadius)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(LocalRiffetSurfaces.current.card)
            .cardEdge(shape)
            .padding(horizontal = 6.dp, vertical = 2.dp),
    ) {
        if (expandable) {
            val toggleLabel = if (open) stringResource(Res.string.composer_collapse) else stringResource(Res.string.composer_expand)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = metrics.buttonHeight)
                    .clip(RoundedCornerShape(LocalInterfaceStyle.current.controlRadius))
                    .clickable(role = Role.Button, onClickLabel = toggleLabel) { open = !open }
                    .semantics { stateDescription = toggleLabel }
                    .padding(horizontal = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(RiffetIcons.Message, contentDescription = null, tint = colors.fg4, modifier = Modifier.size(14.dp))
                Spacer(Modifier.width(8.dp))
                Text(
                    text = stringResource(Res.string.composer_queued_count, runs.size),
                    style = typography.subhead.copy(fontWeight = EmphasisWeight),
                    color = colors.fg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Chevron(open, size = 14.dp, tint = colors.fg4, icon = RiffetIcons.ChevronDown, openAngle = 180f)
            }
        }
        AnimatedVisibility(visible = !expandable || open, enter = motion.expandIn(), exit = motion.collapseOut()) {
            Column(Modifier.heightIn(max = 180.dp).verticalScroll(rememberScrollState())) {
                runs.forEach { run ->
                    // A send still submitting has no run on the server to act on yet.
                    val blocked = run.id in pendingRunIds || !enabled || !inQueue(run, control)
                    val actions = control?.let { queuedActions(it, run.id, run.commandId) }
                    // Without a snapshot the row still offers steer or send-now from local rules.
                    // With one, a missing action is not shown: a direct send never grows "停止并发送".
                    val fallbackSteer = onSteer != null && canSteerRun(run)
                    val showSteer = actions?.contains("steer") ?: (fallbackSteer && running && steerEnabled)
                    val canStopTurn = actions != null && control.activeTurn?.canStop == true
                    val allowSendNow = canSendNow && (if (actions != null) "send_now" in actions && canStopTurn else true)
                    val showSendNow = if (actions != null) allowSendNow else canSendNow && !showSteer
                    val showEdit = actions?.contains("edit") ?: true
                    val showCancel = actions?.contains("cancel") ?: true
                    val menuSend = showSteer && allowSendNow
                    val menuSteer = !showSteer && (actions?.contains("steer") ?: fallbackSteer)
                    val showMenu = menuSend || menuSteer || showEdit || showCancel
                    var menuOpen by remember(run.id) { mutableStateOf(false) }
                    Row(
                        modifier = Modifier.fillMaxWidth().heightIn(min = metrics.buttonHeight).padding(start = 6.dp, end = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (!expandable) {
                            Icon(RiffetIcons.Message, contentDescription = null, tint = colors.fg4, modifier = Modifier.size(14.dp))
                            Spacer(Modifier.width(8.dp))
                        }
                        Column(Modifier.weight(1f)) {
                            Text(
                                text = run.prompt,
                                style = typography.bodySmall,
                                color = colors.fg2,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            val wait = control?.blockage
                            if (wait != null && wait.reason in setOf("config_pending", "send_waiting_for_config") &&
                                (wait.target?.runId == null || wait.target?.runId == run.id)) {
                                Text(L10n.blockageQueueLabel(), style = typography.caption, color = colors.fg3)
                            }
                        }
                        riffet.ui.timeline.steerFallbackLabel(run)?.let { label ->
                            Spacer(Modifier.width(6.dp))
                            Text(text = label, style = typography.caption, color = colors.fg3, maxLines = 1)
                        }
                        Spacer(Modifier.width(4.dp))
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (showSteer && onSteer != null) {
                                IconAction(RiffetIcons.Steer, stringResource(Res.string.composer_steer_action), enabled = !blocked && (actions != null || running && steerEnabled), onClick = { onSteer(run) }, size = 32.dp)
                            } else if (showSendNow) {
                                IconAction(RiffetIcons.Send, stringResource(Res.string.composer_send_now), enabled = !blocked && (actions != null || running), onClick = { onSendNow(run) }, size = 32.dp)
                            }
                            if (showMenu) Box {
                                IconAction(RiffetIcons.Ellipsis, stringResource(Res.string.timeline_more_actions), enabled = !blocked, onClick = { menuOpen = true }, size = 32.dp)
                                RiffetDropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                                    if (menuSend) {
                                        RiffetMenuItem(
                                            text = stringResource(Res.string.composer_send_now),
                                            icon = RiffetIcons.Send,
                                            enabled = !blocked && (actions != null || running),
                                            onClick = { menuOpen = false; onSendNow(run) },
                                        )
                                    } else if (menuSteer && onSteer != null) {
                                        RiffetMenuItem(
                                            text = stringResource(Res.string.composer_steer_action),
                                            icon = RiffetIcons.Steer,
                                            enabled = !blocked && (actions != null || running && steerEnabled),
                                            onClick = { menuOpen = false; onSteer(run) },
                                        )
                                    }
                                    if (showEdit) RiffetMenuItem(
                                        text = stringResource(Res.string.composer_edit),
                                        icon = RiffetIcons.Pencil,
                                        enabled = !blocked,
                                        onClick = { menuOpen = false; onEdit(run) },
                                    )
                                    if (showCancel && (showEdit || menuSend || menuSteer && onSteer != null)) RiffetMenuSeparator()
                                    if (showCancel) RiffetMenuItem(
                                        text = stringResource(Res.string.composer_remove_queued),
                                        icon = RiffetIcons.Trash,
                                        danger = true,
                                        enabled = !blocked,
                                        onClick = { menuOpen = false; onRemove(run) },
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
        if (unconfirmed && control?.blockage == null) {
            Text(
                text = stringResource(Res.string.composer_queue_unconfirmed),
                style = typography.caption,
                color = colors.fg3,
                modifier = Modifier.padding(start = 6.dp, bottom = 4.dp),
            )
        }
    }
}
