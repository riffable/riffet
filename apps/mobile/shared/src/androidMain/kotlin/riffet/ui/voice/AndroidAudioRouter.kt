package riffet.ui.voice

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecordingConfiguration
import android.media.AudioTrack
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import riffet.shared.AppLog
import java.util.concurrent.Executor

private const val ROUTER_TAG = "VoiceRouter"

/**
 * Single-threaded Android audio mode, AudioFocus, API 31+ communication device router,
 * `isClientSilenced` monitor, and 6-second silent `MODE_STATIC` keepalive
 * (`docs/design/full-duplex-voice.md` §4).
 */
internal class AndroidAudioRouter(private val context: Context) {
    // Lazy so opening a session in TEXT mode performs zero Binder lookups and spawns zero threads.
    private val audioManager by lazy { context.getSystemService(Context.AUDIO_SERVICE) as AudioManager }
    private val workerLock = Any()
    private var workerThread: HandlerThread? = null
    private var workerHandler: Handler? = null
    private var released = false
    private val executor = Executor { post(it) }

    private fun post(task: Runnable) {
        val h = synchronized(workerLock) {
            if (released) return
            workerHandler ?: HandlerThread("riffet-voice-router").also { t ->
                t.start()
                workerThread = t
                workerHandler = Handler(t.looper)
            }.let { workerHandler!! }
        }
        h.post(task)
    }

    private fun postIfStarted(task: Runnable) {
        val h = synchronized(workerLock) { workerHandler } ?: return
        h.post(task)
    }

    private var activeMode: VoiceAudioMode = VoiceAudioMode.Idle
    private var previousAudioMode: Int? = null
    private var focusRequest: AudioFocusRequest? = null
    private var desiredDeviceId: Int? = null
    private var keepaliveTrack: AudioTrack? = null
    private var noisyRegistered = false
    private var callbacks: VoiceAudioCallbacks? = null

    private var commDeviceListener: Any? = null
    private var modeChangedListener: Any? = null
    private var recordingCallback: AudioManager.AudioRecordingCallback? = null

