package riffet.ui.session

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.HandoffDraft
import riffet.contracts.LaunchTarget
import riffet.contracts.NativeBackendCatalogEntry
import riffet.contracts.Session
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.shared.backends
import riffet.shared.forkSession
import riffet.shared.handoffDraft
import riffet.shared.handoffSession
import riffet.ui.agents.AgentGlyph
import riffet.ui.composer.newClientId
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.RiffetButton
import riffet.ui.design.Spinner
import riffet.ui.design.materialContentBackground
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.pickers.AnimatedSheetNotice
import riffet.ui.pickers.OptionRow
import riffet.ui.pickers.PickerNavRow
import riffet.ui.pickers.PickerOverlay
import riffet.ui.pickers.SheetInset
import riffet.ui.pickers.modelLabel
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.fork_handoff_busy_fork
import riffet_mobile.shared.generated.resources.fork_handoff_busy_handoff
import riffet_mobile.shared.generated.resources.fork_handoff_confirm_fork
import riffet_mobile.shared.generated.resources.fork_handoff_confirm_handoff
import riffet_mobile.shared.generated.resources.fork_handoff_draft
import riffet_mobile.shared.generated.resources.fork_handoff_draft_failed
import riffet_mobile.shared.generated.resources.fork_handoff_fork_failed
import riffet_mobile.shared.generated.resources.fork_handoff_fork_title
import riffet_mobile.shared.generated.resources.fork_handoff_generate
import riffet_mobile.shared.generated.resources.fork_handoff_goal
import riffet_mobile.shared.generated.resources.fork_handoff_goal_placeholder
import riffet_mobile.shared.generated.resources.fork_handoff_handoff_done
import riffet_mobile.shared.generated.resources.fork_handoff_handoff_failed
import riffet_mobile.shared.generated.resources.fork_handoff_handoff_title
import riffet_mobile.shared.generated.resources.fork_handoff_loading_targets
import riffet_mobile.shared.generated.resources.fork_handoff_model
import riffet_mobile.shared.generated.resources.fork_handoff_model_default
import riffet_mobile.shared.generated.resources.fork_handoff_no_targets
import riffet_mobile.shared.generated.resources.fork_handoff_origin_assembled
import riffet_mobile.shared.generated.resources.fork_handoff_origin_fallback
import riffet_mobile.shared.generated.resources.fork_handoff_origin_generated
import riffet_mobile.shared.generated.resources.fork_handoff_regenerate
import riffet_mobile.shared.generated.resources.fork_handoff_targets_failed
import riffet_mobile.shared.generated.resources.fork_handoff_working_fork
import riffet_mobile.shared.generated.resources.fork_handoff_working_handoff
import riffet_mobile.shared.generated.resources.session_cancel

/** Fork = a new conversation carrying this one's history; handoff = a generated brief as the first message. */
internal enum class ForkHandoffMode { FORK, HANDOFF }

/**
 * The details pane's fork/handoff sheet, the mobile counterpart of web's HandoffDialog plus the fork target step.
 *
 * The target list is read from the owning server's catalog ([serverId], routed through
 * [RiffetApi.forServer]); the source backend stays selectable. Handoff drafts are generated on the server and
 * previewed here for editing before the new conversation opens.
 */
