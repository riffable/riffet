package riffet.ui.voice

/**
 * Platform audio abstraction for the full-duplex voice engine (`docs/design/full-duplex-voice.md` §4).
 *
 * Each platform (starting with Android) owns AudioSession / AudioFocus / hardware AEC / routing /
 * capture & playback threads behind this narrow seam so `VoiceSessionController` stays 100% shared KMP.
 */
enum class VoiceAudioMode {
    Idle,
    /** Pure read-aloud: keeps normal media / Bluetooth A2DP quality. */
    MediaPlayback,
    /** Pure dictation: VOICE_RECOGNITION 16 kHz mono capture without call mode. */
    DictationOnly,
    /** Full-duplex (`turn` / `call`): MODE_IN_COMMUNICATION + verified hardware AEC + speaker/BT routing. */
    FullDuplex,
}

data class VoiceAudioCapabilities(
    val hwAec: Boolean = false,
    val localVad: Boolean = true,
    val deviceTts: Boolean = true,
)

data class VoicePlaybackStats(
    val playedMs: Int = 0,
    val bufferedMs: Int = 0,
    val playedSeq: Int = 0,
)

enum class VoiceAudioInterruptReason {
    FocusLoss,
    RouteNoisy,
    PermissionDenied,
    AudioError,
}

interface VoiceAudioCallbacks {
    /** Called for each captured 16 kHz mono PCM16 frame (20 ms or 32 ms) with RMS level and local VAD hit. */
    fun onCaptureFrame(pcm: ByteArray, level: Float, vadSpeech: Boolean, captureTsMs: Int)
    /** Called when local VAD detects sustained speech while playback is active (after AEC warmup). */
    fun onBargeInCandidate(playedMs: Int, playedSeq: Int)
    /** Called when OS silently mutes microphone capture (e.g. Android `AudioRecordingConfiguration.isClientSilenced`). */
    fun onMicSilencedChanged(silenced: Boolean)
    /** Called when focus is lost, headphones disconnect noisily, or microphone permission is denied. */
    fun onAudioInterrupted(reason: VoiceAudioInterruptReason)
    /** Called when a device-TTS utterance finishes or fails (`gen` scopes callbacks against stale turns). */
    fun onDeviceUtteranceDone(gen: Int, seq: Int, ok: Boolean)
    /** Called after `finishPlayback()` once the AudioTrack has physically drained all queued PCM frames. */
    fun onPlaybackDrained()
}

interface VoiceAudioEngine {
    fun capabilities(): VoiceAudioCapabilities
    /** Switch audio mode and prepare routing/focus/capture as required. Returns false if permission prompt took over. */
    fun start(
        mode: VoiceAudioMode,
        sampleRateOut: Int,
        callbacks: VoiceAudioCallbacks,
        keepAliveInBackground: Boolean = false,
    ): Boolean
    /** Enqueue one 24 kHz mono PCM16 downlink frame tagged with packet seq. */
    fun enqueuePcm(seq: Int, pcm: ByteArray)
    /** Mark no more PCM frames for the current generation so the platform flushes tail frames cleanly. */
    fun finishPlayback()
    /** Speak a server-cleaned segment using device OS TTS (fallback when no server TTS is configured). */
    fun speakDeviceSegment(gen: Int, seq: Int, text: String)
    /** Instant local ducking (<50 ms) during two-stage barge-in candidate; `ducked = false` restores normal gain. */
    fun setDucked(ducked: Boolean)
    /** Immediately silence & flush local playback buffers without tearing down the communication session. */
    fun stopPlayback(): VoicePlaybackStats
    /** Current client-side authoritative playhead position (`AudioTrack.getPlaybackHeadPosition()`). */
    fun playbackStats(): VoicePlaybackStats
    /** Update whether active playback is currently audible (adjusts VAD barge-in threshold & AEC warmup). */
    fun setSpeaking(speaking: Boolean)
    /** Toggle microphone mute inside an active call without ending the session. */
    fun setMuted(muted: Boolean)
    /** Release audio mode, communication device, focus, capture, playback, and foreground service. */
    fun close()
}

/** Pluggable on-device speech detector (lightweight spectral/energy gate by default; Silero VAD v5 drop-in). */
interface LocalVad {
    /** Evaluate one 16 kHz mono PCM16 frame; `playing` raises threshold to resist residual speaker bleed. */
    fun isSpeech(pcm: ByteArray, rms: Float, playing: Boolean): Boolean
    fun reset()
}
