package riffet.ui.voice

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.VoicePhase
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.TabBarFaceInset
import riffet.ui.design.floatingShadow
import riffet.ui.design.pressScale
import riffet.ui.design.tabBarPanelHeight
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.page.HideTabBarWhileShown
import riffet.ui.page.LocalTabContentBottomPadding
import riffet.ui.theme.EmphasisWeight
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.animatePremultipliedColorAsState
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.team_voice_exit
import riffet_mobile.shared.generated.resources.team_voice_finish_turn
import riffet_mobile.shared.generated.resources.team_voice_interrupt
import riffet_mobile.shared.generated.resources.team_voice_listen_only
import riffet_mobile.shared.generated.resources.team_voice_mic_denied
import riffet_mobile.shared.generated.resources.team_voice_mode_hybrid
import riffet_mobile.shared.generated.resources.team_voice_mode_voice
import riffet_mobile.shared.generated.resources.team_voice_mute
import riffet_mobile.shared.generated.resources.team_voice_needs_confirm
import riffet_mobile.shared.generated.resources.team_voice_output_ready
import riffet_mobile.shared.generated.resources.team_voice_phase_connecting
import riffet_mobile.shared.generated.resources.team_voice_phase_idle
import riffet_mobile.shared.generated.resources.team_voice_phase_listening
import riffet_mobile.shared.generated.resources.team_voice_phase_muted
import riffet_mobile.shared.generated.resources.team_voice_phase_paused
import riffet_mobile.shared.generated.resources.team_voice_phase_speaking
import riffet_mobile.shared.generated.resources.team_voice_phase_thinking
import riffet_mobile.shared.generated.resources.team_voice_reconnect
import riffet_mobile.shared.generated.resources.team_voice_stt_off
import riffet_mobile.shared.generated.resources.team_voice_unmute

internal fun resolveVoiceOrbState(voice: VoiceSessionState, turnRunning: Boolean): VoiceOrbState = when {
    voice.phase == VoicePhase.Speaking -> VoiceOrbState.Speaking
    voice.phase == VoicePhase.Paused -> VoiceOrbState.Paused
    voice.phase == VoicePhase.Thinking || turnRunning -> VoiceOrbState.Thinking
    voice.requestingPermission || (voice.active && !voice.connected) -> VoiceOrbState.Connecting
    !voice.active -> VoiceOrbState.Idle
    // Listen-only (TEXT_VOICE default) is a calm voice-output-ready state, not an error/muted warning.
    voice.listenOnly -> VoiceOrbState.Idle
    voice.muted || !voice.sttAvailable || voice.micSilenced -> VoiceOrbState.Muted
    voice.phase == VoicePhase.Listening -> VoiceOrbState.Listening
    else -> VoiceOrbState.Idle
}

internal fun resolveVoiceOrbLevel(orbState: VoiceOrbState, voice: VoiceSessionState): Float = when (orbState) {
    VoiceOrbState.Speaking -> voice.outputLevel
    VoiceOrbState.Listening -> voice.level
    else -> 0f
}

@Composable
private fun dockPhaseLabel(orbState: VoiceOrbState, voice: VoiceSessionState): String = when (orbState) {
    VoiceOrbState.Speaking -> stringResource(Res.string.team_voice_phase_speaking)
    VoiceOrbState.Paused -> stringResource(Res.string.team_voice_phase_paused)
    VoiceOrbState.Thinking -> stringResource(Res.string.team_voice_phase_thinking)
    VoiceOrbState.Listening -> stringResource(Res.string.team_voice_phase_listening)
    VoiceOrbState.Connecting -> stringResource(Res.string.team_voice_phase_connecting)
    VoiceOrbState.Muted -> stringResource(Res.string.team_voice_phase_muted)
    VoiceOrbState.Idle -> if (voice.active && voice.listenOnly) {
        stringResource(Res.string.team_voice_output_ready)
    } else {
        stringResource(Res.string.team_voice_phase_idle)
    }
}