@Composable
internal fun ForkHandoffSheet(
    api: RiffetApi?,
    serverId: String?,
    session: Session,
    mode: ForkHandoffMode,
    /** A turn in flight keeps changing what the brief describes; the server refuses the launch too. */
    working: Boolean,
    onDismiss: () -> Unit,
    /** The created conversation; the host opens it with the same route as a called session. */
    onLaunched: (Session) -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val snackbar = LocalRiffetSnackbar.current
    val scope = rememberCoroutineScope()
    val routedApi = remember(api, serverId) { api?.forServer(serverId) }

    var backends by remember { mutableStateOf<List<NativeBackendCatalogEntry>?>(null) }
    var loadError by remember { mutableStateOf<String?>(null) }
    var targetId by remember(session.id) { mutableStateOf<String?>(null) }
    // Keyed by target so a model chosen for one Agent never rides into another.
    var model by remember(session.id, targetId) { mutableStateOf<String?>(null) }
    var goal by remember(session.id) { mutableStateOf("") }
    var draft by remember(session.id) { mutableStateOf<HandoffDraft?>(null) }
    var draftText by remember(session.id) { mutableStateOf("") }
    var generating by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var modelPickerOpen by remember { mutableStateOf(false) }
    var generateJob by remember { mutableStateOf<Job?>(null) }
    // Guards the loading flag: a cancelled older generation must not clear the newer one's spinner.
    var generationSeq by remember { mutableStateOf(0) }
    // Each opening is a fresh composition, so the idempotency pair is born here and never reused.
    val clientSessionId = remember(session.id) { newClientId() }
    val commandId = remember(session.id) { newClientId() }

    val title = when (mode) {
        ForkHandoffMode.FORK -> stringResource(Res.string.fork_handoff_fork_title)
        ForkHandoffMode.HANDOFF -> stringResource(Res.string.fork_handoff_handoff_title)
    }
    val sourceLabel = riffet.ui.agents.agentName(session.agent, serverId.orEmpty())
    val workingHint = when (mode) {
        ForkHandoffMode.FORK -> stringResource(Res.string.fork_handoff_working_fork, sourceLabel)
        ForkHandoffMode.HANDOFF -> stringResource(Res.string.fork_handoff_working_handoff, sourceLabel)
    }
    val busyHint = when (mode) {
        ForkHandoffMode.FORK -> stringResource(Res.string.fork_handoff_busy_fork)
        ForkHandoffMode.HANDOFF -> stringResource(Res.string.fork_handoff_busy_handoff)
    }
    val draftFailed = stringResource(Res.string.fork_handoff_draft_failed)
    val targetsFailed = stringResource(Res.string.fork_handoff_targets_failed)
    val loadingTargets = stringResource(Res.string.fork_handoff_loading_targets)
    val launchFailed = when (mode) {
        ForkHandoffMode.FORK -> stringResource(Res.string.fork_handoff_fork_failed)
        ForkHandoffMode.HANDOFF -> stringResource(Res.string.fork_handoff_handoff_failed)
    }

    LaunchedEffect(routedApi, session.id) {
        val target = routedApi
        if (target == null) {
            loadError = null
            backends = emptyList()
            return@LaunchedEffect
        }
        try {
            backends = target.backends()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Throwable) {
            loadError = failure.message?.takeIf { it.isNotBlank() } ?: targetsFailed
        }
    }

    val sourceBackend = session.agent ?: "cursor"
    LaunchedEffect(backends) {
        if (targetId != null) return@LaunchedEffect
        val list = backends ?: return@LaunchedEffect
        val available = list.filter { it.available }
        // Handoff defaults to another Agent (switching is the usual reason); fork inherits the source.
        val preferred = when (mode) {
            ForkHandoffMode.HANDOFF -> available.firstOrNull { it.agent != sourceBackend } ?: available.firstOrNull()
            ForkHandoffMode.FORK -> available.firstOrNull { it.agent == sourceBackend } ?: available.firstOrNull()
        }
        targetId = preferred?.agent
    }

    val targetEntry = backends?.firstOrNull { it.agent == targetId }

    fun launchTarget(entry: NativeBackendCatalogEntry): LaunchTarget {
        val source = session.takeIf { entry.agent == sourceBackend }
        return LaunchTarget(
            backendId = entry.backendId, agentId = entry.agentId,
            backendProfileId = source?.backendProfileId, model = model ?: source?.model,
            mode = source?.mode, approval = source?.approval,
        )
    }

    val targetReady = targetEntry?.available == true
    // Resolved in composition: the success toast is shown after the launch coroutine returns.
    val handoffDoneMessage = targetEntry?.label?.takeIf { it.isNotBlank() }?.let { label ->
        stringResource(Res.string.fork_handoff_handoff_done, label)
    }
    val hasDraft = draft != null
    // Generation can always be (re)started: a newer call cancels the older one, as on web.
    val canGenerate = mode == ForkHandoffMode.HANDOFF && targetReady && !busy && !working
    val canSubmit = targetReady && !generating && !busy && !working &&
        (mode == ForkHandoffMode.FORK || (hasDraft && draftText.isNotBlank()))

    fun failureMessage(failure: Throwable, fallback: String): String =
        if (failure is RiffetHttpException && failure.code == "SESSION_BUSY") busyHint
        else failure.message?.takeIf { it.isNotBlank() } ?: fallback

    fun generateDraft() {
        val target = targetEntry ?: return
        if (!canGenerate || routedApi == null) return
        generateJob?.cancel()
        val seq = ++generationSeq
        error = null
        generating = true
        generateJob = scope.launch {
            try {
                val result = routedApi.handoffDraft(
                    sessionId = session.id,
                    target = launchTarget(target),
                    goal = goal.trim().ifEmpty { null },
                )
                if (generationSeq == seq) {
                    draft = result
                    draftText = result.text
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Throwable) {
                if (generationSeq == seq) error = failureMessage(failure, draftFailed)
            } finally {
                if (generationSeq == seq) generating = false
            }
        }
    }

    fun launch() {
        val target = targetEntry ?: return
        if (!canSubmit || routedApi == null) return
        error = null
        busy = true
        scope.launch {
            try {
                if (mode == ForkHandoffMode.HANDOFF) {
                    val result = routedApi.handoffSession(
                        sessionId = session.id,
                        clientSessionId = clientSessionId,
                        commandId = commandId,
                        target = launchTarget(target),
                        text = draftText.trim(),
                    )
                    handoffDoneMessage?.let { snackbar?.show(it) }
                    onDismiss()
                    onLaunched(result.session)
                } else {
                    val result = routedApi.forkSession(
                        sessionId = session.id,
                        clientSessionId = clientSessionId,
                        commandId = commandId,
                        // Omit an unchanged target so the server can inherit the native session's profile.
                        target = if (target.agent == sourceBackend && model == null) null else launchTarget(target),
                    )
                    onDismiss()
                    onLaunched(result.session)
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Throwable) {
                error = failureMessage(failure, launchFailed)
                busy = false
            }
        }
    }

    val surfaces = LocalRiffetSurfaces.current
    val fieldShape = RoundedCornerShape(metrics.groupRadius)
    val isHandoff = mode == ForkHandoffMode.HANDOFF
    PickerOverlay(
        title = title,
        // A draft generation is cancelled with the sheet; only a launch in flight must not be abandoned.
        onDismiss = { if (!busy) onDismiss() },
        fullHeight = isHandoff,
    ) {
        Column(Modifier.weight(1f, fill = isHandoff).verticalScroll(rememberScrollState())) {
            // Target Agent: rows rather than a dropdown, so every choice stays visible with why it cannot be picked.
            val catalog = backends
            when {
                catalog == null -> Row(
                    Modifier.fillMaxWidth().padding(horizontal = SheetInset, vertical = metrics.controlInset * 2),
                    horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Spinner(metrics.smallIconSize)
                    Text(loadingTargets, style = typography.body, color = colors.fg3)
                }
                catalog.isEmpty() -> Text(
                    stringResource(Res.string.fork_handoff_no_targets),
                    style = typography.body,
                    color = colors.fg3,
                    modifier = Modifier.padding(horizontal = SheetInset, vertical = metrics.controlInset),
                )
                else -> Column(Modifier.fillMaxWidth().selectableGroup()) {
                    catalog.forEach { entry ->
                        val selected = entry.agent == targetId
                        OptionRow(
                            label = entry.label,
                            selected = selected,
                            leading = {
                                AgentGlyph(entry.agent, 20.dp, serverId = serverId.orEmpty())
                            },
                            disabledReason = if (!entry.available) entry.reason.orEmpty() else null,
                            onClick = {
                                if (!busy && !generating) {
                                    targetId = entry.agent
                                    error = null
                                }
                            },
                        )
                    }
                }
            }
            loadError?.let {
                Text(
                    it, style = typography.caption, color = colors.danger,
                    modifier = Modifier.padding(horizontal = SheetInset, vertical = metrics.controlInset / 2),
                )
            }

            if (targetEntry != null && targetEntry.models.isNotEmpty()) {
                Spacer(Modifier.height(metrics.controlInset / 2))
                PickerNavRow(
                    label = stringResource(Res.string.fork_handoff_model),
                    value = (model ?: session.model?.takeIf { targetEntry.agent == sourceBackend })?.let { modelLabel(targetEntry.models, it) }
                        ?.takeIf { it.isNotBlank() }
                        ?: stringResource(Res.string.fork_handoff_model_default),
                    enabled = targetReady && !busy && !generating,
                    onClick = { modelPickerOpen = true },
                )
            }

            if (isHandoff) {
                Spacer(Modifier.height(metrics.controlInset))
                Box(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = SheetInset)
                        .clip(fieldShape)
                        .background(materialContentBackground(surfaces.groupedPage)),
                ) {
                    riffet.ui.design.GroupField(
                        value = goal,
                        onValueChange = { goal = it },
                        label = stringResource(Res.string.fork_handoff_goal),
                        placeholder = stringResource(Res.string.fork_handoff_goal_placeholder),
                        enabled = !busy && !generating,
                        singleLine = false,
                        minLines = 3,
                    )
                }

                val currentDraft = draft
                if (currentDraft != null) {
                    Spacer(Modifier.height(metrics.controlInset))
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = SheetInset)
                            .clip(fieldShape)
                            .background(materialContentBackground(surfaces.groupedPage)),
                    ) {
                        riffet.ui.design.GroupField(
                            value = draftText,
                            onValueChange = { draftText = it },
                            label = stringResource(Res.string.fork_handoff_draft),
                            enabled = !busy && !generating,
                            singleLine = false,
                            minLines = 10,
                        )
                    }
                    val origin = currentDraft.generatedBy?.let { by ->
                        stringResource(Res.string.fork_handoff_origin_generated, by.profileName, by.model)
                    } ?: currentDraft.fallbackReason?.let { reason ->
                        stringResource(Res.string.fork_handoff_origin_fallback, reason)
                    } ?: stringResource(Res.string.fork_handoff_origin_assembled)
                    Text(
                        origin,
                        style = typography.caption,
                        color = colors.fg3,
                        modifier = Modifier.padding(horizontal = SheetInset, vertical = metrics.controlInset / 2),
                    )
                }
            }

            if (working) {
                Text(
                    workingHint,
                    style = typography.caption,
                    color = colors.warning,
                    modifier = Modifier.padding(horizontal = SheetInset, vertical = metrics.controlInset / 2),
                )
            }
            AnimatedSheetNotice(error, SettingsNoticeKind.ERROR)
            Spacer(Modifier.height(metrics.controlInset))
        }

        Row(
            Modifier.fillMaxWidth().padding(horizontal = SheetInset, vertical = metrics.controlInset / 2),
            horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            RiffetButton(
                text = stringResource(Res.string.session_cancel),
                onClick = onDismiss,
                enabled = !busy,
            )
            Spacer(Modifier.weight(1f))
            if (generating || busy) Spinner(metrics.smallIconSize)
            when (mode) {
                ForkHandoffMode.FORK -> RiffetButton(
                    text = stringResource(Res.string.fork_handoff_confirm_fork),
                    onClick = { launch() },
                    enabled = canSubmit,
                    primary = true,
                )
                ForkHandoffMode.HANDOFF -> if (hasDraft) {
                    RiffetButton(
                        text = stringResource(Res.string.fork_handoff_regenerate),
                        onClick = { generateDraft() },
                        enabled = canGenerate,
                    )
                    RiffetButton(
                        text = stringResource(Res.string.fork_handoff_confirm_handoff),
                        onClick = { launch() },
                        enabled = canSubmit,
                        primary = true,
                    )
                } else {
                    RiffetButton(
                        text = stringResource(Res.string.fork_handoff_generate),
                        onClick = { generateDraft() },
                        enabled = canGenerate,
                        primary = true,
                    )
                }
            }
        }
    }

    if (modelPickerOpen && targetEntry != null) {
        ForkHandoffModelSheet(
            entry = targetEntry,
            selected = model,
            onDismiss = { modelPickerOpen = false },
            onSelect = {
                model = it
                modelPickerOpen = false
            },
        )
    }
}

/** One Agent's models as a choice list; null selection is the backend's default. */
@Composable
private fun ForkHandoffModelSheet(
    entry: NativeBackendCatalogEntry,
    selected: String?,
    onDismiss: () -> Unit,
    onSelect: (String?) -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    PickerOverlay(title = stringResource(Res.string.fork_handoff_model), onDismiss = onDismiss) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).selectableGroup()) {
            OptionRow(
                label = stringResource(Res.string.fork_handoff_model_default),
                selected = selected == null,
                onClick = { onSelect(null) },
            )
            entry.models.forEach { info ->
                val value = info.value
                OptionRow(
                    label = info.name.ifBlank { value },
                    selected = selected == value,
                    onClick = { onSelect(value) },
                )
            }
            Spacer(Modifier.height(metrics.controlInset / 2))
        }
    }
}
