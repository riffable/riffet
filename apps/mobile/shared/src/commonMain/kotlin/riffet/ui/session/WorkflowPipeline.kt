package riffet.ui.session

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.WorkflowAction
import riffet.contracts.WorkflowAttempt
import riffet.contracts.WorkflowAttemptStatus
import riffet.contracts.WorkflowRun
import riffet.contracts.WorkflowStatus
import riffet.contracts.WorkflowStep
import riffet.contracts.WorkflowVerdict
import riffet.contracts.workflowStages
import riffet.shared.AppLog
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.shared.sessionWorkflows
import riffet.shared.workflowAction
import riffet.ui.agents.AgentGlyph
import riffet.ui.design.ChipButton
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetProgressIndicator
import riffet.ui.design.RiffetTextButton
import riffet.ui.design.RiffetTextField
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.PickerPage
import riffet.ui.page.PaneRow
import riffet.ui.pickers.SheetInset
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.timeline.formatElapsed
import riffet.ui.timeline.instantMillis
import riffet.ui.timeline.platformNowMillis
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.wf_action_pause
import riffet_mobile.shared.generated.resources.wf_action_resume
import riffet_mobile.shared.generated.resources.wf_action_retry
import riffet_mobile.shared.generated.resources.wf_action_stop
import riffet_mobile.shared.generated.resources.wf_decision_note_hint
import riffet_mobile.shared.generated.resources.wf_owner_step
import riffet_mobile.shared.generated.resources.wf_action_rework
import riffet_mobile.shared.generated.resources.wf_deliveries
import riffet_mobile.shared.generated.resources.wf_delivery_failed
import riffet_mobile.shared.generated.resources.wf_runs
import riffet_mobile.shared.generated.resources.wf_stage_label
import riffet_mobile.shared.generated.resources.wf_status_cancelled
import riffet_mobile.shared.generated.resources.wf_status_completed
import riffet_mobile.shared.generated.resources.wf_status_failed
import riffet_mobile.shared.generated.resources.wf_status_paused
import riffet_mobile.shared.generated.resources.wf_status_running
import riffet_mobile.shared.generated.resources.wf_status_waiting
import riffet_mobile.shared.generated.resources.wf_verdict_fail
import riffet_mobile.shared.generated.resources.wf_verdict_pass
import riffet_mobile.shared.generated.resources.wf_verdict_unclear

