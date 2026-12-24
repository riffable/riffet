package riffet.ui.session

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.NativeRuntimeAction
import riffet.contracts.NativeStatus
import riffet.contracts.NativeStatusPhase
import riffet.contracts.Session
import riffet.contracts.SessionBlockage
import riffet.contracts.SessionControlSnapshot
import riffet.i18n.L10n
import riffet.shared.AgentRoster
import riffet.ui.agents.settingsLabel
import riffet.ui.design.GroupRow
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.Notice
import riffet.ui.design.floatingShadow
import riffet.ui.feedback.FeedbackValue
import riffet.ui.pickers.PickerOverlay
import riffet.ui.pickers.SheetInset
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.state.RiffetConnectionState
import riffet.ui.state.sessionIsWaiting
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.localizedAppearanceTitle
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_connection_failed
import riffet_mobile.shared.generated.resources.session_details
import riffet_mobile.shared.generated.resources.session_history_sync_failed
import riffet_mobile.shared.generated.resources.session_model_fallback
import riffet_mobile.shared.generated.resources.session_profile_pending
import riffet_mobile.shared.generated.resources.session_profile_restart
import riffet_mobile.shared.generated.resources.session_retry
import riffet_mobile.shared.generated.resources.session_waiting_for_you
import riffet_mobile.shared.generated.resources.timeline_interaction_answer_in_terminal

internal data class SessionBanner(
    val kind: String,
    val text: String,
    val tone: SettingsNoticeKind,
    val title: String? = null,
    val actionLabel: String? = null,
    val runtimeRevision: String? = null,
    val runtimeAction: NativeRuntimeAction? = null,
)

internal fun noticeSeverity(kind: SettingsNoticeKind): Int = when (kind) {
    SettingsNoticeKind.ERROR -> 0
    SettingsNoticeKind.WARNING -> 1
    SettingsNoticeKind.INFO -> 2
    SettingsNoticeKind.SUCCESS -> 3
}

