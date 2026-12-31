package riffet.ui.voice

import io.ktor.client.plugins.websocket.DefaultClientWebSocketSession
import io.ktor.websocket.Frame
import io.ktor.websocket.readBytes
import io.ktor.websocket.readText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.selects.select
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import riffet.contracts.DictationSegment
import riffet.contracts.RiffetJson
import riffet.contracts.VOICE_DOWNLINK_SAMPLE_RATE
import riffet.contracts.VOICE_FLAG_VAD_SPEECH
import riffet.contracts.VOICE_FRAME_KIND_MIC_UP
import riffet.contracts.VOICE_FRAME_KIND_TTS_DOWN
import riffet.contracts.VOICE_PROTOCOL_VERSION
import riffet.contracts.VOICE_UPLINK_SAMPLE_RATE
import riffet.contracts.VoiceBinaryCodec
import riffet.contracts.VoiceBinaryHeader
import riffet.contracts.VoiceMode
import riffet.contracts.VoicePhase
import riffet.shared.AppLog
import riffet.shared.RiffetApi
import riffet.shared.voiceSocket
import kotlin.concurrent.Volatile
import kotlin.concurrent.atomics.AtomicInt
import kotlin.concurrent.atomics.ExperimentalAtomicApi

private const val TAG = "VoiceSession"
private const val ACK_INTERVAL_MS = 200L
private const val KEEPALIVE_INTERVAL_MS = 60_000L

data class VoiceSessionState(
    val active: Boolean = false,
    val connected: Boolean = false,
    val requestingPermission: Boolean = false,
    val mode: VoiceMode = VoiceMode.Dictation,
    val phase: VoicePhase = VoicePhase.Idle,
    val sessionId: String? = null,
    val playingRowKey: String? = null,
    val playbackGen: Int = 0,
    val ttsEngine: String = "device",
    val sttAvailable: Boolean = true,
    val listenOnly: Boolean = false,
    val hwAec: Boolean = false,
    val muted: Boolean = false,
    val micSilenced: Boolean = false,
    val level: Float = 0f,
    val outputLevel: Float = 0f,
    val partialText: String = "",
    val spokenSubtitle: String = "",
    val errorCode: String? = null,
    val error: String? = null,
)

internal fun pcm16Rms(bytes: ByteArray): Float {
    val samples = bytes.size / 2
    if (samples <= 0) return 0f
    var sumSq = 0.0
    for (i in 0 until samples) {
        val lo = bytes[i * 2].toInt() and 0xff
        val hi = bytes[i * 2 + 1].toInt()
        val sample = (hi shl 8) or lo
        val norm = sample / 32768.0
        sumSq += norm * norm
    }
    return kotlin.math.sqrt(sumSq / samples).toFloat().coerceIn(0f, 1f)
}

/**
 * Shared KMP full-duplex voice controller over `GET /api/voice/ws` (`docs/design/full-duplex-voice.md`).
 *
 * Uses a monotonic `sessionToken` so cancelled socket teardown never kills a replacement session,
 * dual-lane outbound channels (priority JSON control ahead of DROP_OLDEST audio frames), strict
 * `playbackGen` gating at the WS receive boundary, and generation-scoped device TTS tracking.
 */