@Composable
private fun stagePhaseLabel(orbState: VoiceOrbState, voice: VoiceSessionState): String = when (orbState) {
    VoiceOrbState.Speaking -> stringResource(Res.string.team_voice_phase_speaking)
    VoiceOrbState.Paused -> stringResource(Res.string.team_voice_phase_paused)
    VoiceOrbState.Thinking -> stringResource(Res.string.team_voice_phase_thinking)
    VoiceOrbState.Listening -> stringResource(Res.string.team_voice_phase_listening)
    VoiceOrbState.Connecting -> stringResource(Res.string.team_voice_phase_connecting)
    VoiceOrbState.Muted -> stringResource(Res.string.team_voice_phase_muted)
    VoiceOrbState.Idle -> if (voice.active && (voice.listenOnly || !voice.sttAvailable)) {
        stringResource(Res.string.team_voice_listen_only)
    } else {
        stringResource(Res.string.team_voice_phase_idle)
    }
}

@Composable
private fun statusHint(voice: VoiceSessionState, showListenOnlyHint: Boolean): String? = when {
    voice.errorCode == "MICROPHONE_DENIED" -> stringResource(Res.string.team_voice_mic_denied)
    !voice.sttAvailable || voice.errorCode == "DICTATION_OFF" || voice.errorCode == "RECOGNIZER_UNAVAILABLE" ->
        if (showListenOnlyHint) stringResource(Res.string.team_voice_stt_off) else null
    !voice.error.isNullOrBlank() && voice.error != "microphone_denied" -> voice.error
    else -> null
}

@Composable
private fun liveCaption(orbState: VoiceOrbState, voice: VoiceSessionState): String = when {
    orbState == VoiceOrbState.Speaking && voice.spokenSubtitle.isNotBlank() -> voice.spokenSubtitle
    voice.partialText.isNotBlank() -> voice.partialText
    voice.spokenSubtitle.isNotBlank() -> voice.spokenSubtitle
    else -> ""
}

/**
 * Slim voice presence strip above the composer in [MemberVoiceMode.TEXT_VOICE]:
 * - Default entry from TEXT is listen-only (`MediaPlayback`): typing & composer dictation work normally
 *   and replies speak aloud live, with no duplicate mic button.
 * - If hands-free live mic carried over from [MemberVoiceMode.VOICE_ONLY], shows a single mic toggle here
 *   while the composer suppresses its duplicate dictation mic.
 * - All transitions are 1-tap: expand to [MemberVoiceMode.VOICE_ONLY] or close back to [MemberVoiceMode.TEXT].
 */
