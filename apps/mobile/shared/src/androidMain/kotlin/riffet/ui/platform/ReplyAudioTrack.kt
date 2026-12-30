package riffet.ui.platform

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Build
import android.os.Handler
import android.os.Looper
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** One track per read. Main owns the queue and receipts. Only the blocking write runs on IO.
 * ReplySpeech bounds the queued bytes until the playback head actually crosses each marker. */
internal class ReplyAudioTrack(
    private val scope: CoroutineScope,
    sampleRate: Int,
    private val finished: (Long, Boolean) -> Unit,
) : AudioTrack.OnPlaybackPositionUpdateListener {
    private val track = AudioTrack.Builder()
        .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        .setAudioFormat(AudioFormat.Builder().setSampleRate(sampleRate)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
        .setTransferMode(AudioTrack.MODE_STREAM)
        .setBufferSizeInBytes(AudioTrack.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT))
        .build()
    private val waiting = ArrayDeque<Pair<Long, ByteArray>>()
    private val markers = ArrayDeque<Pair<Long, Int>>()
    private var frames = 0
    private var writer: Job? = null
    private var closed = false

    init {
        if (Build.VERSION.SDK_INT >= 31) track.setStartThresholdInFrames(1)
        track.setPlaybackPositionUpdateListener(this, Handler(Looper.getMainLooper()))
    }

    fun enqueue(id: Long, bytes: ByteArray) {
        waiting.addLast(id to bytes)
        if (writer?.isActive == true) return
        writer = scope.launch {
            while (!closed && waiting.isNotEmpty()) {
                val (ticket, pcm) = waiting.removeFirst()
                try {
                    if (track.playState != AudioTrack.PLAYSTATE_PLAYING) track.play()
                    val written = withContext(Dispatchers.IO) {
                        track.write(pcm, 0, pcm.size, AudioTrack.WRITE_BLOCKING)
                    }
                    check(written == pcm.size)
                    frames += written / 2
                    markers.addLast(ticket to frames)
                    acknowledge()
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    if (!closed) finished(ticket, false)
                    return@launch
                }
            }
        }
    }

    private fun acknowledge() {
        while (!closed && markers.isNotEmpty()) {
            val (id, end) = markers.first()
            // Arm before reading the position, covering a marker crossed during the write.
            if (track.setNotificationMarkerPosition(end) != AudioTrack.SUCCESS) {
                finished(id, false)
                return
            }
            if (track.playbackHeadPosition < end) return
            markers.removeFirst()
            finished(id, true)
        }
    }

    override fun onMarkerReached(track: AudioTrack) = acknowledge()
    override fun onPeriodicNotification(track: AudioTrack) = Unit

    fun close() {
        closed = true
        waiting.clear()
        markers.clear()
        writer?.cancel()
        track.setPlaybackPositionUpdateListener(null)
        if (track.state == AudioTrack.STATE_INITIALIZED) {
            track.pause()
            track.flush()
        }
        // pause interrupts a blocking write. Release only after the writer has returned.
        writer?.invokeOnCompletion { track.release() } ?: track.release()
    }
}