/** Holds workflows attached to one open session and executes run/step actions safely. */
@Stable
internal class WorkflowSessionState(
    val api: RiffetApi,
    private val sessionId: String,
    private val scope: CoroutineScope,
) {
    var runs by mutableStateOf<List<WorkflowRun>>(emptyList())
        private set
    var busyRunIds by mutableStateOf<Set<String>>(emptySet())
        private set
    var errors by mutableStateOf<Map<String, String>>(emptyMap())
        private set

    val activeRun: WorkflowRun?
        get() = runs.firstOrNull { it.status.isActive || it.status == WorkflowStatus.PAUSED } ?: runs.firstOrNull()

    suspend fun refresh(): Boolean {
        try {
            // A poll sent before an action must not restore a resolved decision.
            val held = runs
            val response = api.sessionWorkflows(sessionId)
            if (runs === held && busyRunIds.isEmpty()) runs = response.runs
            return true
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (http: RiffetHttpException) {
            if (http.status == 404) {
                runs = emptyList()
                return false
            }
            AppLog.log("workflow", "sessionWorkflows failed: ${http.message}")
            return true
        } catch (failure: Throwable) {
            AppLog.log("workflow", "sessionWorkflows failed: ${failure.message}")
            return true
        }
    }

    fun perform(run: WorkflowRun, action: WorkflowAction) {
        if (run.id in busyRunIds || runs.none { it === run }) return
        busyRunIds = busyRunIds + run.id
        errors = errors - run.id
        scope.launch {
            try {
                val updated = api.workflowAction(run.projectId, run.id, action)
                runs = runs.map { if (it.id == updated.id) updated else it }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Throwable) {
                errors = errors + (run.id to (failure.message ?: "Action failed"))
                AppLog.log("workflow", "workflowAction failed: ${failure.message}")
            } finally {
                busyRunIds = busyRunIds - run.id
            }
        }
    }
}

@Composable
internal fun rememberWorkflowSessionState(
    api: RiffetApi?,
    sessionId: String,
    connected: Boolean,
    scope: CoroutineScope,
): WorkflowSessionState? {
    val state = remember(api, sessionId) {
        if (api != null) WorkflowSessionState(api, sessionId, scope) else null
    }
    riffet.ui.theme.InteractiveWorkEffect(state, enabled = state != null && connected) {
        val currentState = state ?: return@InteractiveWorkEffect
        while (true) {
            if (!currentState.refresh()) break
            val hasActive = currentState.runs.any { it.status.isActive }
            delay(if (hasActive) 3_000L else 15_000L)
        }
    }
    return state
}

@Composable
private fun workflowStatusLabel(status: WorkflowStatus): String = when (status) {
    WorkflowStatus.RUNNING -> stringResource(Res.string.wf_status_running)
    WorkflowStatus.PAUSED -> stringResource(Res.string.wf_status_paused)
    WorkflowStatus.WAITING -> stringResource(Res.string.wf_status_waiting)
    WorkflowStatus.COMPLETED -> stringResource(Res.string.wf_status_completed)
    WorkflowStatus.FAILED -> stringResource(Res.string.wf_status_failed)
    WorkflowStatus.CANCELLED -> stringResource(Res.string.wf_status_cancelled)
    WorkflowStatus.UNKNOWN -> ""
}

@Composable
internal fun attemptStatusLabel(attempt: WorkflowAttempt?): String = when (attempt?.status) {
    WorkflowAttemptStatus.RUNNING -> stringResource(Res.string.wf_status_running)
    WorkflowAttemptStatus.WAITING -> stringResource(Res.string.wf_status_waiting)
    WorkflowAttemptStatus.COMPLETED -> when (attempt.verdict) {
        WorkflowVerdict.PASS -> stringResource(Res.string.wf_verdict_pass)
        WorkflowVerdict.FAIL -> stringResource(Res.string.wf_verdict_fail)
        WorkflowVerdict.UNCLEAR -> stringResource(Res.string.wf_verdict_unclear)
        else -> stringResource(Res.string.wf_status_completed)
    }
    WorkflowAttemptStatus.FAILED -> stringResource(Res.string.wf_status_failed)
    WorkflowAttemptStatus.CANCELLED -> stringResource(Res.string.wf_status_cancelled)
    WorkflowAttemptStatus.SKIPPED -> "—"
    WorkflowAttemptStatus.UNKNOWN, null -> ""
}

private fun workflowElapsedText(run: WorkflowRun): String? {
    val start = instantMillis(run.createdAt) ?: return null
    val end = if (run.status.isTerminal) instantMillis(run.updatedAt) else platformNowMillis()
    val seconds = (((end ?: platformNowMillis()) - start) / 1_000L).coerceAtLeast(0L)
    return if (seconds > 0) formatElapsed(seconds) else null
}

/**
 * Compact inline session card summarizing an active or recent workflow run. Tapping opens the
 * mobile-ergonomic Stage-Grouped Vertical Pipeline sheet ([WorkflowRunSheet]).
 */
@Composable
internal fun WorkflowRunCard(
    run: WorkflowRun,
    onOpen: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    val total = run.plan.steps.size.coerceAtLeast(1)
    val completed = remember(run) {
        run.plan.steps.count { step ->
            val st = run.latestAttempt(step.id)?.status
            st == WorkflowAttemptStatus.COMPLETED || st == WorkflowAttemptStatus.SKIPPED
        }
    }
    val waitingCount = run.waitingHumanSteps.size
    val statusColor = when (run.status) {
        WorkflowStatus.WAITING -> colors.warning
        WorkflowStatus.FAILED -> colors.danger
        WorkflowStatus.RUNNING -> colors.accent
        else -> colors.fg3
    }
    val statusText = workflowStatusLabel(run.status)
    val elapsed = remember(run.createdAt, run.updatedAt, run.status) { workflowElapsedText(run) }
    val shape = RoundedCornerShape(metrics.groupRadius)

    Row(
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = metrics.buttonHeight)
            .clip(shape)
            .background(colors.bgMuted)
            .then(if (waitingCount > 0) Modifier.border(metrics.hairlineWidth / 2, colors.warning.copy(alpha = 0.45f), shape) else Modifier)
            .clickable(role = Role.Button, onClick = onOpen)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (run.status == WorkflowStatus.RUNNING) {
            RiffetProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
        } else {
            Icon(RiffetIcons.Layers, contentDescription = null, modifier = Modifier.size(16.dp), tint = statusColor)
        }
        Text(
            text = run.plan.name.ifBlank { stringResource(Res.string.wf_runs) },
            style = type.bodySmall.copy(fontWeight = FontWeight.Medium),
            color = colors.fg,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Text(
            text = "$completed/$total",
            style = type.caption.copy(fontFeatureSettings = "tnum"),
            color = colors.fg3,
            maxLines = 1,
        )
        if (waitingCount > 0) {
            Box(
                modifier = Modifier
                    .clip(CircleShape)
                    .background(colors.warning.copy(alpha = 0.14f))
                    .padding(horizontal = 8.dp, vertical = 2.dp),
            ) {
                Text(
                    text = stringResource(Res.string.wf_status_waiting),
                    style = type.caption.copy(fontWeight = FontWeight.Medium),
                    color = colors.warning,
                    maxLines = 1,
                )
            }
        } else {
            val meta = listOfNotNull(statusText.takeIf { it.isNotEmpty() }, elapsed).joinToString(" · ")
            if (meta.isNotEmpty()) {
                Text(text = meta, style = type.caption.copy(fontFeatureSettings = "tnum"), color = statusColor, maxLines = 1)
            }
        }
        Icon(RiffetIcons.ChevronRight, contentDescription = null, modifier = Modifier.size(14.dp), tint = colors.fg3)
    }
}

/**
 * Full-height mobile sheet rendering a workflow run as a **Stage-Grouped Vertical Pipeline**
 * (never a 2D pan/zoom node canvas). Parallel steps are grouped cleanly inside each stage section.
 */
@Composable
internal fun WorkflowProgressPage(
    run: WorkflowRun,
    busy: Boolean,
    error: String?,
    onAction: (WorkflowAction) -> Unit,
    onOpenSession: (String) -> Unit,
    onChooseRun: (() -> Unit)?,
    onDeliveries: () -> Unit,
) {
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    val stages = remember(run.plan) { workflowStages(run.plan) }
    val total = run.plan.steps.size.coerceAtLeast(1)
    val completed = remember(run) {
        run.plan.steps.count { step ->
            val st = run.latestAttempt(step.id)?.status
            st == WorkflowAttemptStatus.COMPLETED || st == WorkflowAttemptStatus.SKIPPED
        }
    }
    val progress = (completed.toFloat() / total.toFloat()).coerceIn(0f, 1f)
    val elapsed = remember(run.createdAt, run.updatedAt, run.status) { workflowElapsedText(run) }

    PickerPage(
        title = run.plan.name.ifBlank { stringResource(Res.string.wf_runs) },
        fullHeight = true,
    ) {
        Column(modifier = Modifier.weight(1f).fillMaxWidth()) {
            // Compact summary header + run-level controls
            Column(
                modifier = Modifier.fillMaxWidth().padding(horizontal = SheetInset, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth().heightIn(min = metrics.chipHeight),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    val statusText = workflowStatusLabel(run.status)
                    val summary = listOfNotNull(
                        statusText.takeIf { it.isNotEmpty() },
                        "$completed/$total",
                        elapsed,
                    ).joinToString(" · ")
                    Text(
                        text = summary,
                        style = type.caption.copy(fontFeatureSettings = "tnum"),
                        color = if (run.status == WorkflowStatus.WAITING) colors.warning else colors.fg2,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        if (run.status == WorkflowStatus.RUNNING) {
                            ChipButton(
                                label = stringResource(Res.string.wf_action_pause),
                                active = false,
                                trailingIcon = null,
                                onClick = { onAction(WorkflowAction.Pause) },
                                enabled = !busy,
                            )
                        } else if (run.status == WorkflowStatus.PAUSED) {
                            ChipButton(
                                label = stringResource(Res.string.wf_action_resume),
                                active = true,
                                trailingIcon = null,
                                onClick = { onAction(WorkflowAction.Resume) },
                                enabled = !busy,
                            )
                        }
                        if (!run.status.isTerminal) {
                            ChipButton(
                                label = stringResource(Res.string.wf_action_stop),
                                active = false,
                                trailingIcon = null,
                                onClick = { onAction(WorkflowAction.Cancel) },
                                enabled = !busy,
                            )
                        }
                    }
                }
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(4.dp)
                        .clip(CircleShape)
                        .background(colors.bgActive),
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth(progress)
                            .height(4.dp)
                            .clip(CircleShape)
                            .background(if (run.status == WorkflowStatus.FAILED) colors.danger else colors.accent),
                    )
                }
                if (!error.isNullOrBlank()) {
                    Text(text = error, style = type.caption, color = colors.danger)
                }
            }
            HorizontalDivider(color = colors.lineSoft, thickness = 0.5.dp)

            LazyColumn(
                modifier = Modifier.weight(1f).fillMaxWidth(),
                contentPadding = androidx.compose.foundation.layout.PaddingValues(
                    horizontal = SheetInset,
                    vertical = 12.dp,
                ),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                if (onChooseRun != null || run.attempts.any { it.delivery != null }) item {
                    Column {
                        if (onChooseRun != null) PaneRow(
                            title = stringResource(Res.string.wf_runs), value = run.id.take(8), onClick = onChooseRun,
                        )
                        if (run.attempts.any { it.delivery != null }) PaneRow(
                            title = stringResource(Res.string.wf_deliveries), chevron = true, onClick = onDeliveries,
                        )
                    }
                }
                itemsIndexed(stages, key = { idx, _ -> "stage-$idx" }) { stageIndex, stageSteps ->
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(
                            text = stringResource(Res.string.wf_stage_label, stageIndex + 1),
                            style = type.caption.copy(fontWeight = FontWeight.Medium),
                            color = colors.fg3,
                        )
                        stageSteps.forEach { step ->
                            WorkflowStepCard(
                                step = step,
                                run = run,
                                busy = busy,
                                onAction = onAction,
                                onOpenSession = onOpenSession,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun WorkflowStepCard(
    step: WorkflowStep,
    run: WorkflowRun,
    busy: Boolean,
    onAction: (WorkflowAction) -> Unit,
    onOpenSession: (String) -> Unit,
) {
    val colors = LocalRiffetColors.current
    val motion = LocalRiffetMotion.current
    val type = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    val attempt = run.latestAttempt(step.id)?.takeIf { it.supersededAt == null }
    val status = attempt?.status ?: WorkflowAttemptStatus.UNKNOWN
    val needsDecision = step.isOwnerDecision && status == WorkflowAttemptStatus.WAITING &&
        (run.status.isActive || run.status == WorkflowStatus.PAUSED)
    val sessionId = attempt?.let { it.sessionId.ifBlank { it.sourceSessionId } }?.takeIf { it.isNotBlank() && !step.isOwnerDecision }
    val statusColor: Color = when {
        status == WorkflowAttemptStatus.WAITING || attempt?.inputRequired == true -> colors.warning
        status == WorkflowAttemptStatus.FAILED -> colors.danger
        status == WorkflowAttemptStatus.RUNNING -> colors.accent
        status == WorkflowAttemptStatus.COMPLETED -> colors.fg2
        else -> colors.fg3
    }
    var decisionNote by remember(attempt?.id) { mutableStateOf("") }
    val shape = RoundedCornerShape(metrics.groupRadius)

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.bgMuted)
            .then(if (needsDecision) Modifier.border(metrics.hairlineWidth / 2, colors.warning.copy(alpha = 0.55f), shape) else Modifier)
            .clickable(enabled = sessionId != null, role = Role.Button) {
                sessionId?.let(onOpenSession)
            }
            .padding(12.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            when {
                status == WorkflowAttemptStatus.RUNNING -> RiffetProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                step.isOwnerDecision -> Icon(RiffetIcons.User, contentDescription = null, modifier = Modifier.size(16.dp), tint = statusColor)
                attempt?.agent != null || step.agent != null -> AgentGlyph(attempt?.agent ?: step.agent, size = 16.dp)
                else -> Icon(RiffetIcons.Bot, contentDescription = null, modifier = Modifier.size(16.dp), tint = statusColor)
            }
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(
                    text = step.title.ifBlank { step.id },
                    style = type.bodySmall.copy(fontWeight = FontWeight.Medium),
                    color = colors.fg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val actor = if (step.isOwnerDecision) {
                    if (needsDecision) stringResource(Res.string.wf_owner_step) else ""
                } else {
                    listOfNotNull(attempt?.agent ?: step.agent, attempt?.model ?: step.model).joinToString(" · ")
                }
                if (actor.isNotEmpty()) {
                    Text(text = actor, style = type.caption, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            val label = attemptStatusLabel(attempt)
            if (label.isNotEmpty()) {
                Text(text = label, style = type.caption, color = statusColor)
            }
            if (sessionId != null) {
                Icon(RiffetIcons.ChevronRight, contentDescription = null, modifier = Modifier.size(14.dp), tint = colors.fg3)
            }
        }

        val stepGap = metrics.controlInset * 2 / 3
        if (!attempt?.error.isNullOrBlank()) {
            Text(
                text = attempt?.error.orEmpty(),
                style = type.caption,
                color = colors.danger,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(top = stepGap),
            )
        } else if (!attempt?.reportedSummary.isNullOrBlank()) {
            Text(
                text = attempt?.reportedSummary.orEmpty(),
                style = type.caption,
                color = colors.fg2,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(top = stepGap),
            )
        }

        if (attempt?.deliveryError != null) {
            Text(stringResource(Res.string.wf_delivery_failed), style = type.caption, color = colors.danger)
        }
        if (needsDecision && attempt != null) {
            Column(
                modifier = Modifier.fillMaxWidth().padding(top = stepGap),
                verticalArrangement = Arrangement.spacedBy(stepGap),
            ) {
                RiffetTextField(
                    value = decisionNote,
                    onValueChange = { decisionNote = it },
                    placeholder = stringResource(Res.string.wf_decision_note_hint),
                    modifier = Modifier.fillMaxWidth(),
                    singleLine = true,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(stepGap),
                ) {
                    val note = decisionNote.trim().takeIf { it.isNotEmpty() }
                    ChipButton(
                        label = stringResource(Res.string.wf_verdict_pass),
                        active = true,
                        trailingIcon = null,
                        onClick = { onAction(WorkflowAction.Decide(step.id, attempt.id, WorkflowVerdict.PASS, note)) },
                        enabled = !busy,
                        modifier = Modifier.weight(1f),
                    )
                    ChipButton(
                        label = stringResource(if (run.canRequestRework(step, attempt)) Res.string.wf_action_rework else Res.string.wf_verdict_fail),
                        active = false,
                        trailingIcon = null,
                        onClick = { onAction(WorkflowAction.Decide(step.id, attempt.id, WorkflowVerdict.FAIL, note)) },
                        enabled = !busy,
                        modifier = Modifier.weight(1f),
                    )
                    ChipButton(
                        label = stringResource(Res.string.wf_verdict_unclear),
                        active = false,
                        trailingIcon = null,
                        onClick = { onAction(WorkflowAction.Decide(step.id, attempt.id, WorkflowVerdict.UNCLEAR, note)) },
                        enabled = !busy,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
        val showStepAction = !needsDecision && attempt != null &&
            (status == WorkflowAttemptStatus.FAILED || status == WorkflowAttemptStatus.CANCELLED || status == WorkflowAttemptStatus.RUNNING)
        // Freeze the last visible action kind so collapsing out after RUNNING→COMPLETED never flashes "Retry".
        val lastStop = remember(attempt?.id) { booleanArrayOf(status == WorkflowAttemptStatus.RUNNING) }
        if (showStepAction) lastStop[0] = status == WorkflowAttemptStatus.RUNNING
        val stopAction = lastStop[0]
        AnimatedVisibility(visible = showStepAction, enter = motion.expandIn(), exit = motion.collapseOut()) {
            val activeAttempt = attempt ?: return@AnimatedVisibility
            Row(
                modifier = Modifier.fillMaxWidth().padding(top = stepGap),
                horizontalArrangement = Arrangement.End,
            ) {
                if (stopAction) {
                    RiffetTextButton(
                        onClick = { onAction(WorkflowAction.Stop(step.id, activeAttempt.id)) },
                        enabled = !busy && status == WorkflowAttemptStatus.RUNNING,
                    ) {
                        Text(stringResource(Res.string.wf_action_stop), style = type.caption)
                    }
                } else {
                    RiffetTextButton(
                        onClick = { onAction(WorkflowAction.Retry(step.id, activeAttempt.id)) },
                        enabled = !busy && (status == WorkflowAttemptStatus.FAILED || status == WorkflowAttemptStatus.CANCELLED),
                    ) {
                        Text(stringResource(Res.string.wf_action_retry), style = type.caption)
                    }
                }
            }
        }
    }
}