    private val noisyReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) {
                postIfStarted {
                    if (activeMode != VoiceAudioMode.Idle) {
                        callbacks?.onAudioInterrupted(VoiceAudioInterruptReason.RouteNoisy)
                    }
                }
            }
        }
    }

    private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
        when (change) {
            AudioManager.AUDIOFOCUS_LOSS,
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT,
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
                if (activeMode != VoiceAudioMode.Idle) {
                    callbacks?.onAudioInterrupted(VoiceAudioInterruptReason.FocusLoss)
                }
            }
        }
    }

    fun activate(mode: VoiceAudioMode, cb: VoiceAudioCallbacks) {
        if (mode == VoiceAudioMode.Idle) {
            deactivate()
            return
        }
        post {
            deactivateLocked()
            activeMode = mode
            callbacks = cb
            // MediaPlayback (voice output only) acquires AudioFocus lazily when speech starts
            // so sitting idle in TEXT_VOICE never ducks background media or fights dictation.
            if (mode != VoiceAudioMode.MediaPlayback) {
                requestFocusLocked(mode)
            }
            registerNoisyLocked()
            registerRecordingSilenceLocked()
            if (mode == VoiceAudioMode.FullDuplex) {
                previousAudioMode = audioManager.mode
                runCatching { audioManager.mode = AudioManager.MODE_IN_COMMUNICATION }
                    .onFailure { AppLog.log(ROUTER_TAG, "setMode failed: ${it.message}") }
                selectBestCommunicationDeviceLocked()
                registerRoutingWatchersLocked()
                startKeepaliveLocked()
            }
        }
    }

    /** Acquire or release AudioFocus lazily for `MediaPlayback` sessions around active speech. */
    fun setMediaFocusNeeded(needed: Boolean) {
        postIfStarted {
            if (activeMode != VoiceAudioMode.MediaPlayback) return@postIfStarted
            if (needed) {
                if (focusRequest == null) requestFocusLocked(VoiceAudioMode.MediaPlayback)
            } else {
                abandonFocusLocked()
            }
        }
    }

    /** Call when TTS audio pauses/stops in FullDuplex so Android 11+ does not drop `MODE_IN_COMMUNICATION` after 6s. */
    fun setKeepaliveNeeded(needed: Boolean) {
        postIfStarted {
            if (activeMode != VoiceAudioMode.FullDuplex) return@postIfStarted
            if (needed) startKeepaliveLocked() else stopKeepaliveLocked()
        }
    }

    fun deactivate() {
        postIfStarted { deactivateLocked() }
    }

    fun release() {
        val pair = synchronized(workerLock) {
            released = true
            val t = workerThread
            val h = workerHandler
            workerThread = null
            workerHandler = null
            if (t != null && h != null) t to h else null
        } ?: return
        val (t, h) = pair
        h.post {
            deactivateLocked()
            t.quitSafely()
        }
    }

    private fun deactivateLocked() {
        stopKeepaliveLocked()
        unregisterRoutingWatchersLocked()
        unregisterRecordingSilenceLocked()
        unregisterNoisyLocked()
        if (activeMode == VoiceAudioMode.FullDuplex) {
            if (Build.VERSION.SDK_INT >= 31) {
                runCatching { audioManager.clearCommunicationDevice() }
            } else {
                @Suppress("DEPRECATION")
                runCatching { audioManager.isSpeakerphoneOn = false }
            }
            previousAudioMode?.let { prev ->
                runCatching { audioManager.mode = prev }
            }
            previousAudioMode = null
            desiredDeviceId = null
        }
        abandonFocusLocked()
        activeMode = VoiceAudioMode.Idle
        callbacks = null
    }

    private fun requestFocusLocked(mode: VoiceAudioMode) {
        val usage = if (mode == VoiceAudioMode.FullDuplex) {
            AudioAttributes.USAGE_VOICE_COMMUNICATION
        } else {
            AudioAttributes.USAGE_MEDIA
        }
        val gain = if (mode == VoiceAudioMode.MediaPlayback) {
            AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK
        } else {
            AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE
        }
        if (Build.VERSION.SDK_INT >= 26) {
            val attrs = AudioAttributes.Builder()
                .setUsage(usage)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build()
            val req = AudioFocusRequest.Builder(gain)
                .setAudioAttributes(attrs)
                .setOnAudioFocusChangeListener(focusListener, synchronized(workerLock) { workerHandler } ?: Handler(android.os.Looper.getMainLooper()))
                .build()
            focusRequest = req
            runCatching { audioManager.requestAudioFocus(req) }
        } else {
            @Suppress("DEPRECATION")
            runCatching {
                audioManager.requestAudioFocus(
                    focusListener,
                    if (mode == VoiceAudioMode.FullDuplex) AudioManager.STREAM_VOICE_CALL else AudioManager.STREAM_MUSIC,
                    gain,
                )
            }
        }
    }

    private fun abandonFocusLocked() {
        if (Build.VERSION.SDK_INT >= 26) {
            focusRequest?.let { req -> runCatching { audioManager.abandonAudioFocusRequest(req) } }
            focusRequest = null
        } else {
            @Suppress("DEPRECATION")
            runCatching { audioManager.abandonAudioFocus(focusListener) }
        }
    }

    private fun selectBestCommunicationDeviceLocked() {
        if (Build.VERSION.SDK_INT >= 31) {
            val available = runCatching { audioManager.availableCommunicationDevices }.getOrDefault(emptyList())
            val best = pickPreferredDevice(available)
            if (best != null) {
                desiredDeviceId = best.id
                runCatching { audioManager.setCommunicationDevice(best) }
                    .onFailure { AppLog.log(ROUTER_TAG, "setCommunicationDevice failed: ${it.message}") }
            }
        } else {
            // Pre-API 31: default to speakerphone unless a wired headset is present (avoid tiny earpiece).
            @Suppress("DEPRECATION")
            val wired = audioManager.isWiredHeadsetOn
            @Suppress("DEPRECATION")
            runCatching { audioManager.isSpeakerphoneOn = !wired }
        }
    }

    private fun pickPreferredDevice(devices: List<AudioDeviceInfo>): AudioDeviceInfo? {
        // Priority: BLE/BT headset (excluding A2DP & smartwatches) > Wired/USB > Builtin Speaker > Earpiece.
        fun isWatch(info: AudioDeviceInfo): Boolean =
            info.productName?.toString()?.contains(" watch", ignoreCase = true) == true

        val bt = devices.firstOrNull { info ->
            !isWatch(info) && (
                info.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
                    (Build.VERSION.SDK_INT >= 31 && info.type == AudioDeviceInfo.TYPE_BLE_HEADSET) ||
                    info.type == AudioDeviceInfo.TYPE_HEARING_AID
                )
        }
        if (bt != null) return bt
        val wired = devices.firstOrNull { info ->
            info.type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
                info.type == AudioDeviceInfo.TYPE_USB_HEADSET ||
                info.type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES
        }
        if (wired != null) return wired
        return devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
            ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE }
    }

    private var routeRetries = 0

    private fun registerRoutingWatchersLocked() {
        routeRetries = 0
        if (Build.VERSION.SDK_INT >= 31) {
            val devListener = AudioManager.OnCommunicationDeviceChangedListener { device ->
                if (activeMode != VoiceAudioMode.FullDuplex) return@OnCommunicationDeviceChangedListener
                val available = runCatching { audioManager.availableCommunicationDevices }.getOrDefault(emptyList())
                val best = pickPreferredDevice(available) ?: return@OnCommunicationDeviceChangedListener
                if (device == null || device.id != best.id) {
                    if (routeRetries < 3) {
                        routeRetries++
                        desiredDeviceId = best.id
                        runCatching { audioManager.setCommunicationDevice(best) }
                    }
                } else {
                    routeRetries = 0
                    desiredDeviceId = device.id
                }
            }
            commDeviceListener = devListener
            runCatching { audioManager.addOnCommunicationDeviceChangedListener(executor, devListener) }

            val mListener = AudioManager.OnModeChangedListener { mode ->
                // Never hijack incoming cellular ring/call audio modes.
                if (activeMode == VoiceAudioMode.FullDuplex &&
                    mode != AudioManager.MODE_IN_COMMUNICATION &&
                    mode != AudioManager.MODE_RINGTONE &&
                    mode != AudioManager.MODE_IN_CALL
                ) {
                    runCatching { audioManager.mode = AudioManager.MODE_IN_COMMUNICATION }
                }
            }
            modeChangedListener = mListener
            runCatching { audioManager.addOnModeChangedListener(executor, mListener) }
        }
    }

    private fun unregisterRoutingWatchersLocked() {
        if (Build.VERSION.SDK_INT >= 31) {
            (commDeviceListener as? AudioManager.OnCommunicationDeviceChangedListener)?.let {
                runCatching { audioManager.removeOnCommunicationDeviceChangedListener(it) }
            }
            (modeChangedListener as? AudioManager.OnModeChangedListener)?.let {
                runCatching { audioManager.removeOnModeChangedListener(it) }
            }
        }
        commDeviceListener = null
        modeChangedListener = null
    }

    private fun registerRecordingSilenceLocked() {
        if (Build.VERSION.SDK_INT < 29) return
        val cb = object : AudioManager.AudioRecordingCallback() {
            override fun onRecordingConfigChanged(configs: List<AudioRecordingConfiguration>) {
                if (activeMode == VoiceAudioMode.Idle) return
                val silenced = configs.isNotEmpty() && configs.all { it.isClientSilenced }
                callbacks?.onMicSilencedChanged(silenced)
            }
        }
        recordingCallback = cb
        runCatching { audioManager.registerAudioRecordingCallback(cb, synchronized(workerLock) { workerHandler }) }
    }

    private fun unregisterRecordingSilenceLocked() {
        recordingCallback?.let { cb ->
            runCatching { audioManager.unregisterAudioRecordingCallback(cb) }
        }
        recordingCallback = null
    }

    private fun registerNoisyLocked() {
        if (noisyRegistered) return
        runCatching {
            val filter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
            if (Build.VERSION.SDK_INT >= 33) {
                context.registerReceiver(noisyReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                @Suppress("UnspecifiedRegisterReceiverFlag")
                context.registerReceiver(noisyReceiver, filter)
            }
            noisyRegistered = true
        }
    }

    private fun unregisterNoisyLocked() {
        if (!noisyRegistered) return
        runCatching { context.unregisterReceiver(noisyReceiver) }
        noisyRegistered = false
    }

    /**
     * LiveKit `CommunicationWorkaround`: loop a tiny silent `MODE_STATIC` track so Android 11+
     * does not silently reset `MODE_IN_COMMUNICATION` after 6 seconds of silence.
     */
    private fun startKeepaliveLocked() {
        if (keepaliveTrack != null) return
        runCatching {
            val frames = 1600 // 100 ms @ 16 kHz mono PCM16
            val silence = ByteArray(frames * 2)
            val track = AudioTrack.Builder()
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build(),
                )
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setSampleRate(16_000)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .build(),
                )
                .setTransferMode(AudioTrack.MODE_STATIC)
                .setBufferSizeInBytes(silence.size)
                .build()
            if (track.state != AudioTrack.STATE_INITIALIZED) {
                track.release()
                return
            }
            try {
                track.write(silence, 0, silence.size)
                track.setLoopPoints(0, frames, -1)
                track.play()
                keepaliveTrack = track
            } catch (error: Exception) {
                runCatching { track.release() }
                throw error
            }
        }
    }

    private fun stopKeepaliveLocked() {
        val track = keepaliveTrack ?: return
        keepaliveTrack = null
        runCatching {
            if (track.state == AudioTrack.STATE_INITIALIZED) {
                track.pause()
                track.stop()
            }
            track.release()
        }
    }
}
