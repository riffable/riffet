package riffet.ui.session

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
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
import androidx.compose.ui.unit.dp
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
import riffet.ui.composer.Reveal
import riffet.ui.feedback.FeedbackValue
import riffet.ui.feedback.FeedbackVisible
import riffet.ui.feedback.VisibleFeedback
import riffet.ui.feedback.rememberFeedback
import riffet.ui.interaction.LocalTerminalOpen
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
internal fun SessionBannerNotice(
    entry: VisibleFeedback<SessionBanner>,
    bannerSource: List<FeedbackValue<SessionBanner>>,
    status: NativeStatus?,
    onShowDetail: (String, SessionBanner) -> Unit,
    onRetry: () -> Unit,
    onRestartProfile: () -> Unit,
    onRunRuntimeAction: (NativeRuntimeAction, String) -> Unit,
) {
    org.jetbrains.compose.resources.rememberResourceEnvironment()
    val designMetrics = LocalInterfaceStyle.current.metrics
    val liveEntry = if (entry.current) bannerSource.firstOrNull { it.key == entry.key }?.value else null
    val live = liveEntry != null
    val shown = liveEntry ?: entry.value
    val recovered = !live && when (shown.kind) {
        "connection" -> status?.connection?.state == "connected"
        "history" -> status?.history?.state == "ready"
        else -> false
    }
    var overflow by remember(entry.key) { mutableStateOf(false) }
    val floating = shown.kind == "notice"
    val detailsLabel = stringResource(Res.string.session_details)
    val retryLabel = stringResource(Res.string.session_retry)
    val text = if (recovered) L10n.uiText("feedback.recovered") + " · " + shown.text else shown.text
    val actionText = when {
        overflow -> detailsLabel
        !live || floating -> null
        shown.kind == "connection" || shown.kind == "history" -> retryLabel
        else -> shown.actionLabel
    }
    val onAction: (() -> Unit)? = when {
        overflow -> ({ onShowDetail(entry.key, shown) })
        !live || floating -> null
        shown.kind == "connection" || shown.kind == "history" -> ({ if (bannerSource.any { it.key == entry.key }) onRetry() })
        shown.kind == "profile" -> onRestartProfile
        shown.kind == "runtime" -> ({
            val action = shown.runtimeAction
            val revision = shown.runtimeRevision
            if (action != null && revision != null) onRunRuntimeAction(action, revision)
        })
        else -> null
    }
    Notice(
        message = text,
        kind = if (!live) SettingsNoticeKind.INFO else shown.tone,
        title = shown.title,
        action = actionText,
        onAction = onAction,
        background = LocalRiffetSurfaces.current.floating,
        modifier = Modifier.floatingShadow(RoundedCornerShape(designMetrics.groupRadius)),
        maxLines = 3,
        onOverflow = { overflow = it },
    )
}

@Composable
internal fun SessionNoticeDetailOverlay(
    key: String,
    banner: SessionBanner,
    bannerSource: List<FeedbackValue<SessionBanner>>,
    onDismiss: () -> Unit,
    onRetry: () -> Unit,
    onRestartProfile: () -> Unit,
    onRunRuntimeAction: (NativeRuntimeAction, String) -> Unit,
) {
    val designMetrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    PickerOverlay(title = stringResource(Res.string.session_details), onDismiss = onDismiss) {
        SelectionContainer {
            Column(
                Modifier.heightIn(max = 420.dp).verticalScroll(rememberScrollState()).padding(horizontal = SheetInset),
                verticalArrangement = Arrangement.spacedBy(designMetrics.controlInset / 2),
            ) {
                banner.title?.let { Text(it, style = LocalRiffetTypography.current.label, color = colors.fg) }
                Text(banner.text)
            }
        }
        val liveBanner = bannerSource.firstOrNull { it.key == key }?.value
        if (liveBanner != null && liveBanner.kind != "notice") {
            val detailActionLabel = when (liveBanner.kind) {
                "connection", "history" -> stringResource(Res.string.session_retry)
                else -> liveBanner.actionLabel
            }
            if (detailActionLabel != null) {
                GroupRow(
                    title = detailActionLabel,
                    titleColor = LocalRiffetColors.current.accent,
                    onClick = {
                        when (liveBanner.kind) {
                            "connection", "history" -> onRetry()
                            "profile" -> onRestartProfile()
                            "runtime" -> {
                                val action = liveBanner.runtimeAction
                                val revision = liveBanner.runtimeRevision
                                if (action != null && revision != null) onRunRuntimeAction(action, revision)
                            }
                        }
                        onDismiss()
                    },
                )
            }
        }
    }
}

/**
 * The single most useful thing a phone can show: the agent has stopped and needs the human. A
 * waiting session state and an `attention` status are the two ways the server expresses that, and
 * an interaction carries the question that is actually being asked.
 *
 * One fact in one place (mobile.md §5): while the question is on its card above the composer
 * ([cardShown]), the card is where it is read and answered, and this strip stays away. It shows
 * only for a wait the app cannot answer, with the way to the terminal.
 */
@Composable
internal fun WaitingStrip(
    session: Session,
    /** The roster of the server the conversation lives on, for the Agent's name. */
    roster: AgentRoster,
    status: NativeStatus?,
    blockage: SessionBlockage?,
    scope: Any,
    visible: Boolean,
    cardShown: Boolean,
    onOpenAgentSettings: ((Boolean) -> Unit)?,
    onSync: () -> Unit,
    floating: Boolean = false,
) {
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
    val terminal = LocalTerminalOpen.current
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
    val source = if (waiting) listOf(FeedbackValue(key, WaitingContent(label, text))) else emptyList()
    val entries = rememberFeedback(scope, source, visible)
        .filter { blockage == null || requiredLabel != null && it.key == key }
    var entered by remember(scope) { mutableStateOf(false) }
    androidx.compose.runtime.key(scope) {
        Reveal(entries.takeIf { it.isNotEmpty() }, onEnteredChanged = { entered = it }) { retained ->
            Column {
                retained.forEach { entry ->
                    val current = entry.current && waiting && entry.key == key
                    FeedbackVisible(entry, entered) {
                        WaitingRow(entry.value, action.takeIf { current }, current, floating = floating)
                    }
                }
            }
        }
    }
}

private data class WaitingContent(val label: String?, val text: String?)

@Composable
private fun WaitingRow(content: WaitingContent, action: Pair<String, () -> Unit>?, current: Boolean, floating: Boolean = false) {
    val metrics = LocalInterfaceStyle.current.metrics
    val surfaces = LocalRiffetSurfaces.current
    val fallbackTitle = stringResource(Res.string.session_waiting_for_you)
    val heading = if (current || content.label != null) content.label ?: fallbackTitle else null
    val message = content.text ?: heading ?: fallbackTitle
    val title = if (content.text != null) heading else null
    Box(Modifier.fillMaxWidth().padding(horizontal = metrics.pageInset, vertical = metrics.controlInset / 2)) {
        Notice(
            message = message,
            title = title,
            kind = if (current) SettingsNoticeKind.WARNING else SettingsNoticeKind.INFO,
            action = action?.first,
            onAction = action?.second,
            background = if (floating) surfaces.floating else surfaces.card,
            modifier = if (floating) Modifier.floatingShadow(RoundedCornerShape(metrics.groupRadius)) else Modifier,
            maxLines = 3,
        )
    }
}
