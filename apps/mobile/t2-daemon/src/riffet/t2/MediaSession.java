package riffet.t2;

import android.view.Surface;

import java.io.BufferedOutputStream;
import java.io.BufferedReader;
import java.io.IOException;
import java.net.Socket;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Owns one VS2 media push connection for its full lifetime: resolves encoder geometry, prepares
 * the {@link ScreenEncoder}, attaches its input Surface to the target display, writes the single
 * JSON handshake, streams VS2 frames on the socket, and runs a lightweight control-reader thread
 * for {@code idr}/{@code adapt}/{@code stop}.
 *
 * <p>Exactly one {@code close()} performs teardown (CAS-guarded) so the replacement path, the
 * control thread, the drain-termination callback and the owning worker thread cannot double-release
 * the codec or the display surface.
 */
final class MediaSession {
    private final Socket socket;
    private final VirtualScreen virtual;
    private final MainScreen main;
    private final int streamId;
    private final String target;
    private final int maxEdge;
    private final int fps;
    private final int bitrate;

    private final Object lifecycle = new Object();
    private final AtomicBoolean closed = new AtomicBoolean(false);

    private BufferedOutputStream out;
    private ScreenEncoder encoder;
    private Thread controlThread;
    private boolean handshakeSent;

    MediaSession(Socket socket, VirtualScreen virtual, MainScreen main, int streamId,
                 String target, int maxEdge, int fps, int bitrate) {
        this.socket = socket;
        this.virtual = virtual;
        this.main = main;
        this.streamId = streamId;
        this.target = target;
        this.maxEdge = maxEdge;
        this.fps = fps;
        this.bitrate = bitrate;
    }

    int getStreamId() {
        return streamId;
    }

    String getTarget() {
        return target;
    }

    boolean isClosed() {
        return closed.get();
    }

    /** Runs the session on the calling worker thread until the socket ends; never throws. */
    void run(BufferedReader controlIn) {
        try {
            start(controlIn);
            awaitControl();
        } catch (Throwable t) {
            if (!handshakeSent) {
                writeError("ENCODER_FAILED",
                    t.getMessage() != null ? t.getMessage() : t.getClass().getSimpleName());
            }
        } finally {
            close();
        }
    }

    private void start(BufferedReader controlIn) throws Exception {
        synchronized (lifecycle) {
            if (closed.get()) throw new IOException("media session closed before start");

            int[] src = "main".equals(target)
                ? main.size()
                : new int[] { virtual.width, virtual.height };
            int[] dims = computeEncodedSize(src[0], src[1], maxEdge);
            int encW = dims[0];
            int encH = dims[1];
            int effFps = Math.max(5, Math.min(fps, 60));
            int effBitrate = Math.max(300_000, Math.min(bitrate, 6_000_000));

            out = new BufferedOutputStream(socket.getOutputStream());
            encoder = new ScreenEncoder(out, streamId, encW, encH, effFps, effBitrate, this::close);

            Surface surface = encoder.prepare();
            if ("main".equals(target)) {
                main.attachEncoderSurface(surface, encW, encH);
            } else {
                virtual.attachEncoderSurface(surface);
                // A capture() that briefly borrows the ImageReader re-attaches the encoder surface;
                // ask for an IDR so the viewer does not wait up to the 2 s interval.
                virtual.setEncoderReattachCallback(() -> {
                    ScreenEncoder e = encoder;
                    if (e != null) e.requestSyncFrame();
                });
            }

            Map<String, Object> handshake = new LinkedHashMap<>();
            handshake.put("ok", true);
            handshake.put("streamId", streamId);
            handshake.put("target", target);
            handshake.put("codec", "avc");
            handshake.put("width", encW);
            handshake.put("height", encH);
            handshake.put("fps", effFps);
            handshake.put("bitrate", effBitrate);
            out.write(MiniJson.stringify(handshake).getBytes("UTF-8"));
            out.write('\n');
            out.flush();
            handshakeSent = true;

            // Only now start draining, guaranteeing the handshake precedes every binary frame.
            encoder.start();

            controlThread = new Thread(() -> controlLoop(controlIn),
                "riffet-t2-media-ctrl-" + streamId);
            controlThread.setDaemon(true);
            controlThread.start();
        }
    }