@Composable
internal fun MemberVoiceDock(
    voice: VoiceSessionState,
    turnRunning: Boolean,
    memberHue: Color?,
    onExpandVoiceOnly: () -> Unit,
    onCloseVoice: () -> Unit,
    onToggleMute: () -> Unit,
    onInterrupt: () -> Unit,
    onFinishTurn: () -> Unit,
    onReconnect: () -> Unit,
    modifier: Modifier = Modifier,
    horizontalPadding: androidx.compose.ui.unit.Dp = LocalInterfaceStyle.current.metrics.pageInset,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val surfaces = LocalRiffetSurfaces.current
    val typography = LocalRiffetTypography.current
    val orbState = resolveVoiceOrbState(voice, turnRunning)
    val level = resolveVoiceOrbLevel(orbState, voice)
    val phase = dockPhaseLabel(orbState, voice)
    val caption = liveCaption(orbState, voice).ifBlank { statusHint(voice, showListenOnlyHint = false).orEmpty() }
    val shape = RoundedCornerShape(metrics.groupRadius)
    val hasLiveMic = (voice.active || voice.requestingPermission) && !voice.listenOnly

    val orbClick: (() -> Unit)? = when {
        orbState == VoiceOrbState.Speaking -> onInterrupt
        orbState == VoiceOrbState.Listening && voice.partialText.isNotBlank() -> onFinishTurn
        !voice.active && !voice.requestingPermission -> onReconnect
        else -> null
    }
    val orbActionDesc = when {
        orbState == VoiceOrbState.Speaking -> stringResource(Res.string.team_voice_interrupt)
        orbState == VoiceOrbState.Listening && voice.partialText.isNotBlank() -> stringResource(Res.string.team_voice_finish_turn)
        !voice.active && !voice.requestingPermission -> stringResource(Res.string.team_voice_reconnect)
        else -> phase
    }

    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = horizontalPadding)
            .padding(bottom = metrics.controlInset / 2)
            .heightIn(min = 44.dp)
            .clip(shape)
            .background(surfaces.card)
            .border(metrics.hairlineWidth / 2, colors.lineSoft, shape)
            .padding(start = 8.dp, end = 6.dp, top = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        RiffetVoiceOrb(
            state = orbState,
            level = level,
            size = 34.dp,
            compact = true,
            memberHue = memberHue,
            syntheticSpeechCadence = voice.ttsEngine == "device",
            actionDescription = orbActionDesc,
            onClick = orbClick,
        )

        Row(
            modifier = Modifier.weight(1f),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                text = phase,
                style = typography.caption.copy(fontWeight = EmphasisWeight),
                color = if (orbState == VoiceOrbState.Paused) colors.warning else colors.fg2,
                maxLines = 1,
            )
            if (caption.isNotBlank()) {
                Text(
                    text = caption,
                    style = typography.bodySmall,
                    color = colors.fg3,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite },
                )
            }
        }

        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(0.dp),
        ) {
            if (orbState == VoiceOrbState.Speaking) {
                DockActionIcon(
                    icon = RiffetIcons.Stop,
                    description = stringResource(Res.string.team_voice_interrupt),
                    tint = colors.fg,
                    iconSize = 13.dp,
                    onClick = onInterrupt,
                )
            } else if (!voice.active && !voice.requestingPermission) {
                DockActionIcon(
                    icon = RiffetIcons.Refresh,
                    description = stringResource(Res.string.team_voice_reconnect),
                    tint = colors.fg2,
                    iconSize = metrics.smallIconSize,
                    onClick = onReconnect,
                )
            } else if (hasLiveMic) {
                DockActionIcon(
                    icon = if (voice.muted) RiffetIcons.MicOff else RiffetIcons.Mic,
                    description = stringResource(if (voice.muted) Res.string.team_voice_unmute else Res.string.team_voice_mute),
                    tint = if (voice.muted) colors.danger else colors.fg2,
                    iconSize = metrics.smallIconSize,
                    onClick = onToggleMute,
                )
            }

            DockActionIcon(
                icon = RiffetIcons.AudioLines,
                description = stringResource(Res.string.team_voice_mode_voice),
                tint = colors.fg2,
                iconSize = metrics.smallIconSize,
                onClick = onExpandVoiceOnly,
            )

            DockActionIcon(
                icon = RiffetIcons.Close,
                description = stringResource(Res.string.team_voice_exit),
                tint = colors.fg3,
                iconSize = metrics.smallIconSize,
                onClick = onCloseVoice,
            )
        }
    }
}

@Composable
private fun DockActionIcon(
    icon: ImageVector,
    description: String,
    tint: Color,
    iconSize: androidx.compose.ui.unit.Dp,
    onClick: () -> Unit,
) {
    val interaction = remember { MutableInteractionSource() }
    Box(
        modifier = Modifier
            .size(width = 34.dp, height = 36.dp)
            .pressScale(interaction)
            .clip(CircleShape)
            .clickable(
                interactionSource = interaction,
                indication = LocalIndication.current,
                role = Role.Button,
                onClickLabel = description,
                onClick = onClick,
            )
            .semantics { contentDescription = description },
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            icon,
            contentDescription = null,
            tint = tint,
            modifier = Modifier.size(iconSize),
        )
    }
}