@OptIn(ExperimentalAtomicApi::class)
class VoiceSessionController(
    private val entryApi: RiffetApi,
    private val engine: VoiceAudioEngine,
    private val scope: CoroutineScope,
    private val onDictationFinal: ((String) -> Unit)? = null,
) {
    private val _state = MutableStateFlow(VoiceSessionState())
    val state: StateFlow<VoiceSessionState> = _state.asStateFlow()

    private val sessionSeq = AtomicInt(0)
    private val pendingDeviceSegments = AtomicInt(0)
    @Volatile private var activeToken: Int = 0
    @Volatile private var activeGen: Int = 0
    @Volatile private var closed = false
    @Volatile private var outputEndReceived = false
    @Volatile private var receivedAudioForGen = false
    @Volatile private var serverSupportsDrain = false
    @Volatile private var serverSupportsMute = false
    @Volatile private var serverSupportsPing = false
    private var socketJob: Job? = null
    private var ackJob: Job? = null

    // Dual-lane outbound: control frames never drop or queue behind 50 Hz audio.
    private val controlOut = Channel<Frame>(capacity = Channel.UNLIMITED)
    private val audioOut = Channel<Frame>(capacity = 32, onBufferOverflow = BufferOverflow.DROP_OLDEST)

    private var currentMode: VoiceMode = VoiceMode.Dictation
    private var currentSessionId: String? = null
    private var currentListenOnly: Boolean = false
    private var pendingRead: PendingRead? = null
    private var readFallback: (() -> Unit)? = null
    private var pendingInputStart = false

    private data class PendingRead(
        val sessionId: String?,
        val turnId: String?,
        val rowKey: String?,
        val text: String?,
        val voice: String?,
    )

    private val audioCallbacks = object : VoiceAudioCallbacks {
        override fun onCaptureFrame(pcm: ByteArray, level: Float, vadSpeech: Boolean, captureTsMs: Int) {
            if (closed || _state.value.muted) return
            _state.update { it.copy(level = level) }
            val flags = if (vadSpeech) VOICE_FLAG_VAD_SPEECH else 0
            val binary = VoiceBinaryCodec.encode(
                VoiceBinaryHeader(
                    version = VOICE_PROTOCOL_VERSION,
                    kind = VOICE_FRAME_KIND_MIC_UP,
                    flags = flags,
                    playbackGen = activeGen,
                    seqOrTsMs = captureTsMs,
                ),
                pcm,
            )
            audioOut.trySend(Frame.Binary(true, binary))
        }

        override fun onBargeInCandidate(playedMs: Int, playedSeq: Int) {
            val gen = activeGen
            if (closed || gen <= 0) return
            engine.setDucked(true)
            sendJson(buildJsonObject {
                put("type", "output.pause_candidate")
                put("playbackGen", gen)
                put("playedSeq", playedSeq)
                put("playedMs", playedMs)
            })
        }

        override fun onMicSilencedChanged(silenced: Boolean) {
            _state.update { it.copy(micSilenced = silenced) }
        }

        override fun onAudioInterrupted(reason: VoiceAudioInterruptReason) {
            val stopReason = when (reason) {
                VoiceAudioInterruptReason.FocusLoss -> "focus_loss"
                VoiceAudioInterruptReason.RouteNoisy -> "route_change"
                VoiceAudioInterruptReason.PermissionDenied, VoiceAudioInterruptReason.AudioError -> "user"
            }
            if (reason == VoiceAudioInterruptReason.PermissionDenied) {
                _state.update { it.copy(errorCode = "MICROPHONE_DENIED", error = "microphone_denied") }
                scope.launch(Dispatchers.Main) { stopSession() }
                return
            }
            stopPlayback(stopReason)
            // Listen-only voice output (TEXT_VOICE) keeps its session alive across transient media focus changes.
            if (currentMode != VoiceMode.ReadAloud && !(currentMode == VoiceMode.Call && currentListenOnly)) {
                scope.launch(Dispatchers.Main) { stopSession() }
            }
        }

        override fun onDeviceUtteranceDone(gen: Int, seq: Int, ok: Boolean) {
            if (closed || gen != activeGen || gen <= 0) return
            if (!ok) {
                stopPlayback("user")
                if (currentMode == VoiceMode.ReadAloud || currentMode == VoiceMode.Turn) {
                    scope.launch(Dispatchers.Main) { stopSession() }
                }
                return
            }
            val remaining = pendingDeviceSegments.addAndFetch(-1)
            if (outputEndReceived && remaining <= 0) {
                completePlaybackDrain(gen)
            }
        }

        override fun onPlaybackDrained() {
            val gen = activeGen
            if (closed || gen <= 0) return
            if (outputEndReceived) {
                completePlaybackDrain(gen)
            }
        }
    }

    /** Start an on-demand read-aloud of one completed reply via `/api/voice/ws` binary stream. */
    fun readReply(
        sessionId: String,
        rowKey: String,
        turnId: String? = null,
        text: String? = null,
        voice: String? = null,
        onUnsupportedFallback: (() -> Unit)? = null,
    ) {
        if (_state.value.active && currentMode == VoiceMode.Call && currentSessionId == sessionId) {
            if (_state.value.playingRowKey == rowKey && activeGen > 0) {
                stopPlayback("user")
                return
            }
            _state.update { it.copy(playingRowKey = rowKey) }
            sendJson(buildJsonObject {
                put("type", "output.read")
                put("sessionId", sessionId)
                if (!turnId.isNullOrEmpty()) put("turnId", turnId)
                put("rowKey", rowKey)
                if (!text.isNullOrEmpty()) put("text", text)
                if (!voice.isNullOrEmpty()) put("voice", voice)
            })
            return
        }
        if (_state.value.active && _state.value.playingRowKey == rowKey && currentMode == VoiceMode.ReadAloud) {
            stopSession()
            return
        }
        startMode(
            mode = VoiceMode.ReadAloud,
            sessionId = sessionId,
            audioMode = VoiceAudioMode.MediaPlayback,
            read = PendingRead(sessionId, turnId, rowKey, text, voice),
            startInput = false,
            fallback = onUnsupportedFallback,
        )
    }

    /** Start one-shot voice turn in a conversation (`voice-in -> voice-out`, text stays silent). */
    fun startVoiceTurn(sessionId: String) {
        startMode(
            mode = VoiceMode.Turn,
            sessionId = sessionId,
            audioMode = VoiceAudioMode.FullDuplex,
            read = null,
            startInput = true,
            fallback = null,
        )
    }

    /** Finish speaking in `Turn` or `Dictation` mode and optionally submit directly to the conversation. */
    fun finishSpeaking(submit: Boolean = currentMode == VoiceMode.Turn) {
        sendJson(buildJsonObject {
            put("type", "input.finish")
            put("submit", submit)
        })
    }

    /** Mark that an OS microphone permission prompt is in flight for [sessionId]; returns a cancellation token. */
    fun beginPermissionRequest(sessionId: String): Int {
        val token = sessionSeq.addAndFetch(1)
        activeToken = token
        currentMode = VoiceMode.Call
        currentSessionId = sessionId
        currentListenOnly = false
        _state.value = VoiceSessionState(
            active = false,
            connected = false,
            requestingPermission = true,
            mode = VoiceMode.Call,
            phase = VoicePhase.Idle,
            sessionId = sessionId,
        )
        return token
    }

    /** Complete a pending microphone permission request if the session has not moved on since [token]. */
    fun onMicPermissionResult(token: Int, sessionId: String, granted: Boolean) {
        if (closed || activeToken != token) return
        if (granted) {
            startCall(sessionId, listenOnly = false)
        } else {
            startCall(
                sessionId = sessionId,
                listenOnly = true,
                initialErrorCode = "MICROPHONE_DENIED",
                initialError = "microphone_denied",
            )
        }
    }

    /** Start explicit hands-free full-duplex or listen-only call mode bound to [sessionId]. */
    fun startCall(
        sessionId: String,
        listenOnly: Boolean = false,
        initialSttAvailable: Boolean = true,
        initialErrorCode: String? = null,
        initialError: String? = null,
    ) {
        startMode(
            mode = VoiceMode.Call,
            sessionId = sessionId,
            audioMode = if (listenOnly) VoiceAudioMode.MediaPlayback else VoiceAudioMode.FullDuplex,
            read = null,
            startInput = !listenOnly,
            listenOnly = listenOnly,
            initialSttAvailable = initialSttAvailable,
            initialErrorCode = initialErrorCode,
            initialError = initialError,
            fallback = null,
        )
    }

    /** Explicitly mute or unmute microphone uplink while remaining in `Call` or `Turn` mode. */
    fun setMuted(muted: Boolean) {
        val current = _state.value
        if (current.mode == VoiceMode.Call && current.listenOnly) {
            if (!muted && current.sttAvailable && current.sessionId != null) {
                startCall(current.sessionId, listenOnly = false)
            }
            return
        }
        if (current.muted == muted) return
        engine.setMuted(muted)
        if (serverSupportsMute) {
            sendJson(buildJsonObject {
                put("type", "input.mute")
                put("muted", muted)
            })
        } else if (muted) {
            sendJson(buildJsonObject { put("type", "input.cancel") })
        }
        _state.update {
            it.copy(
                muted = muted,
                level = if (muted) 0f else it.level,
                partialText = if (muted) "" else it.partialText,
                phase = if (muted && it.phase == VoicePhase.Listening) VoicePhase.Idle else it.phase,
            )
        }
    }

    /** Toggle microphone mute while remaining in `Call` or `Turn` mode. */
    fun toggleMute() {
        setMuted(!_state.value.muted)
    }

    /** Immediately silence current playback (<30 ms local flush) without dropping the call session. */
    fun stopPlayback(reason: String = "user") {
        val gen = activeGen
        activeGen = 0
        outputEndReceived = false
        pendingDeviceSegments.store(0)
        receivedAudioForGen = false
        val stats = engine.stopPlayback()
        engine.setSpeaking(false)
        engine.setDucked(false)
        if (gen > 0) {
            sendJson(buildJsonObject {
                put("type", "output.stop")
                put("playbackGen", gen)
                put("reason", reason)
                put("playedSeq", stats.playedSeq)
                put("playedMs", stats.playedMs)
            })
        }
        _state.update {
            it.copy(
                playingRowKey = null,
                playbackGen = 0,
                outputLevel = 0f,
                spokenSubtitle = "",
                phase = if (it.mode == VoiceMode.Call && it.active && !it.listenOnly && !it.muted && it.sttAvailable) VoicePhase.Listening else VoicePhase.Idle,
            )
        }
    }

    /** End the entire voice session, close the WebSocket, and release audio hardware & focus. */
    fun stopSession() {
        activeToken = sessionSeq.addAndFetch(1)
        activeGen = 0
        outputEndReceived = false
        pendingDeviceSegments.store(0)
        receivedAudioForGen = false
        serverSupportsDrain = false
        serverSupportsMute = false
        serverSupportsPing = false
        pendingRead = null
        readFallback = null
        pendingInputStart = false
        currentListenOnly = false
        ackJob?.cancel()
        ackJob = null
        socketJob?.cancel()
        socketJob = null
        drainOutbound()
        runCatching { engine.close() }
        _state.value = VoiceSessionState()
    }

    fun close() {
        closed = true
        stopSession()
        controlOut.close()
        audioOut.close()
    }

    private fun completePlaybackDrain(gen: Int) {
        if (gen != activeGen || gen <= 0) return
        activeGen = 0
        outputEndReceived = false
        pendingDeviceSegments.store(0)
        receivedAudioForGen = false
        engine.setSpeaking(false)
        engine.setDucked(false)
        if (serverSupportsDrain) {
            sendJson(buildJsonObject {
                put("type", "output.drained")
                put("playbackGen", gen)
            })
        }
        _state.update {
            it.copy(
                playbackGen = 0,
                playingRowKey = null,
                outputLevel = 0f,
                spokenSubtitle = "",
                phase = if (currentMode == VoiceMode.Call && !currentListenOnly && !it.muted && it.sttAvailable) VoicePhase.Listening else VoicePhase.Idle,
            )
        }
        if (currentMode == VoiceMode.ReadAloud || currentMode == VoiceMode.Turn) {
            val token = activeToken
            scope.launch(Dispatchers.Main) {
                if (activeToken == token) stopSession()
            }
        }
    }

    private fun startMode(
        mode: VoiceMode,
        sessionId: String?,
        audioMode: VoiceAudioMode,
        read: PendingRead?,
        startInput: Boolean,
        listenOnly: Boolean = false,
        initialSttAvailable: Boolean = true,
        initialErrorCode: String? = null,
        initialError: String? = null,
        fallback: (() -> Unit)?,
    ) {
        stopSession()
        val token = sessionSeq.addAndFetch(1)
        activeToken = token
        closed = false
        currentMode = mode
        currentSessionId = sessionId
        currentListenOnly = listenOnly
        pendingRead = read
        readFallback = fallback
        pendingInputStart = startInput
        val started = runCatching {
            engine.start(
                mode = audioMode,
                sampleRateOut = VOICE_DOWNLINK_SAMPLE_RATE,
                callbacks = audioCallbacks,
                keepAliveInBackground = mode == VoiceMode.Call && !listenOnly,
            )
        }.onFailure {
            AppLog.log(TAG, "engine.start failed: ${it.message}")
        }.getOrDefault(false)
        if (!started) {
            readFallback = null
            // If `requestMicPermission` ran inside `engine.start`, `beginPermissionRequest` already bumped `activeToken`.
            if (activeToken == token) {
                _state.value = VoiceSessionState(mode = mode, sessionId = sessionId, listenOnly = listenOnly)
            }
            return
        }
        val caps = engine.capabilities()
        _state.value = VoiceSessionState(
            active = true,
            connected = false,
            requestingPermission = false,
            mode = mode,
            phase = if (read != null) VoicePhase.Speaking else VoicePhase.Idle,
            sessionId = sessionId,
            playingRowKey = read?.rowKey,
            sttAvailable = initialSttAvailable,
            listenOnly = listenOnly,
            muted = listenOnly,
            hwAec = caps.hwAec,
            errorCode = initialErrorCode,
            error = initialError,
        )
        socketJob = scope.launch(Dispatchers.Default) {
            runSocket(token, mode, sessionId, listenOnly, caps)
        }
    }

    private suspend fun runSocket(
        token: Int,
        mode: VoiceMode,
        sessionId: String?,
        listenOnly: Boolean,
        caps: VoiceAudioCapabilities,
    ) {
        try {
            entryApi.voiceSocket {
                if (activeToken != token) return@voiceSocket
                sendHello(caps)
                sendBind(mode, sessionId, listenOnly)
                pendingRead?.let { read ->
                    sendRead(read)
                    pendingRead = null
                }
                if (pendingInputStart && mode != VoiceMode.Call) {
                    sendJsonDirect(buildJsonObject { put("type", "input.start") })
                }
                pendingInputStart = false

                // Biased writer: always drain control frames ahead of audio frames.
                val writer = launch {
                    while (isActive && activeToken == token) {
                        val immediate = controlOut.tryReceive().getOrNull()
                        if (immediate != null) {
                            send(immediate)
                            continue
                        }
                        val next = select<Frame> {
                            controlOut.onReceive { it }
                            audioOut.onReceive { it }
                        }
                        send(next)
                    }
                }
                val myAckJob = launch {
                    while (isActive && activeToken == token) {
                        delay(ACK_INTERVAL_MS)
                        val gen = activeGen
                        if (gen > 0) {
                            val stats = engine.playbackStats()
                            sendJson(buildJsonObject {
                                put("type", "output.ack")
                                put("playbackGen", gen)
                                put("playedSeq", stats.playedSeq)
                                put("playedMs", stats.playedMs)
                                put("bufferedMs", stats.bufferedMs)
                            })
                        }
                    }
                }
                val keepaliveJob = if (mode == VoiceMode.Call) launch {
                    while (isActive && activeToken == token) {
                        delay(KEEPALIVE_INTERVAL_MS)
                        if (serverSupportsPing) {
                            sendJson(buildJsonObject { put("type", "ping") })
                        }
                    }
                } else null
                ackJob = myAckJob

                try {
                    for (frame in incoming) {
                        if (activeToken != token) break
                        when (frame) {
                            is Frame.Binary -> handleBinary(frame.readBytes())
                            is Frame.Text -> handleText(frame.readText())
                            else -> Unit
                        }
                    }
                } finally {
                    writer.cancel()
                    myAckJob.cancel()
                    keepaliveJob?.cancel()
                    if (ackJob === myAckJob) ackJob = null
                }
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            if (activeToken != token) return
            AppLog.log(TAG, "voice ws failed: ${error.message}")
            val fallback = if (mode == VoiceMode.ReadAloud && !receivedAudioForGen) readFallback else null
            readFallback = null
            if (fallback != null) {
                activeGen = 0
                runCatching { engine.close() }
                _state.value = VoiceSessionState()
                scope.launch(Dispatchers.Main) { fallback() }
                return
            }
            _state.update { it.copy(error = error.message ?: "voice_failed") }
        } finally {
            // Only tear down if this coroutine still owns the active session; never kill a replacement session.
            if (activeToken == token) {
                activeGen = 0
                outputEndReceived = false
                pendingDeviceSegments.store(0)
                runCatching { engine.close() }
                _state.update {
                    it.copy(
                        active = false,
                        connected = false,
                        requestingPermission = false,
                        phase = VoicePhase.Idle,
                        playingRowKey = null,
                        playbackGen = 0,
                        level = 0f,
                        outputLevel = 0f,
                    )
                }
            }
        }
    }

    private fun handleBinary(bytes: ByteArray) {
        val frame = VoiceBinaryCodec.decode(bytes) ?: return
        if (frame.header.kind != VOICE_FRAME_KIND_TTS_DOWN) return
        // Hard generation gate at WS receive boundary: stale frames are dropped in O(1).
        if (frame.header.playbackGen != activeGen || activeGen <= 0) return
        receivedAudioForGen = true
        val rms = pcm16Rms(frame.payload)
        _state.update { it.copy(outputLevel = rms) }
        engine.enqueuePcm(frame.header.seqOrTsMs, frame.payload)
    }

    private fun handleText(raw: String) {
        val obj = runCatching { RiffetJson.instance.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return
        when (obj["type"]?.jsonPrimitive?.contentOrNull) {
            "ready" -> {
                val ttsEngine = obj["ttsEngine"]?.jsonPrimitive?.contentOrNull ?: "device"
                val sttAvailable = obj["sttAvailable"]?.jsonPrimitive?.booleanOrNull ?: true
                val features = obj["features"] as? JsonObject
                serverSupportsDrain = features?.get("drained")?.jsonPrimitive?.booleanOrNull == true
                serverSupportsMute = features?.get("mute")?.jsonPrimitive?.booleanOrNull == true
                serverSupportsPing = features?.get("ping")?.jsonPrimitive?.booleanOrNull == true
                if (!sttAvailable && currentMode == VoiceMode.Call && !currentListenOnly) {
                    // Release mic hardware, MODE_IN_COMMUNICATION, and foreground service by downgrading to MediaPlayback.
                    val sid = currentSessionId
                    val token = activeToken
                    if (sid != null) {
                        scope.launch(Dispatchers.Main) {
                            if (activeToken == token && !closed) {
                                startCall(sid, listenOnly = true, initialSttAvailable = false)
                            }
                        }
                        return
                    }
                }
                _state.update {
                    it.copy(
                        connected = true,
                        requestingPermission = false,
                        ttsEngine = ttsEngine,
                        sttAvailable = sttAvailable,
                        listenOnly = it.listenOnly || !sttAvailable,
                        muted = if (!sttAvailable && it.mode == VoiceMode.Call) true else it.muted,
                    )
                }
            }
            "state" -> {
                val phase = VoicePhase.fromWire(obj["phase"]?.jsonPrimitive?.contentOrNull)
                // Keep local Speaking/Paused intact while AudioTrack or device TTS is still draining activeGen.
                if (activeGen > 0 && phase != VoicePhase.Speaking && phase != VoicePhase.Paused) {
                    return
                }
                _state.update {
                    it.copy(
                        connected = true,
                        phase = if (it.muted && phase == VoicePhase.Listening) VoicePhase.Idle else phase,
                        outputLevel = if (phase == VoicePhase.Speaking) it.outputLevel else 0f,
                    )
                }
            }
            "input.partial" -> {
                val segments = obj["segments"]?.jsonArray?.mapNotNull { elem ->
                    val seg = elem as? JsonObject ?: return@mapNotNull null
                    val text = seg["text"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
                    DictationSegment(text, seg["final"]?.jsonPrimitive?.booleanOrNull == true)
                }.orEmpty()
                val text = segments.joinToString(" ") { it.text }.trim()
                _state.update { it.copy(partialText = text) }
            }
            "input.final" -> {
                val text = obj["text"]?.jsonPrimitive?.contentOrNull.orEmpty()
                _state.update { it.copy(partialText = "") }
                if (currentMode == VoiceMode.Dictation) {
                    onDictationFinal?.invoke(text)
                    scope.launch(Dispatchers.Main) { stopSession() }
                }
            }
            "output.start" -> {
                val gen = obj["playbackGen"]?.jsonPrimitive?.intOrNull ?: return
                val rowKey = obj["rowKey"]?.jsonPrimitive?.contentOrNull ?: _state.value.playingRowKey
                val engineKind = obj["engine"]?.jsonPrimitive?.contentOrNull ?: _state.value.ttsEngine
                activeGen = gen
                outputEndReceived = false
                pendingDeviceSegments.store(0)
                receivedAudioForGen = false
                readFallback = null
                engine.setDucked(false)
                engine.setSpeaking(true)
                _state.update {
                    it.copy(
                        playbackGen = gen,
                        playingRowKey = rowKey,
                        ttsEngine = engineKind,
                        phase = VoicePhase.Speaking,
                        spokenSubtitle = "",
                        errorCode = null,
                        error = null,
                    )
                }
            }
            "output.segment" -> {
                val gen = obj["playbackGen"]?.jsonPrimitive?.intOrNull ?: return
                if (gen != activeGen) return
                val seq = obj["seq"]?.jsonPrimitive?.intOrNull ?: 0
                val text = obj["text"]?.jsonPrimitive?.contentOrNull.orEmpty()
                _state.update { it.copy(spokenSubtitle = text) }
                if (_state.value.ttsEngine == "device" && text.isNotBlank()) {
                    receivedAudioForGen = true
                    pendingDeviceSegments.addAndFetch(1)
                    engine.speakDeviceSegment(gen, seq, text)
                }
            }
            "output.resume" -> {
                val gen = obj["playbackGen"]?.jsonPrimitive?.intOrNull ?: return
                if (gen != activeGen) return
                engine.setDucked(false)
                _state.update { it.copy(phase = VoicePhase.Speaking) }
            }
            "output.end" -> {
                val gen = obj["playbackGen"]?.jsonPrimitive?.intOrNull ?: return
                if (gen != activeGen) return
                val reason = obj["reason"]?.jsonPrimitive?.contentOrNull
                if (reason == "done") {
                    outputEndReceived = true
                    if (_state.value.ttsEngine == "device") {
                        if (pendingDeviceSegments.load() <= 0) completePlaybackDrain(gen)
                    } else if (receivedAudioForGen) {
                        engine.finishPlayback()
                    } else {
                        completePlaybackDrain(gen)
                    }
                } else {
                    engine.stopPlayback()
                    completePlaybackDrain(gen)
                }
            }
            "error" -> {
                val code = obj["code"]?.jsonPrimitive?.contentOrNull
                val message = obj["message"]?.jsonPrimitive?.contentOrNull ?: "Voice error"
                val sttOff = code == "DICTATION_OFF" || code == "RECOGNIZER_UNAVAILABLE" || code == "RECOGNIZER_NOT_READY"
                if (sttOff && currentMode == VoiceMode.Call && !currentListenOnly) {
                    val sid = currentSessionId
                    val token = activeToken
                    if (sid != null) {
                        scope.launch(Dispatchers.Main) {
                            if (activeToken == token && !closed) {
                                startCall(
                                    sessionId = sid,
                                    listenOnly = true,
                                    initialSttAvailable = false,
                                    initialErrorCode = code,
                                    initialError = message,
                                )
                            }
                        }
                        return
                    }
                }
                _state.update {
                    it.copy(
                        sttAvailable = if (sttOff) false else it.sttAvailable,
                        listenOnly = if (sttOff && it.mode == VoiceMode.Call) true else it.listenOnly,
                        muted = if (sttOff && it.mode == VoiceMode.Call) true else it.muted,
                        errorCode = code,
                        error = message,
                    )
                }
            }
        }
    }

    private suspend fun DefaultClientWebSocketSession.sendHello(caps: VoiceAudioCapabilities) {
        sendJsonDirect(buildJsonObject {
            put("type", "hello")
            put("version", VOICE_PROTOCOL_VERSION)
            putJsonObject("audio") {
                putJsonObject("uplink") {
                    put("codec", "pcm16")
                    put("sampleRate", VOICE_UPLINK_SAMPLE_RATE)
                    put("frameMs", 20)
                }
                putJsonObject("downlink") {
                    putJsonArray("codecs") {
                        val added = add(JsonPrimitive("pcm16"))
                        check(added)
                    }
                    put("sampleRate", VOICE_DOWNLINK_SAMPLE_RATE)
                }
            }
            putJsonObject("features") {
                put("hwAec", caps.hwAec)
                put("localVad", caps.localVad)
                put("deviceTts", caps.deviceTts)
            }
        })
    }

    private suspend fun DefaultClientWebSocketSession.sendBind(mode: VoiceMode, sessionId: String?, listenOnly: Boolean) {
        sendJsonDirect(buildJsonObject {
            put("type", "session.bind")
            put("mode", mode.wire)
            if (!sessionId.isNullOrEmpty()) put("sessionId", sessionId)
            if (listenOnly) put("listenOnly", true)
        })
    }

    private suspend fun DefaultClientWebSocketSession.sendRead(read: PendingRead) {
        sendJsonDirect(buildJsonObject {
            put("type", "output.read")
            if (!read.sessionId.isNullOrEmpty()) put("sessionId", read.sessionId)
            if (!read.turnId.isNullOrEmpty()) put("turnId", read.turnId)
            if (!read.rowKey.isNullOrEmpty()) put("rowKey", read.rowKey)
            if (!read.text.isNullOrEmpty()) put("text", read.text)
            if (!read.voice.isNullOrEmpty()) put("voice", read.voice)
        })
    }

    private suspend fun DefaultClientWebSocketSession.sendJsonDirect(obj: JsonObject) {
        send(Frame.Text(obj.toString()))
    }

    private fun sendJson(obj: JsonObject) {
        controlOut.trySend(Frame.Text(obj.toString()))
    }

    private fun drainOutbound() {
        while (controlOut.tryReceive().isSuccess) Unit
        while (audioOut.tryReceive().isSuccess) Unit
    }
}