    private void controlLoop(BufferedReader in) {
        try {
            String line;
            while (!closed.get() && (line = in.readLine()) != null) {
                if (line.trim().isEmpty()) continue;
                Map<String, Object> cmd;
                try {
                    cmd = MiniJson.parseObject(line);
                } catch (Throwable ignored) {
                    continue;
                }
                String t = MiniJson.str(cmd, "t");
                if (t == null) continue;
                if ("idr".equals(t)) {
                    ScreenEncoder e = encoder;
                    if (e != null) e.requestSyncFrame();
                } else if ("adapt".equals(t)) {
                    int br = MiniJson.intVal(cmd, "bitrate", 0);
                    ScreenEncoder e = encoder;
                    if (br > 0 && e != null) e.setBitrate(br);
                } else if ("stop".equals(t)) {
                    close();
                    return;
                }
            }
        } catch (Throwable ignored) {
            // Socket closed / reset; fall through to teardown.
        } finally {
            close();
        }
    }

    private void awaitControl() {
        Thread t = controlThread;
        if (t != null) {
            try { t.join(); } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
    }

    /** Idempotent teardown: unblocks IO, detaches the display surface, releases codec. */
    void close() {
        if (!closed.compareAndSet(false, true)) return;
        // Wait for an in-flight start() to finish attaching before tearing its resources down.
        synchronized (lifecycle) { }

        try { socket.close(); } catch (Throwable ignored) {}

        try {
            if ("main".equals(target)) {
                if (main != null) main.detachEncoderSurface();
            } else {
                virtual.setEncoderReattachCallback(null);
                virtual.detachEncoderSurface();
            }
        } catch (Throwable ignored) {}

        ScreenEncoder e = encoder;
        if (e != null) e.close();

        Thread ct = controlThread;
        if (ct != null && ct != Thread.currentThread()) {
            try { ct.join(500L); } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private void writeError(String code, String message) {
        try {
            Map<String, Object> err = new LinkedHashMap<>();
            err.put("ok", false);
            err.put("code", code);
            err.put("message", message != null ? message : code);
            BufferedOutputStream o = out;
            if (o == null) {
                o = new BufferedOutputStream(socket.getOutputStream());
            }
            o.write(MiniJson.stringify(err).getBytes("UTF-8"));
            o.write('\n');
            o.flush();
        } catch (Throwable ignored) {
            // Socket already gone.
        }
    }

    /**
     * Resolves aligned encoder geometry from the source display aspect ratio. {@code maxEdge} is the
     * target short edge in portrait (the limiting phone edge); the long edge is derived and both
     * dimensions are rounded to a 16 px multiple with a 256 px floor.
     */
    static int[] computeEncodedSize(int srcW, int srcH, int maxEdge) {
        int edge = Math.max(360, Math.min(maxEdge, 1280));
        int w = Math.max(1, srcW);
        int h = Math.max(1, srcH);
        int shortSrc = Math.min(w, h);
        int longSrc = Math.max(w, h);
        float scale = edge / (float) shortSrc;
        int encShort = align16(edge);
        int encLong = align16(Math.round(longSrc * scale));
        if (encShort < 256) encShort = 256;
        if (encLong < 256) encLong = 256;
        // 256 is 16-aligned, but re-align defensively.
        encShort = align16(encShort);
        encLong = align16(encLong);
        if (w <= h) return new int[] { encShort, encLong };
        return new int[] { encLong, encShort };
    }

    private static int align16(int v) {
        int aligned = Math.round(v / 16.0f) * 16;
        return Math.max(16, aligned);
    }
}