/**
 * Secondary contextual action shown softly above the main voice dock without ever shifting the main controls.
 */
private enum class VoiceStageSecondaryAction {
    NONE,
    CONFIRM,
    FINISH_TURN,
    INTERRUPT,
    RECONNECT,
}

/**
 * Calm, spacious pure voice stage for [MemberVoiceMode.VOICE_ONLY]:
 * - Top bar stays 100% untouched; bottom global tab bar glides away while active.
 * - Centered 3D Jarvis holographic neural core ([RiffetVoiceOrb]).
 * - Quiet phase word & fixed-height live caption slot.
 * - Fixed-height secondary contextual pill slot (early send / interrupt / reconnect / confirm) so bottom controls never jump.
 * - Scheme B main dock: floating capsule island `[ Mic | Text+Voice ]` + physically separated semantic red hang-up `( × )`.
 */
@Composable
internal fun MemberVoiceStage(
    voice: VoiceSessionState,
    turnRunning: Boolean,
    memberHue: Color?,
    hasPendingInteraction: Boolean,
    contentPadding: PaddingValues,
    onShowTextVoice: () -> Unit,
    onCloseVoice: () -> Unit,
    onToggleMute: () -> Unit,
    onInterrupt: () -> Unit,
    onFinishTurn: () -> Unit,
    onReconnect: () -> Unit,
    modifier: Modifier = Modifier,
) {
    HideTabBarWhileShown()

    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val surfaces = LocalRiffetSurfaces.current
    val motion = LocalRiffetMotion.current
    val typography = LocalRiffetTypography.current
    val tabBottom = LocalTabContentBottomPadding.current
    val orbState = resolveVoiceOrbState(voice, turnRunning)
    val level = resolveVoiceOrbLevel(orbState, voice)
    val phase = stagePhaseLabel(orbState, voice)
    val caption = liveCaption(orbState, voice)
    val hint = statusHint(voice, showListenOnlyHint = true)
    val micOff = voice.muted || voice.listenOnly || !voice.sttAvailable

    val orbClick: (() -> Unit)? = when {
        orbState == VoiceOrbState.Speaking -> onInterrupt
        orbState == VoiceOrbState.Listening && voice.partialText.isNotBlank() -> onFinishTurn
        !voice.active && !voice.requestingPermission -> onReconnect
        else -> null
    }
    val orbActionDesc = when {
        orbState == VoiceOrbState.Speaking -> stringResource(Res.string.team_voice_interrupt)
        orbState == VoiceOrbState.Listening && voice.partialText.isNotBlank() -> stringResource(Res.string.team_voice_finish_turn)
        !voice.active && !voice.requestingPermission -> stringResource(Res.string.team_voice_reconnect)
        else -> phase
    }

    val secondaryAction = when {
        hasPendingInteraction -> VoiceStageSecondaryAction.CONFIRM
        orbState == VoiceOrbState.Listening && voice.partialText.isNotBlank() -> VoiceStageSecondaryAction.FINISH_TURN
        orbState == VoiceOrbState.Speaking -> VoiceStageSecondaryAction.INTERRUPT
        !voice.active && !voice.requestingPermission -> VoiceStageSecondaryAction.RECONNECT
        else -> VoiceStageSecondaryAction.NONE
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .padding(contentPadding)
            .padding(horizontal = metrics.pageInset)
            .padding(bottom = tabBottom + 28.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Column(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            RiffetVoiceOrb(
                state = orbState,
                level = level,
                size = 272.dp,
                compact = false,
                memberHue = memberHue,
                syntheticSpeechCadence = voice.ttsEngine == "device",
                actionDescription = orbActionDesc,
                onClick = orbClick,
            )

            Spacer(Modifier.height(metrics.controlInset))

            Text(
                text = phase,
                style = typography.subhead,
                color = if (orbState == VoiceOrbState.Paused) colors.warning else colors.fg3,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )

            Spacer(Modifier.height(metrics.controlInset))

            // Fixed-height caption slot so live speech never shifts the 3D core.
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .widthIn(max = 320.dp)
                    .height(56.dp),
                contentAlignment = Alignment.TopCenter,
            ) {
                val shown = caption.ifBlank { hint.orEmpty() }
                if (shown.isNotBlank()) {
                    val isWarning = caption.isBlank() && voice.errorCode == "MICROPHONE_DENIED"
                    Text(
                        text = shown,
                        style = if (caption.isNotBlank()) typography.body else typography.bodySmall,
                        color = if (isWarning) colors.warning else colors.fg2,
                        textAlign = TextAlign.Center,
                        maxLines = 3,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    )
                }
            }
        }

        // Secondary contextual action slot (fixed height so the main bottom dock never jumps).
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(48.dp)
                .padding(bottom = 12.dp),
            contentAlignment = Alignment.Center,
        ) {
            AnimatedContent(
                targetState = secondaryAction,
                transitionSpec = { fadeIn(motion.effects()) togetherWith fadeOut(motion.effects()) },
                label = "voice-stage-secondary",
            ) { action ->
                when (action) {
                    VoiceStageSecondaryAction.NONE -> Spacer(Modifier.size(1.dp))
                    VoiceStageSecondaryAction.CONFIRM -> VoiceSecondaryPill(
                        icon = RiffetIcons.Warning,
                        label = stringResource(Res.string.team_voice_needs_confirm),
                        background = colors.warningSoft,
                        borderColor = colors.warning.copy(alpha = 0.24f),
                        iconTint = colors.warning,
                        labelColor = colors.fg,
                        onClick = onShowTextVoice,
                    )
                    VoiceStageSecondaryAction.FINISH_TURN -> VoiceSecondaryPill(
                        icon = RiffetIcons.Send,
                        label = stringResource(Res.string.team_voice_finish_turn),
                        background = surfaces.card,
                        borderColor = colors.lineSoft,
                        iconTint = colors.accent,
                        labelColor = colors.fg2,
                        onClick = onFinishTurn,
                    )
                    VoiceStageSecondaryAction.INTERRUPT -> VoiceSecondaryPill(
                        icon = RiffetIcons.Stop,
                        label = stringResource(Res.string.team_voice_interrupt),
                        background = surfaces.card,
                        borderColor = colors.lineSoft,
                        iconTint = colors.fg2,
                        labelColor = colors.fg2,
                        onClick = onInterrupt,
                    )
                    VoiceStageSecondaryAction.RECONNECT -> VoiceSecondaryPill(
                        icon = RiffetIcons.Refresh,
                        label = stringResource(Res.string.team_voice_reconnect),
                        background = surfaces.card,
                        borderColor = colors.lineSoft,
                        iconTint = colors.fg2,
                        labelColor = colors.fg2,
                        onClick = onReconnect,
                    )
                }
            }
        }

        // Scheme B main control dock: Floating capsule island `[ Mic | Text+Voice ]` + matching floating circle with red `( × )`.
        val dockHeight = metrics.tabBarPanelHeight
        val capsuleShape = RoundedCornerShape(50)
        val innerInset = TabBarFaceInset.dp
        val micFill by animatePremultipliedColorAsState(
            targetValue = if (micOff) colors.fg else Color.Transparent,
            animationSpec = motion.effects(),
            label = "voice-mic-fill",
        )
        val micTint by animatePremultipliedColorAsState(
            targetValue = if (micOff) colors.bg else colors.fg,
            animationSpec = motion.effects(),
            label = "voice-mic-tint",
        )

        Row(
            horizontalArrangement = Arrangement.spacedBy(16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            // Left: tactile floating capsule island for in-call controls (mute + view text stream)
            Row(
                modifier = Modifier
                    .height(dockHeight)
                    .floatingShadow(capsuleShape, outlined = true)
                    .clip(capsuleShape)
                    .background(surfaces.floating)
                    .padding(innerInset),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                VoiceCapsuleSlot(
                    icon = if (micOff) RiffetIcons.MicOff else RiffetIcons.Mic,
                    description = stringResource(if (micOff) Res.string.team_voice_unmute else Res.string.team_voice_mute),
                    fill = micFill,
                    tint = micTint,
                    strokeWidth = if (micOff) 1.9.dp else 1.75.dp,
                    onClick = onToggleMute,
                )

                Box(
                    Modifier
                        .padding(horizontal = 2.dp)
                        .width(metrics.hairlineWidth)
                        .height(20.dp)
                        .background(colors.lineSoft),
                )

                VoiceCapsuleSlot(
                    icon = RiffetIcons.Message,
                    description = stringResource(Res.string.team_voice_mode_hybrid),
                    fill = Color.Transparent,
                    tint = colors.fg2,
                    strokeWidth = 1.7.dp,
                    onClick = onShowTextVoice,
                )
            }

            // Right: physically separated floating circle with restrained semantic red close icon (ends voice -> TEXT)
            val hangupInteraction = remember { MutableInteractionSource() }
            val exitLabel = stringResource(Res.string.team_voice_exit)
            Box(
                modifier = Modifier
                    .size(dockHeight)
                    .pressScale(hangupInteraction)
                    .floatingShadow(CircleShape, outlined = true)
                    .clip(CircleShape)
                    .background(surfaces.floating)
                    .clickable(
                        interactionSource = hangupInteraction,
                        indication = LocalIndication.current,
                        role = Role.Button,
                        onClickLabel = exitLabel,
                        onClick = onCloseVoice,
                    )
                    .semantics { contentDescription = exitLabel },
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    RiffetIcons.Close,
                    contentDescription = null,
                    tint = colors.danger,
                    strokeWidth = 2.0.dp,
                    modifier = Modifier.size(metrics.iconSize),
                )
            }
        }
    }
}

