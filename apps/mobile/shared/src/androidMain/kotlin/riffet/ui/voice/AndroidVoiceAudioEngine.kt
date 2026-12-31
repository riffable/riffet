package riffet.ui.voice

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AudioEffect
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Process
import android.os.SystemClock
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
import riffet.contracts.VOICE_AEC_WARMUP_MS
import riffet.contracts.VOICE_UPLINK_SAMPLE_RATE
import riffet.shared.AppLog
import java.util.Locale
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread
import kotlin.math.sqrt

private const val ENGINE_TAG = "VoiceAudioEngine"
private const val FRAME_MS = 20
private const val CAPTURE_FRAME_SAMPLES = (VOICE_UPLINK_SAMPLE_RATE * FRAME_MS) / 1000 // 320 samples = 640 bytes
private const val CAPTURE_FRAME_BYTES = CAPTURE_FRAME_SAMPLES * 2
private const val TTS_INIT_TIMEOUT_MS = 5_000L

// AOSP built-in software effect UUIDs blocklisted by WebRTC (`WebRtcAudioEffects.java`).
private val AOSP_SW_AEC_UUID = UUID.fromString("bb392ec0-8d4d-11e0-a896-0002a5d5c51b")
private val AOSP_SW_NS_UUID = UUID.fromString("c06c8400-8e06-11e0-9cb6-0002a5d5c51b")

/**
 * Optional hook registered by `:androidApp` to start/stop `VoiceCallService` (`microphone` FGS)
 * during explicit full-duplex `Call` sessions without inverting module dependencies.
 */
object VoiceCallForegroundBridge {
    @Volatile var setActive: ((Context, Boolean) -> Unit)? = null
}

/**
 * Android full-duplex audio engine (`docs/design/full-duplex-voice.md` §4).
 *
 * Uses Java `AudioRecord` + `AudioTrack` (`PERFORMANCE_MODE_NONE` so HAL AEC is never bypassed),
 * verified hardware AEC/NS/AGC, single-owner `AudioTrack` thread (eliminating blocking write/pause
 * deadlocks), explicit `AudioRecord.stop()` before teardown join, authoritative
 * `AudioTrack.getPlaybackHeadPosition()` playhead reporting, instant `setVolume()` ducking,
 * and generation-scoped session-reused device `TextToSpeech` fallback.
 */
