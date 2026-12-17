package riffet.t2;

import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.os.Bundle;
import android.view.Surface;

import java.io.OutputStream;
import java.nio.ByteBuffer;

/**
 * Hardware H.264 encoder backed by {@link MediaCodec} with a {@code COLOR_FormatSurface} input
 * surface. The owning {@code VirtualScreen}/{@code MainScreen} composites into
 * {@link #getInputSurface()} directly (no Bitmap readback); a dedicated drain thread packs every
 * output buffer into a {@link Vs2Frame} and writes it to the media socket.
 *
 * <p>One instance maps to one encoder start and therefore one {@code streamId}; a new stream gets
 * a fresh encoder (and a new streamId). Configuration keys that some OEM codecs reject are set
 * defensively so configure() still succeeds on the common baseline.
 */
final class ScreenEncoder {
    private static final String MIME = MediaFormat.MIMETYPE_VIDEO_AVC;
    private static final long DRAIN_TIMEOUT_US = 10_000L;

    private final OutputStream out;
    private final int streamId;
    private final int width;
    private final int height;
    private final int fps;
    private volatile int bitrate;

    private MediaCodec codec;
    private Surface inputSurface;
    private Thread drainThread;
    private volatile boolean running;
    private volatile long seq;
    private volatile boolean firstFrame = true;
    private volatile boolean configEmitted = false;
    /** Invoked once the drain loop exits for any reason (socket closed / codec error). */
    private final Runnable onTerminated;

    ScreenEncoder(OutputStream out, int streamId, int width, int height,
                  int fps, int bitrate, Runnable onTerminated) {
        this.out = out;
        this.streamId = streamId;
        this.width = width;
        this.height = height;
        this.fps = fps;
        this.bitrate = bitrate;
        this.onTerminated = onTerminated;
    }

    int getStreamId() {
        return streamId;
    }

    int getWidth() {
        return width;
    }

    int getHeight() {
        return height;
    }

    int getFps() {
        return fps;
    }

    int getBitrate() {
        return bitrate;
    }

    /**
     * Configures the codec and creates the input Surface but does not start it. The caller attaches
     * the Surface to the display and sends the JSON handshake before invoking {@link #start()}, so
     * handshake bytes always precede the first VS2 frame on the stream.
     *
     * @return the Surface the display must composite into.
     */
    Surface prepare() throws Exception {
        MediaCodec encoder = MediaCodec.createEncoderByType(MIME);
        try {
            // Rich hints first (Baseline/low-latency/VBR/repeat). Some OEM codecs reject one of
            // these at configure() time rather than ignoring it, so fall back to a fresh codec with
            // the mandatory-only format instead of failing the whole stream.
            encoder.configure(buildFormat(true), null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
        } catch (Throwable richErr) {
            try { encoder.release(); } catch (Throwable ignored) {}
            encoder = MediaCodec.createEncoderByType(MIME);
            try {
                encoder.configure(buildFormat(false), null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            } catch (Throwable plainErr) {
                try { encoder.release(); } catch (Throwable ignored) {}
                throw plainErr;
            }
        }
        try {
            Surface surface = encoder.createInputSurface();
            this.codec = encoder;
            this.inputSurface = surface;
        } catch (Throwable t) {
            try { encoder.release(); } catch (Throwable ignored) {}
            throw t;
        }
        return inputSurface;
    }

    private MediaFormat buildFormat(boolean rich) {
        MediaFormat format = MediaFormat.createVideoFormat(MIME, width, height);
        format.setInteger(MediaFormat.KEY_COLOR_FORMAT,
            MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
        format.setInteger(MediaFormat.KEY_BIT_RATE, bitrate);
        format.setInteger(MediaFormat.KEY_FRAME_RATE, fps);
        format.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2);
        if (!rich) return format;
        // Keep a tiny timeline alive on static screens (~10 fps repeat) so late joiners and the
        // decoder never starve. Some OEMs reject the long key; the plain retry drops it.
        try {
            format.setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 100_000L);
        } catch (Throwable ignored) {
            // Unsupported key type/value on this codec.
        }
        // Baseline = no B-frames, lowest decode latency. Rejected profile/level on some OEMs must
        // not fail configuration; the plain retry drops it and the actual SPS advertises the profile.
        try {
            format.setInteger(MediaFormat.KEY_PROFILE,
                MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline);
        } catch (Throwable ignored) {
            // Ignore.
        }
        try {
            format.setInteger(MediaFormat.KEY_LATENCY, 1);
        } catch (Throwable ignored) {
            // KEY_LATENCY is API 30+; absent on older runtimes.
        }
        try {
            format.setInteger(MediaFormat.KEY_LOW_LATENCY, 1);
        } catch (Throwable ignored) {
            // API 30+ low-latency hint; harmless where unknown.
        }
        try {
            format.setInteger(MediaFormat.KEY_BITRATE_MODE,
                MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_VBR);
        } catch (Throwable ignored) {
            // CBR default on codecs without an explicit mode.
        }
        return format;
    }

    /** Starts the codec and launches the drain thread after the handshake has been flushed. */
    void start() {
        MediaCodec c = codec;
        if (c == null) throw new IllegalStateException("prepare() was not called");
        c.start();
        running = true;
        drainThread = new Thread(this::drainLoop, "riffet-t2-vs2-drain-" + streamId);
        drainThread.setDaemon(true);
        drainThread.start();
    }

    /** Requests an immediate IDR via the runtime parameter (no codec recreation). */
    void requestSyncFrame() {
        MediaCodec c = codec;
        if (c == null) return;
        try {
            Bundle params = new Bundle();
            params.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
            c.setParameters(params);
        } catch (Throwable ignored) {
            // Some OEMs reject the parameter; the 2 s I-frame interval still recovers.
        }
    }

    /** Dynamically updates the target bitrate in bps. Clamped by the caller. */
    void setBitrate(int bps) {
        int clamped = Math.max(300_000, Math.min(bps, 6_000_000));
        bitrate = clamped;
        MediaCodec c = codec;
        if (c == null) return;
        try {
            Bundle params = new Bundle();
            params.putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, clamped);
            c.setParameters(params);
        } catch (Throwable ignored) {
            // Unsupported runtime bitrate change; keep the configured value.
        }
    }