@Composable
private fun VoiceCapsuleSlot(
    icon: ImageVector,
    description: String,
    fill: Color,
    tint: Color,
    strokeWidth: androidx.compose.ui.unit.Dp,
    onClick: () -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val shape = RoundedCornerShape(50)
    val interaction = remember { MutableInteractionSource() }
    Box(
        modifier = Modifier
            .width(64.dp)
            .height(metrics.tabBarPanelHeight - TabBarFaceInset.dp * 2)
            .pressScale(interaction)
            .clip(shape)
            .background(fill)
            .clickable(
                interactionSource = interaction,
                indication = LocalIndication.current,
                role = Role.Button,
                onClickLabel = description,
                onClick = onClick,
            )
            .semantics { contentDescription = description },
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            icon,
            contentDescription = null,
            tint = tint,
            strokeWidth = strokeWidth,
            modifier = Modifier.size(metrics.iconSize),
        )
    }
}

@Composable
private fun VoiceSecondaryPill(
    icon: ImageVector,
    label: String,
    background: Color,
    borderColor: Color,
    iconTint: Color,
    labelColor: Color,
    onClick: () -> Unit,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val typography = LocalRiffetTypography.current
    val shape = RoundedCornerShape(50)
    val interaction = remember { MutableInteractionSource() }
    Row(
        modifier = Modifier
            .pressScale(interaction)
            .clip(shape)
            .background(background)
            .border(metrics.hairlineWidth / 2, borderColor, shape)
            .clickable(
                interactionSource = interaction,
                indication = LocalIndication.current,
                role = Role.Button,
                onClickLabel = label,
                onClick = onClick,
            )
            .heightIn(min = 34.dp)
            .padding(horizontal = 14.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(
            icon,
            contentDescription = null,
            tint = iconTint,
            strokeWidth = 1.8.dp,
            modifier = Modifier.size(15.dp),
        )
        Text(
            text = label,
            style = typography.caption.copy(fontWeight = EmphasisWeight),
            color = labelColor,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}