class AndroidVoiceAudioEngine(
    private val context: Context,
    private val requestMicPermission: (() -> Unit)? = null,
    private val vad: LocalVad = AdaptiveLocalVad(),
) : VoiceAudioEngine {
    private val router = AndroidAudioRouter(context.applicationContext)
    private val running = AtomicBoolean(false)
    private val speaking = AtomicBoolean(false)
    private val muted = AtomicBoolean(false)
    private val bargeInSent = AtomicBoolean(false)
    private val speakingStartedAtMs = AtomicLong(0L)
    private val hwAecVerified = AtomicBoolean(false)

    private val lifecycleLock = Any()
    private var mode: VoiceAudioMode = VoiceAudioMode.Idle
    private var fgsActive: Boolean = false
    private var sampleRateOut: Int = 24_000
    private var callbacks: VoiceAudioCallbacks? = null

    private var captureThread: Thread? = null
    private val recordLock = Any()
    private var activeRecord: AudioRecord? = null
    private var recordStopped = false

    private var playbackThread: Thread? = null
    private val playbackQueue = LinkedBlockingQueue<PlaybackCommand>()
    private val playTrackLock = Any()
    @Volatile private var activeTrack: AudioTrack? = null
    private val flushRequested = AtomicBoolean(false)
    private val writtenFrames = AtomicLong(0L)
    private val baseHeadFrames = AtomicLong(0L)
    private val lastEnqueuedSeq = AtomicInteger(0)

    // Session-reused device TextToSpeech on a single serial worker so QUEUE_ADD preserves exact segment order.
    // Lazy so sessions that never use device TTS spawn zero threads.
    private val ttsLock = Any()
    private var ttsExecutor: java.util.concurrent.ExecutorService? = null
    private var ttsReleased = false
    private var tts: TextToSpeech? = null
    private var ttsReady = false

    private fun ensureTtsExecutor(): java.util.concurrent.ExecutorService? = synchronized(ttsLock) {
        if (ttsReleased) return null
        ttsExecutor ?: Executors.newSingleThreadExecutor { r ->
            Thread(r, "riffet-device-tts").apply { isDaemon = true }
        }.also { ttsExecutor = it }
    }

    private sealed class PlaybackCommand {
        data class Pcm(val seq: Int, val bytes: ByteArray) : PlaybackCommand()
        data class Duck(val ducked: Boolean) : PlaybackCommand()
        data object Finish : PlaybackCommand()
        data object Flush : PlaybackCommand()
        data object Shutdown : PlaybackCommand()
    }

    override fun capabilities(): VoiceAudioCapabilities =
        VoiceAudioCapabilities(hwAec = hwAecVerified.get() || hasVerifiedHardwareAecDescriptor(), localVad = true, deviceTts = true)

    override fun start(
        mode: VoiceAudioMode,
        sampleRateOut: Int,
        callbacks: VoiceAudioCallbacks,
        keepAliveInBackground: Boolean,
    ): Boolean = synchronized(lifecycleLock) {
        closeLocked()
        if (mode == VoiceAudioMode.Idle) return true
        val needsMic = mode == VoiceAudioMode.DictationOnly || mode == VoiceAudioMode.FullDuplex
        if (needsMic && context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestMicPermission?.invoke()
            return false
        }
        this.mode = mode
        this.sampleRateOut = sampleRateOut
        this.callbacks = callbacks
        vad.reset()
        playbackQueue.clear()
        flushRequested.set(false)
        running.set(true)
        muted.set(false)
        speaking.set(false)
        bargeInSent.set(false)
        router.activate(mode, callbacks)

        if (keepAliveInBackground && mode == VoiceAudioMode.FullDuplex) {
            fgsActive = true
            VoiceCallForegroundBridge.setActive?.invoke(context.applicationContext, true)
        }
        if (mode == VoiceAudioMode.MediaPlayback || mode == VoiceAudioMode.FullDuplex) {
            startPlaybackThread(mode, sampleRateOut)
        }
        if (needsMic) {
            startCaptureThread(mode)
        }
        return true
    }

    override fun enqueuePcm(seq: Int, pcm: ByteArray) {
        if (!running.get() || pcm.isEmpty()) return
        flushRequested.set(false)
        lastEnqueuedSeq.set(seq)
        playbackQueue.offer(PlaybackCommand.Pcm(seq, pcm))
    }

    override fun finishPlayback() {
        if (!running.get()) return
        playbackQueue.offer(PlaybackCommand.Finish)
    }

    override fun speakDeviceSegment(gen: Int, seq: Int, text: String) {
        if (!running.get()) return
        if (text.isBlank()) {
            callbacks?.onDeviceUtteranceDone(gen, seq, true)
            return
        }
        val exec = ensureTtsExecutor() ?: return
        exec.execute {
            if (!running.get()) return@execute
            val engine = ensureTts()
            if (engine == null || !running.get()) {
                callbacks?.onDeviceUtteranceDone(gen, seq, false)
                return@execute
            }
            val locale = when {
                text.any { it in '\u3400'..'\u9fff' } -> Locale.SIMPLIFIED_CHINESE
                text.any { it in 'A'..'Z' || it in 'a'..'z' } -> Locale.US
                else -> Locale.getDefault()
            }
            selectOfflineVoice(engine, locale)
            val utteranceId = "$gen:$seq"
            val rc = synchronized(ttsLock) {
                if (!running.get()) TextToSpeech.ERROR
                else engine.speak(text, TextToSpeech.QUEUE_ADD, null, utteranceId)
            }
            if (rc != TextToSpeech.SUCCESS) {
                callbacks?.onDeviceUtteranceDone(gen, seq, false)
            }
        }
    }

    override fun setDucked(ducked: Boolean) {
        if (!ducked) {
            // Re-arm barge-in detection after a false interruption recovers cleanly.
            bargeInSent.set(false)
        }
        synchronized(playTrackLock) {
            runCatching { activeTrack?.setVolume(if (ducked) 0.15f else 1.0f) }
        }
        playbackQueue.offer(PlaybackCommand.Duck(ducked))
    }

    override fun stopPlayback(): VoicePlaybackStats {
        val stats = playbackStats()
        flushRequested.set(true)
        playbackQueue.clear()
        playbackQueue.offer(PlaybackCommand.Flush)
        // Only interrupt a potentially blocked write via pause() when already playing; Flush on playbackThread resets state.
        synchronized(playTrackLock) {
            val track = activeTrack
            if (track != null && track.state == AudioTrack.STATE_INITIALIZED && track.playState == AudioTrack.PLAYSTATE_PLAYING) {
                runCatching { track.pause() }
            }
        }
        synchronized(ttsLock) { runCatching { tts?.stop() } }
        bargeInSent.set(false)
        router.setMediaFocusNeeded(false)
        router.setKeepaliveNeeded(true)
        return stats
    }

    override fun playbackStats(): VoicePlaybackStats {
        val written = writtenFrames.get()
        val head = synchronized(playTrackLock) {
            val track = activeTrack
            if (track != null && track.state == AudioTrack.STATE_INITIALIZED) {
                (track.playbackHeadPosition.toLong() and 0xffffffffL) - baseHeadFrames.get()
            } else {
                0L
            }
        }.coerceIn(0L, written)
        val rate = sampleRateOut.coerceAtLeast(8_000)
        val playedMs = ((head * 1000L) / rate).toInt().coerceAtLeast(0)
        val bufferedMs = (((written - head).coerceAtLeast(0L) * 1000L) / rate).toInt()
        return VoicePlaybackStats(playedMs = playedMs, bufferedMs = bufferedMs, playedSeq = lastEnqueuedSeq.get())
    }

    override fun setSpeaking(speaking: Boolean) {
        val prev = this.speaking.getAndSet(speaking)
        if (speaking && !prev) {
            speakingStartedAtMs.set(SystemClock.elapsedRealtime())
            bargeInSent.set(false)
            router.setMediaFocusNeeded(true)
            router.setKeepaliveNeeded(false)
        } else if (!speaking) {
            bargeInSent.set(false)
            router.setMediaFocusNeeded(false)
            router.setKeepaliveNeeded(true)
        }
    }

    override fun setMuted(muted: Boolean) {
        this.muted.set(muted)
    }

    override fun close() = synchronized(lifecycleLock) { closeLocked() }

    private fun closeLocked() {
        running.set(false)
        speaking.set(false)
        bargeInSent.set(false)
        hwAecVerified.set(false)
        flushRequested.set(true)

        // Unblock AudioRecord.read() and AudioTrack.write() immediately before joining worker threads.
        synchronized(recordLock) {
            if (!recordStopped) {
                recordStopped = true
                runCatching { activeRecord?.stop() }
            }
        }
        synchronized(playTrackLock) {
            val track = activeTrack
            if (track != null && track.state == AudioTrack.STATE_INITIALIZED) {
                runCatching {
                    track.pause()
                    track.flush()
                }
            }
        }

        val cap = captureThread
        val play = playbackThread
        captureThread = null
        playbackThread = null
        playbackQueue.clear()
        if (play != null) playbackQueue.offer(PlaybackCommand.Shutdown)

        cap?.let { t -> runCatching { t.join(500) } }
        play?.let { t -> runCatching { t.join(500) } }

        synchronized(ttsLock) {
            runCatching { tts?.stop() }
            runCatching { tts?.shutdown() }
            tts = null
            ttsReady = false
        }
        if (fgsActive) {
            fgsActive = false
            VoiceCallForegroundBridge.setActive?.invoke(context.applicationContext, false)
        }
        router.deactivate()
        mode = VoiceAudioMode.Idle
        callbacks = null
    }

    fun release() {
        close()
        synchronized(ttsLock) {
            ttsReleased = true
            ttsExecutor?.shutdownNow()
            ttsExecutor = null
        }
        router.release()
    }

    @SuppressLint("MissingPermission")
    private fun startCaptureThread(activeMode: VoiceAudioMode) {
        val fullDuplex = activeMode == VoiceAudioMode.FullDuplex
        val source = if (fullDuplex) {
            MediaRecorder.AudioSource.VOICE_COMMUNICATION
        } else {
            MediaRecorder.AudioSource.VOICE_RECOGNITION
        }
        captureThread = thread(name = "riffet-voice-mic") {
            Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
            val minBuf = AudioRecord.getMinBufferSize(
                VOICE_UPLINK_SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
            if (minBuf <= 0) {
                callbacks?.onAudioInterrupted(VoiceAudioInterruptReason.AudioError)
                return@thread
            }
            val record = runCatching {
                AudioRecord(
                    source,
                    VOICE_UPLINK_SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    maxOf(minBuf * 2, CAPTURE_FRAME_BYTES * 8),
                )
            }.getOrNull()
            if (record == null || record.state != AudioRecord.STATE_INITIALIZED) {
                record?.release()
                callbacks?.onAudioInterrupted(VoiceAudioInterruptReason.AudioError)
                return@thread
            }
            synchronized(recordLock) {
                activeRecord = record
                recordStopped = false
            }

            var aec: AcousticEchoCanceler? = null
            var ns: NoiseSuppressor? = null
            var agc: AutomaticGainControl? = null
            if (fullDuplex) {
                aec = attachVerifiedHardwareAec(record.audioSessionId)
                hwAecVerified.set(aec != null)
                ns = attachVerifiedHardwareNs(record.audioSessionId)
                agc = runCatching {
                    if (AutomaticGainControl.isAvailable()) {
                        AutomaticGainControl.create(record.audioSessionId)?.apply { enabled = true }
                    } else null
                }.getOrNull()
            }

            val shorts = ShortArray(CAPTURE_FRAME_SAMPLES)
            val startedMs = SystemClock.elapsedRealtime()
            try {
                record.startRecording()
                while (running.get()) {
                    var filled = 0
                    while (running.get() && filled < CAPTURE_FRAME_SAMPLES) {
                        val n = record.read(shorts, filled, CAPTURE_FRAME_SAMPLES - filled)
                        if (n < 0) {
                            if (running.get()) callbacks?.onAudioInterrupted(VoiceAudioInterruptReason.AudioError)
                            return@thread
                        }
                        filled += n
                    }
                    if (!running.get()) break
                    val bytes = ByteArray(CAPTURE_FRAME_BYTES)
                    var sumSq = 0.0
                    for (i in 0 until CAPTURE_FRAME_SAMPLES) {
                        val v = shorts[i].toInt()
                        bytes[i * 2] = v.toByte()
                        bytes[i * 2 + 1] = (v shr 8).toByte()
                        val unit = v / 32768.0
                        sumSq += unit * unit
                    }
                    val rms = sqrt(sumSq / CAPTURE_FRAME_SAMPLES).toFloat()
                    val isPlaying = speaking.get()
                    val vadHit = !muted.get() && vad.isSpeech(bytes, rms, isPlaying)
                    val ts = (SystemClock.elapsedRealtime() - startedMs).toInt()

                    if (fullDuplex && isPlaying && vadHit && !bargeInSent.get()) {
                        val elapsed = SystemClock.elapsedRealtime() - speakingStartedAtMs.get()
                        if (elapsed >= VOICE_AEC_WARMUP_MS && bargeInSent.compareAndSet(false, true)) {
                            val stats = playbackStats()
                            callbacks?.onBargeInCandidate(stats.playedMs, stats.playedSeq)
                        }
                    }
                    // Continuous uplink streaming: every frame is sent once without pre-roll duplication.
                    callbacks?.onCaptureFrame(bytes, rms, vadHit, ts)
                }
            } catch (error: Exception) {
                AppLog.log(ENGINE_TAG, "capture failed: ${error.message}")
                if (running.get()) callbacks?.onAudioInterrupted(VoiceAudioInterruptReason.AudioError)
            } finally {
                synchronized(recordLock) {
                    if (!recordStopped) {
                        recordStopped = true
                        runCatching { record.stop() }
                    }
                    if (activeRecord === record) activeRecord = null
                }
                runCatching { aec?.release() }
                runCatching { ns?.release() }
                runCatching { agc?.release() }
                runCatching { record.release() }
            }
        }
    }

    private fun startPlaybackThread(activeMode: VoiceAudioMode, rate: Int) {
        val fullDuplex = activeMode == VoiceAudioMode.FullDuplex
        playbackThread = thread(name = "riffet-voice-spk") {
            Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
            val usage = if (fullDuplex) AudioAttributes.USAGE_VOICE_COMMUNICATION else AudioAttributes.USAGE_MEDIA
            val minBuf = AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
            val track = runCatching {
                // Explicitly avoid PERFORMANCE_MODE_LOW_LATENCY so Android HAL DSP AEC is never bypassed.
                AudioTrack.Builder()
                    .setAudioAttributes(
                        AudioAttributes.Builder()
                            .setUsage(usage)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build(),
                    )
                    .setAudioFormat(
                        AudioFormat.Builder()
                            .setSampleRate(rate)
                            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .build(),
                    )
                    .setTransferMode(AudioTrack.MODE_STREAM)
                    .setBufferSizeInBytes(maxOf(minBuf * 2, (rate * 2 * 80) / 1000))
                    .build()
            }.getOrNull()
            if (track == null || track.state != AudioTrack.STATE_INITIALIZED) {
                track?.release()
                callbacks?.onAudioInterrupted(VoiceAudioInterruptReason.AudioError)
                return@thread
            }
            synchronized(playTrackLock) {
                activeTrack = track
                writtenFrames.set(0L)
                baseHeadFrames.set(0L)
            }
            try {
                while (running.get()) {
                    val cmd = playbackQueue.poll(100, TimeUnit.MILLISECONDS) ?: continue
                    when (cmd) {
                        is PlaybackCommand.Shutdown -> break
                        is PlaybackCommand.Duck -> {
                            runCatching { track.setVolume(if (cmd.ducked) 0.15f else 1.0f) }
                        }
                        is PlaybackCommand.Flush -> {
                            flushRequested.set(false)
                            synchronized(playTrackLock) {
                                runCatching {
                                    track.pause()
                                    track.flush()
                                    track.setVolume(1.0f)
                                }
                                writtenFrames.set(0L)
                                baseHeadFrames.set(0L)
                            }
                        }
                        is PlaybackCommand.Finish -> {
                            if (flushRequested.get()) continue
                            val tail = ByteArray((rate * 2 * 40) / 1000)
                            val targetFrames = writtenFrames.get()
                            runCatching {
                                track.write(tail, 0, tail.size, AudioTrack.WRITE_BLOCKING)
                                track.stop()
                            }
                            val deadline = SystemClock.elapsedRealtime() + 8_000L
                            var maxSeenHead = 0L
                            while (running.get() && !flushRequested.get() && playbackQueue.isEmpty() && SystemClock.elapsedRealtime() < deadline) {
                                if (track.playState == AudioTrack.PLAYSTATE_STOPPED) break
                                val rawHead = track.playbackHeadPosition.toLong() and 0xffffffffL
                                val head = rawHead - baseHeadFrames.get()
                                if (head >= targetFrames || (maxSeenHead > 0L && rawHead == 0L)) break
                                if (head > maxSeenHead) maxSeenHead = head
                                Thread.sleep(25)
                            }
                            synchronized(playTrackLock) {
                                runCatching { track.flush() }
                                writtenFrames.set(0L)
                                baseHeadFrames.set(0L)
                            }
                            if (running.get() && !flushRequested.get() && playbackQueue.isEmpty()) {
                                callbacks?.onPlaybackDrained()
                            }
                        }
                        is PlaybackCommand.Pcm -> {
                            if (flushRequested.get()) continue
                            if (track.playState != AudioTrack.PLAYSTATE_PLAYING) {
                                track.play()
                                synchronized(playTrackLock) {
                                    baseHeadFrames.set(track.playbackHeadPosition.toLong() and 0xffffffffL)
                                    writtenFrames.set(0L)
                                }
                            }
                            val written = track.write(cmd.bytes, 0, cmd.bytes.size, AudioTrack.WRITE_BLOCKING)
                            if (written > 0 && !flushRequested.get()) {
                                writtenFrames.addAndGet((written / 2).toLong())
                            }
                        }
                    }
                }
            } catch (error: Exception) {
                AppLog.log(ENGINE_TAG, "playback failed: ${error.message}")
            } finally {
                synchronized(playTrackLock) {
                    activeTrack = null
                }
                runCatching {
                    track.pause()
                    track.flush()
                    track.release()
                }
            }
        }
    }

    private fun hasVerifiedHardwareAecDescriptor(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false
        val descriptors = runCatching { AudioEffect.queryEffects() }.getOrNull() ?: return false
        return descriptors.any { it.type == AudioEffect.EFFECT_TYPE_AEC && it.uuid != AOSP_SW_AEC_UUID }
    }

    private fun attachVerifiedHardwareAec(sessionId: Int): AcousticEchoCanceler? {
        if (!hasVerifiedHardwareAecDescriptor()) return null
        return runCatching {
            val effect = AcousticEchoCanceler.create(sessionId) ?: return null
            if (effect.setEnabled(true) == AudioEffect.SUCCESS && effect.enabled) effect
            else { effect.release(); null }
        }.onFailure { AppLog.log(ENGINE_TAG, "HW AEC init failed: ${it.message}") }.getOrNull()
    }

    private fun attachVerifiedHardwareNs(sessionId: Int): NoiseSuppressor? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return null
        val descriptors = runCatching { AudioEffect.queryEffects() }.getOrNull() ?: return null
        if (descriptors.none { it.type == AudioEffect.EFFECT_TYPE_NS && it.uuid != AOSP_SW_NS_UUID }) return null
        return runCatching {
            val effect = NoiseSuppressor.create(sessionId) ?: return null
            if (effect.setEnabled(true) == AudioEffect.SUCCESS && effect.enabled) effect
            else { effect.release(); null }
        }.getOrNull()
    }

    private fun parseUtterance(id: String?): Pair<Int, Int>? {
        val parts = id?.split(':') ?: return null
        if (parts.size != 2) return null
        val gen = parts[0].toIntOrNull() ?: return null
        val seq = parts[1].toIntOrNull() ?: return null
        return gen to seq
    }

    private fun ensureTts(): TextToSpeech? {
        synchronized(ttsLock) {
            if (!running.get()) return null
            if (tts != null && ttsReady) return tts
        }
        val readyLatch = CountDownLatch(1)
        var statusOk = false
        val created = TextToSpeech(context.applicationContext) { status ->
            statusOk = status == TextToSpeech.SUCCESS
            readyLatch.countDown()
        }
        readyLatch.await(TTS_INIT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        if (!statusOk || !running.get()) {
            runCatching { created.shutdown() }
            return null
        }
        created.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) = Unit
            override fun onDone(utteranceId: String?) {
                parseUtterance(utteranceId)?.let { (gen, seq) -> callbacks?.onDeviceUtteranceDone(gen, seq, true) }
            }
            @Deprecated("Deprecated in Java")
            override fun onError(utteranceId: String?) {
                parseUtterance(utteranceId)?.let { (gen, seq) -> callbacks?.onDeviceUtteranceDone(gen, seq, false) }
            }
            override fun onError(utteranceId: String?, errorCode: Int) {
                parseUtterance(utteranceId)?.let { (gen, seq) -> callbacks?.onDeviceUtteranceDone(gen, seq, false) }
            }
        })
        synchronized(ttsLock) {
            if (!running.get()) {
                runCatching { created.shutdown() }
                return null
            }
            tts?.shutdown()
            tts = created
            ttsReady = true
            return created
        }
    }

    private fun selectOfflineVoice(engine: TextToSpeech, target: Locale) {
        val langs = setOf(target.language, target.isO3Language)
        val countries = setOf(target.country, target.isO3Country)
        val candidate = engine.voices.orEmpty()
            .filter { !it.isNetworkConnectionRequired && it.locale.language in langs }
            .sortedWith(compareByDescending<Voice> { it.locale.country in countries }.thenByDescending { it.quality })
            .firstOrNull()
        if (candidate != null) runCatching { engine.voice = candidate }
    }
}
