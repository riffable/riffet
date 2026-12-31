package riffet.ui.voice

import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import riffet.contracts.VoiceMode
import riffet.contracts.VoicePhase

class MemberVoiceModeTest {
    @AfterTest
    fun cleanup() {
        MemberVoiceModeStore.clear()
    }

    @Test
    fun modeStoreIsolatesByServerAndMemberId() {
        assertEquals(MemberVoiceMode.TEXT, MemberVoiceModeStore.modeFor(null, "m1"))

        MemberVoiceModeStore.setMode(null, "m1", MemberVoiceMode.TEXT_VOICE)
        MemberVoiceModeStore.setMode("peer-a", "m1", MemberVoiceMode.VOICE_ONLY)
        MemberVoiceModeStore.setMode(null, "m2", MemberVoiceMode.VOICE_ONLY)

        assertEquals(MemberVoiceMode.TEXT_VOICE, MemberVoiceModeStore.modeFor(null, "m1"))
        assertEquals(MemberVoiceMode.VOICE_ONLY, MemberVoiceModeStore.modeFor("peer-a", "m1"))
        assertEquals(MemberVoiceMode.VOICE_ONLY, MemberVoiceModeStore.modeFor(null, "m2"))

        MemberVoiceModeStore.setMode(null, "m1", MemberVoiceMode.TEXT)
        assertEquals(MemberVoiceMode.TEXT, MemberVoiceModeStore.modeFor(null, "m1"))
        assertEquals(MemberVoiceMode.VOICE_ONLY, MemberVoiceModeStore.modeFor("peer-a", "m1"))
    }

    @Test
    fun orbStateAndAudioLevelFollowSpeakingThinkingConnectingListeningAndMutedPriority() {
        val speaking = VoiceSessionState(
            active = true,
            connected = true,
            mode = VoiceMode.Call,
            phase = VoicePhase.Speaking,
            level = 0.2f,
            outputLevel = 0.75f,
        )
        assertEquals(VoiceOrbState.Speaking, resolveVoiceOrbState(speaking, turnRunning = true))
        assertEquals(0.75f, resolveVoiceOrbLevel(VoiceOrbState.Speaking, speaking))

        val connecting = VoiceSessionState(
            active = true,
            connected = false,
            mode = VoiceMode.Call,
            phase = VoicePhase.Idle,
        )
        assertEquals(VoiceOrbState.Connecting, resolveVoiceOrbState(connecting, turnRunning = false))

        val requestingPermission = VoiceSessionState(
            active = false,
            requestingPermission = true,
            mode = VoiceMode.Call,
            phase = VoicePhase.Idle,
        )
        assertEquals(VoiceOrbState.Connecting, resolveVoiceOrbState(requestingPermission, turnRunning = false))

        val thinkingFromTurn = VoiceSessionState(
            active = true,
            connected = true,
            mode = VoiceMode.Call,
            phase = VoicePhase.Idle,
            listenOnly = true,
            muted = true,
        )
        assertEquals(VoiceOrbState.Thinking, resolveVoiceOrbState(thinkingFromTurn, turnRunning = true))
        assertEquals(0f, resolveVoiceOrbLevel(VoiceOrbState.Thinking, thinkingFromTurn))

        val listening = VoiceSessionState(
            active = true,
            connected = true,
            mode = VoiceMode.Call,
            phase = VoicePhase.Listening,
            level = 0.42f,
            outputLevel = 0.9f,
        )
        assertEquals(VoiceOrbState.Listening, resolveVoiceOrbState(listening, turnRunning = false))
        assertEquals(0.42f, resolveVoiceOrbLevel(VoiceOrbState.Listening, listening))

        // Listen-only (TEXT_VOICE default voice-output-ready) stays calm Idle rather than alarming Muted.
        val listenOnlyReady = VoiceSessionState(
            active = true,
            connected = true,
            mode = VoiceMode.Call,
            phase = VoicePhase.Idle,
            listenOnly = true,
            muted = true,
        )
        assertEquals(VoiceOrbState.Idle, resolveVoiceOrbState(listenOnlyReady, turnRunning = false))

        // Explicit mute while in full-duplex Call renders Muted.
        val fullDuplexMuted = VoiceSessionState(
            active = true,
            connected = true,
            mode = VoiceMode.Call,
            phase = VoicePhase.Idle,
            listenOnly = false,
            muted = true,
        )
        assertEquals(VoiceOrbState.Muted, resolveVoiceOrbState(fullDuplexMuted, turnRunning = false))
    }
}