    private void drainLoop() {
        MediaCodec c = codec;
        if (c == null) return;
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        try {
            while (running) {
                int index;
                try {
                    index = c.dequeueOutputBuffer(info, DRAIN_TIMEOUT_US);
                } catch (Throwable t) {
                    break;
                }
                if (index == MediaCodec.INFO_TRY_AGAIN_LATER) {
                    continue;
                }
                if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    // Some OEM hardware encoders (e.g. Snapdragon/MediaTek) deliver SPS/PPS via
                    // output format csd-0/csd-1 instead of (or before) a CODEC_CONFIG buffer.
                    if (!configEmitted) {
                        try {
                            emitFormatCsd(c.getOutputFormat());
                        } catch (Throwable writeErr) {
                            break;
                        }
                    }
                    continue;
                }
                if (index < 0) {
                    continue;
                }
                try {
                    ByteBuffer buf = c.getOutputBuffer(index);
                    if (buf != null && info.size > 0) {
                        buf.position(info.offset);
                        buf.limit(info.offset + info.size);
                        byte[] data = new byte[info.size];
                        buf.get(data);
                        writeBuffer(info, data);
                    }
                } catch (Throwable writeErr) {
                    // Socket gone / broken pipe: stop draining; the session closes us.
                    break;
                } finally {
                    try { c.releaseOutputBuffer(index, false); } catch (Throwable ignored) {}
                }
            }
        } finally {
            running = false;
            if (onTerminated != null) {
                try { onTerminated.run(); } catch (Throwable ignored) {}
            }
        }
    }

    private void emitFormatCsd(MediaFormat format) throws Exception {
        if (format == null) return;
        ByteBuffer csd0 = format.getByteBuffer("csd-0");
        ByteBuffer csd1 = format.getByteBuffer("csd-1");
        if (csd0 == null && csd1 == null) return;
        int len0 = csd0 != null ? csd0.remaining() : 0;
        int len1 = csd1 != null ? csd1.remaining() : 0;
        if (len0 + len1 <= 0) return;
        byte[] combined = new byte[len0 + len1];
        if (csd0 != null && len0 > 0) {
            ByteBuffer dup = csd0.duplicate();
            dup.get(combined, 0, len0);
        }
        if (csd1 != null && len1 > 0) {
            ByteBuffer dup = csd1.duplicate();
            dup.get(combined, len0, len1);
        }
        int flags = Vs2Frame.FLAG_CONFIG;
        if (firstFrame) {
            flags |= Vs2Frame.FLAG_DISCONTINUITY;
            firstFrame = false;
        }
        configEmitted = true;
        long frameSeq = seq++;
        Vs2Frame.writeFrame(out, flags, streamId, frameSeq, 0L, combined, 0, combined.length);
        out.flush();
    }

    private void writeBuffer(MediaCodec.BufferInfo info, byte[] data) throws Exception {
        int flags = 0;
        boolean config = (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0;
        boolean key = (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0
            || (info.flags & MediaCodec.BUFFER_FLAG_SYNC_FRAME) != 0;
        if (config) {
            flags |= Vs2Frame.FLAG_CONFIG;
            configEmitted = true;
        } else if (key) {
            flags |= Vs2Frame.FLAG_KEY;
        } else {
            flags |= Vs2Frame.FLAG_DELTA;
        }
        if (firstFrame) {
            // The first emitted buffer of a fresh streamId forces decoder reset. It is normally the
            // CSD (CONFIG); DISCONTINUITY is still attached so receivers reset on streamId change.
            flags |= Vs2Frame.FLAG_DISCONTINUITY;
            firstFrame = false;
        }
        long frameSeq = seq++;
        Vs2Frame.writeFrame(out, flags, streamId, frameSeq, info.presentationTimeUs,
            data, 0, data.length);
        out.flush();
    }

    /** Stops the drain loop and releases codec + input surface. Idempotent and safe to call twice. */
    void close() {
        running = false;
        Thread t = drainThread;
        if (t != null && t != Thread.currentThread()) {
            try { t.join(800L); } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
        drainThread = null;
        MediaCodec c = codec;
        codec = null;
        if (c != null) {
            try { c.stop(); } catch (Throwable ignored) {}
            try { c.release(); } catch (Throwable ignored) {}
        }
        Surface s = inputSurface;
        inputSurface = null;
        if (s != null) {
            try { s.release(); } catch (Throwable ignored) {}
        }
    }
}