@Composable
internal fun buildSessionBannerSource(
    current: Session,
    selectedId: String?,
    status: NativeStatus?,
    laneControl: SessionControlSnapshot?,
    connection: RiffetConnectionState,
    blockage: SessionBlockage?,
    notice: String?,
    noticeLevel: String?,
    retryDetail: String?,
    apiAvailable: Boolean,
    restartingProfile: Boolean,
    runtimePending: Boolean,
    hasController: Boolean,
): List<FeedbackValue<SessionBanner>> {
    val connectionMessage = status?.connection?.takeIf { it.state == "failed" || it.state == "conflict" }?.let {
        it.message ?: stringResource(Res.string.session_connection_failed)
    }
    val historyMessage = status?.history?.takeIf { it.state == "error" }?.let {
        it.message ?: stringResource(Res.string.session_history_sync_failed)
    }?.takeIf { it != connectionMessage }
    // Info is routine progress, not something to act on: it never becomes a banner. A missing level is a warning.
    val nativeNotice = (notice ?: retryDetail)
        ?.takeIf { blockage == null && it.isNotBlank() && noticeLevel != "info" && it != connectionMessage && it != historyMessage }
    val profilePendingText = stringResource(Res.string.session_profile_pending)
    val profileRestartLabel = stringResource(Res.string.session_profile_restart)
    val profileBanner = if (blockage == null && status?.profilePending == true && current.archivedAt == null) {
        FeedbackValue(
            "profile",
            SessionBanner(
                kind = "profile",
                text = profilePendingText,
                tone = SettingsNoticeKind.INFO,
                actionLabel = profileRestartLabel.takeIf { apiAvailable && current.nativeRuntime != null && !restartingProfile },
            ),
        )
    } else {
        null
    }
    val runtimeBanner = status?.runtimeControl?.takeIf {
        blockage == null && selectedId == current.id && current.archivedAt == null && connection is RiffetConnectionState.Live
    }?.let { control ->
        val runtimeNotice = control.notice ?: return@let null
        val tone = runtimeNotice.tone
        val label = runtimeNotice.label?.let { localizedAppearanceTitle(it) }?.takeIf { it.isNotBlank() }
        val detailText = runtimeNotice.detail?.takeIf { it.isNotBlank() }
        val title = label?.takeIf { tone == "danger" && detailText != null }
        val body = if (title != null) detailText!! else label ?: detailText ?: return@let null
        val action = runtimeNotice.action?.takeIf { !runtimePending && tone != "progress" && it.disabled != true && hasController }
        val actionLabel = action?.let { localizedAppearanceTitle(it.label).takeIf(String::isNotBlank) }
        FeedbackValue(
            "runtime:${control.owner}:${control.revision}:$tone:${title.orEmpty()}:$body",
            SessionBanner(
                kind = "runtime",
                text = body,
                tone = if (tone == "danger") SettingsNoticeKind.ERROR else SettingsNoticeKind.INFO,
                title = title,
                actionLabel = actionLabel,
                runtimeRevision = control.revision,
                runtimeAction = action,
            ),
        )
    }
    val fallbackNotice = (status?.modelFallback ?: laneControl?.modelFallback)?.let { fb ->
        val text = fb.reason?.takeIf { it.isNotBlank() } ?: stringResource(Res.string.session_model_fallback, fb.model)
        FeedbackValue("fallback:${fb.model}:$text", SessionBanner("notice", text, SettingsNoticeKind.WARNING))
    }
    val approvalWarningNotice = (status?.approvalWarning ?: laneControl?.approvalWarning)?.values?.firstOrNull { it.isNotBlank() }?.let { warn ->
        FeedbackValue("approvalWarn:$warn", SessionBanner("notice", warn, SettingsNoticeKind.WARNING))
    }
    return listOfNotNull(
        connectionMessage?.let { FeedbackValue("connection:$it", SessionBanner("connection", it, SettingsNoticeKind.WARNING)) },
        historyMessage?.let { FeedbackValue("history:$it", SessionBanner("history", it, SettingsNoticeKind.WARNING)) },
        nativeNotice?.let { FeedbackValue("notice:$it", SessionBanner("notice", it, if (noticeLevel == "error") SettingsNoticeKind.ERROR else SettingsNoticeKind.WARNING)) },
        fallbackNotice,
        approvalWarningNotice,
        profileBanner,
        runtimeBanner,
    )
}

@Composable
private fun SessionBanner.actionText(): String? = when (kind) {
    "connection", "history" -> stringResource(Res.string.session_retry)
    else -> actionLabel
}

@Composable
internal fun SessionBannerNotice(
    key: String,
    banner: SessionBanner,
    source: List<FeedbackValue<SessionBanner>>,
    status: NativeStatus?,
    onShowDetail: () -> Unit,
    onAction: (SessionBanner) -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val live = source.firstOrNull { it.key == key }?.value
    val shown = live ?: banner
    val recovered = live == null && when (shown.kind) {
        "connection" -> status?.connection?.state == "connected"
        "history" -> status?.history?.state == "ready"
        else -> false
    }
    var overflow by remember(key, shown.text) { mutableStateOf(false) }
    val details = overflow || source.size > 1
    Notice(
        message = if (recovered) L10n.uiText("feedback.recovered") + " · " + shown.text else shown.text,
        kind = if (live == null) SettingsNoticeKind.INFO else shown.tone,
        title = shown.title,
        action = if (details) stringResource(Res.string.session_details) else live?.actionText(),
        onAction = if (details) onShowDetail else live?.let { { onAction(it) } },
        background = LocalRiffetSurfaces.current.floating,
        modifier = Modifier.floatingShadow(RoundedCornerShape(metrics.groupRadius)),
        maxLines = 1,
        // The shorter details label may itself make the text fit. Keep it until the text changes.
        onOverflow = { if (it) overflow = true },
    )
}

