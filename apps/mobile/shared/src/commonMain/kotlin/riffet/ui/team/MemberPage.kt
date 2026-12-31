package riffet.ui.team

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentMember
import riffet.contracts.Project
import riffet.contracts.Session
import riffet.contracts.VoiceMode
import riffet.contracts.VoicePhase
import riffet.shared.RiffetApi
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.NewSessionMarkSize
import riffet.ui.design.NewSessionPlaceGap
import riffet.ui.focus.blurOnTap
import riffet.ui.home.AssistantHomeParts
import riffet.ui.home.HomeStageScene
import riffet.ui.home.MemberComposer
import riffet.ui.home.NewSessionStage
import riffet.ui.home.NewSessionTitle
import riffet.ui.home.memberSettings
import riffet.ui.home.rememberMemberConfig
import riffet.ui.home.rememberNewSessionFold
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.page.LocalTabletPanes
import riffet.ui.page.RiffetPageScaffold
import riffet.ui.session.SessionHeader
import riffet.ui.state.SessionStore
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.voice.MemberVoiceDock
import riffet.ui.voice.MemberVoiceMode
import riffet.ui.voice.MemberVoiceModeStore
import riffet.ui.voice.MemberVoiceOutputButton
import riffet.ui.voice.MemberVoiceStage
import riffet.ui.voice.VoiceSessionState
import riffet.ui.voice.fullDuplexVoiceSupported
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_create_session_failed

/**
 * A member's new-session page on the 团队 tab: shares [NewSessionStage] and [HomeStageScene] with
 * [riffet.ui.home.NewSessionPage], so starting a session with a member is structurally identical
 * to the main New Session page (centred mark + caption above, bottom-docked merged composer below).
 */