/** Only the opened text is retained. Actions and other pending notices follow the live source. */
@Composable
internal fun SessionNoticeDetailOverlay(
    selected: FeedbackValue<SessionBanner>,
    source: List<FeedbackValue<SessionBanner>>,
    onDismiss: () -> Unit,
    onAction: (SessionBanner) -> Unit,
    blockage: @Composable () -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val live = source.firstOrNull { it.key == selected.key }
    PickerOverlay(title = stringResource(Res.string.session_details), onDismiss = onDismiss) {
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = SheetInset, vertical = metrics.controlInset),
            verticalArrangement = Arrangement.spacedBy(metrics.controlInset),
        ) {
            val entries = listOf(live ?: selected) + source.filterNot { it.key == selected.key }
            entries.forEach { entry ->
                androidx.compose.runtime.key(entry.key) {
                    val banner = entry.value
                    val active = live != null || entry.key != selected.key
                    if (banner.kind == "blockage" && active) {
                        blockage()
                    } else {
                        SelectionContainer {
                            Column {
                                banner.title?.let { Text(it, style = LocalRiffetTypography.current.label, color = colors.fg) }
                                Text(banner.text)
                            }
                        }
                        if (active) banner.actionText()?.let { action ->
                            GroupRow(
                                title = action, titleColor = colors.accent,
                                onClick = { onDismiss(); onAction(banner) },
                            )
                        }
                    }
                }
            }
        }
    }
}

/** Keep the callback out of the timed feedback queue, so a resolved wait has no action. */
@Composable
internal fun waitingBanner(
    session: Session,
    roster: AgentRoster,
    status: NativeStatus?,
    blockage: SessionBlockage?,
    cardShown: Boolean,
    terminal: (() -> Unit)?,
    onOpenAgentSettings: ((Boolean) -> Unit)?,
    onSync: () -> Unit,
): Pair<FeedbackValue<SessionBanner>, (() -> Unit)?>? {
    val requiredAction = status?.requiredAction?.takeIf { session.archivedAt == null && !cardShown &&
        (blockage == null || it.reason != "terminal") }
    val requiredLabel = requiredAction?.let {
        L10n.requiredActionTitle(it.reason, it.target, roster.settingsLabel(session.agent ?: "cursor"))
    }
    val startupLabel = status?.notice?.takeIf { blockage == null && status.phase == NativeStatusPhase.STARTING && status.noticeLevel == "info" && it.isNotBlank() }?.let(L10n::startupNotice)
    val label = requiredLabel ?: startupLabel
    // Live status wins over the session snapshot, which can still say WAITING after an answer.
    val waiting = session.archivedAt == null && !cardShown && (label != null || blockage == null && sessionIsWaiting(status?.phase, session.state))
    val interaction = status?.interaction
    if (!waiting) return null
    val openTerminal = terminal.takeIf {
        if (requiredLabel != null) requiredAction.target == "terminal" && status.phase != NativeStatusPhase.OFFLINE
        else status != null && interaction == null
    }
    val openSettings = onOpenAgentSettings?.takeIf { requiredLabel != null && (requiredAction.target == "settings" || requiredAction.target == "provider") }
    val agentSettings = requiredAction?.target == "settings"
    val action = when {
        openTerminal != null -> (if (label == null) stringResource(Res.string.timeline_interaction_answer_in_terminal) else L10n.openTerminalLabel()) to openTerminal
        openSettings != null -> L10n.requiredSettingsLabel(agentSettings) to { openSettings(agentSettings) }
        startupLabel != null -> L10n.startupSyncLabel() to onSync
        else -> null
    }
    // The heading already says the agent is waiting; the line under it only carries the question.
    val text = if (requiredLabel != null) {
        L10n.requiredActionDetail(requiredAction.target, action != null, status.phase == NativeStatusPhase.ATTENTION && status.queue?.next != null)
    } else interaction?.message?.takeIf { it.isNotBlank() } ?: interaction?.title?.takeIf { it.isNotBlank() }
    val key = "waiting:${requiredAction?.reason ?: interaction?.id.orEmpty()}:${text.orEmpty()}"
    val heading = label ?: stringResource(Res.string.session_waiting_for_you)
    val banner = SessionBanner(
        kind = "waiting",
        text = text ?: heading,
        title = heading.takeIf { text != null },
        tone = if (startupLabel != null && requiredLabel == null) SettingsNoticeKind.INFO else SettingsNoticeKind.WARNING,
        actionLabel = action?.first,
    )
    return FeedbackValue(key, banner) to action?.second
}