@Composable
internal fun MemberPage(
    store: SessionStore,
    api: RiffetApi?,
    member: AgentMember,
    project: Project?,
    header: SessionHeader,
    onOpenSession: (Session) -> Unit,
    onStarted: (String, String?, String) -> Unit,
    head: (@Composable () -> Unit)? = null,
) {
    val list by store.list.collectAsState() // compose-pitfalls: allow pushed member page
    val config = rememberMemberConfig(api, member.id)
    val settings = remember(list.settings, config.backends, member.target) { memberSettings(list.settings, member, null, config.backends) }
    if (project != null) LaunchedEffect(config, project.id, settings, list.backendRevision) { config.sync(project.id, settings, list.backendRevision) }
    val fold = rememberNewSessionFold()
    val tablet = LocalTabletPanes.current != null
    val ownerId = project?.let { list.objectServers[it.id] }
    val voiceMode = if (fullDuplexVoiceSupported) {
        MemberVoiceModeStore.modeFor(ownerId, member.id)
    } else {
        MemberVoiceMode.TEXT
    }
    val scrollAway = riffet.ui.page.LocalScrollAway.current
    LaunchedEffect(scrollAway, member.id, voiceMode) { scrollAway?.show() }
    val setVoiceMode: (MemberVoiceMode) -> Unit = { next ->
        MemberVoiceModeStore.setMode(ownerId, member.id, next)
    }
    val memberHue = rememberMemberHue(member)
    val snackbar = LocalRiffetSnackbar.current
    val createFailed = stringResource(Res.string.session_create_session_failed)

    // Entering VOICE_ONLY from "新话题" creates an idle member conversation immediately so the
    // full-screen voice stage binds to a real session and begins listening right away.
    LaunchedEffect(voiceMode, project?.id, member.id, api) {
        if (voiceMode != MemberVoiceMode.VOICE_ONLY) return@LaunchedEffect
        if (project == null || api == null) {
            setVoiceMode(MemberVoiceMode.TEXT_VOICE)
            return@LaunchedEffect
        }
        try {
            val created = store.createIdleMemberSession(
                projectId = project.id,
                agentMemberId = member.id,
                backendId = config.backendId,
                backendProfileId = config.profileId,
                model = config.model,
                mode = config.mode,
                approval = config.approval,
                agentId = config.agent,
            )
            onStarted(config.agent, config.profileId, config.model)
            onOpenSession(created)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Throwable) {
            setVoiceMode(MemberVoiceMode.TEXT_VOICE)
            snackbar?.show(failure.message?.takeIf { it.isNotBlank() } ?: createFailed)
        }
    }

    RiffetPageScaffold(
        modifier = Modifier.fillMaxSize().blurOnTap(),
        solidTopBar = true,
        topBarTint = header.tint,
        glow = header.glow,
        topBar = { header.content {} },
    ) { insets ->
        if (voiceMode == MemberVoiceMode.VOICE_ONLY) {
            MemberVoiceStage(
                voice = VoiceSessionState(
                    active = true,
                    connected = false,
                    mode = VoiceMode.Call,
                    phase = VoicePhase.Idle,
                ),
                turnRunning = false,
                memberHue = memberHue,
                hasPendingInteraction = false,
                contentPadding = insets,
                onShowTextVoice = { setVoiceMode(MemberVoiceMode.TEXT_VOICE) },
                onCloseVoice = { setVoiceMode(MemberVoiceMode.TEXT) },
                onToggleMute = {},
                onInterrupt = {},
                onFinishTurn = {},
                onReconnect = {},
            )
            return@RiffetPageScaffold
        }
        val composer: @Composable () -> Unit = {
            if (project != null) MemberComposer(
                store = store,
                api = api,
                project = project,
                config = config,
                parts = AssistantHomeParts(cards = {}, onStarted = onStarted, member = member),
                onOpenSession = onOpenSession,
                contentPadding = insets,
                aboveComposer = if (voiceMode == MemberVoiceMode.TEXT_VOICE) ({
                    MemberVoiceDock(
                        voice = VoiceSessionState(
                            active = true,
                            connected = true,
                            mode = VoiceMode.Call,
                            phase = VoicePhase.Idle,
                            listenOnly = true,
                            muted = true,
                        ),
                        turnRunning = false,
                        memberHue = memberHue,
                        onExpandVoiceOnly = { setVoiceMode(MemberVoiceMode.VOICE_ONLY) },
                        onCloseVoice = { setVoiceMode(MemberVoiceMode.TEXT) },
                        onToggleMute = {},
                        onInterrupt = {},
                        onFinishTurn = {},
                        onReconnect = {},
                        horizontalPadding = 0.dp,
                    )
                }) else null,
                trailingAccessory = if (fullDuplexVoiceSupported && voiceMode == MemberVoiceMode.TEXT) ({
                    MemberVoiceOutputButton(onClick = { setVoiceMode(MemberVoiceMode.TEXT_VOICE) })
                }) else null,
            )
        }
        val mark: @Composable () -> Unit = {
            MemberAvatar(member, NewSessionMarkSize)
        }
        val caption: @Composable () -> Unit = { MemberStageCaption(member) }
        if (tablet) {
            HomeStageScene(fold = fold, insets = insets, mark = mark, caption = caption, centeredDock = composer)
        } else {
            NewSessionStage(
                insets = insets,
                scene = { HomeStageScene(fold = fold, insets = insets, mark = mark, caption = caption) },
                bottom = composer,
            )
        }
    }
}

@Composable
private fun MemberStageCaption(member: AgentMember) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val description = member.description.orEmpty().trim()
    val agentLine = member.target?.backendId?.let { riffet.ui.agents.agentName(it) }
    Column(
        modifier = Modifier.padding(horizontal = metrics.pageInset),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        NewSessionTitle(
            title = member.name,
            chevron = false,
            style = typography.largeTitle,
            chevronSize = metrics.smallIconSize,
            minFontSize = typography.pageTitle.fontSize,
        )
        if (description.isNotEmpty()) {
            Spacer(Modifier.height(NewSessionPlaceGap / 2))
            Text(
                text = description,
                style = typography.subhead,
                color = colors.fg3,
                textAlign = TextAlign.Center,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        if (!agentLine.isNullOrBlank()) {
            Spacer(Modifier.height(if (description.isNotEmpty()) metrics.controlInset / 3 else NewSessionPlaceGap / 2))
            Text(
                text = agentLine,
                style = typography.caption,
                color = colors.fg3,
                textAlign = TextAlign.Center,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/** Kept for callers; MemberStageCaption now renders member identity inside [HomeStageScene]. */
@Composable
internal fun FreshMemberIntro(member: AgentMember) {
    MemberStageCaption(member)
}
