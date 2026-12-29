package riffet.t2;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;

import java.io.BufferedOutputStream;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Low-latency RFR1 raw frame streaming session backed by {@link ImageReader} + two-tier display
 * mirroring ({@code AUTO_MIRROR} -> {@link SurfaceControlMirror}). Coexists independently with
 * the VS2 H.264 {@link MediaSession} spectator lane.
 *
 * <p>Uses a zero-GC triple-buffer Latest-Frame-Wins handoff so the {@code ImageReader} producer
 * callback never blocks on TCP socket I/O; slow consumers drop superseded frames while setting
 * {@link Rfr1Frame#FLAG_DROPPED_PREV}.
 */
final class RawFrameSession {
    static final int DEFAULT_WIDTH = 480;
    static final int DEFAULT_HEIGHT = 270;
    static final int DEFAULT_FPS = 30;
    static final int DEFAULT_JPEG_QUALITY = 75;

    private static final long FIRST_FRAME_PROBE_MS = 1200L;

    static final class StreamConfig {
        final String target;
        final int width;
        final int height;
        final int maxFps;
        final int pixelFormat;
        final int displayId;
        final int jpegQuality;

        StreamConfig(
            String target,
            int width,
            int height,
            int maxFps,
            int pixelFormat,
            int displayId,
            int jpegQuality
        ) {
            this.target = target;
            this.width = clampEven(width, 64, 1920);
            this.height = clampEven(height, 64, 1920);
            this.maxFps = Math.max(1, Math.min(maxFps, 120));
            this.pixelFormat = pixelFormat;
            this.displayId = Math.max(0, displayId);
            this.jpegQuality = Math.max(30, Math.min(jpegQuality, 95));
        }

        private static int clampEven(int v, int min, int max) {
            int c = Math.max(min, Math.min(v, max));
            return c & ~1;
        }
    }

    private static final class FrameSlot {
        byte[] payload;
        int payloadLen;
        int width;
        int height;
        int rotation;
        int flags;
        long captureUptimeUs;

        FrameSlot(int initialCapacity) {
            this.payload = new byte[Math.max(1024, initialCapacity)];
        }

        void ensureCapacity(int needed) {
            if (payload.length < needed) {
                payload = new byte[needed];
            }
        }
    }

    private final DisplayManager displayManager;
    private final StreamConfig config;

    private volatile int sourceDisplayWidth;
    private volatile int sourceDisplayHeight;
    private final int sourceDisplayDpi;
    private volatile int currentRotation;

    private volatile String mirrorTier = "none";
    private volatile boolean running = false;
    private final AtomicBoolean closed = new AtomicBoolean(false);

    // Mirror handles (at most one of virtualDisplay or scMirror is active).
    private HandlerThread readerThread;
    private Handler readerHandler;
    private ImageReader imageReader;
    private VirtualDisplay virtualDisplay;
    private SurfaceControlMirror scMirror;

    // Zero-GC reusable conversion buffers (owned solely by readerThread).
    private byte[] rgbaScratch = new byte[0];
    private Bitmap jpegBitmap;
    private Bitmap jpegCropBitmap;
    private Canvas jpegCropCanvas;
    private final Rect jpegCropRect = new Rect();
    private DirectByteArrayOutputStream jpegOut;

    /** ByteArrayOutputStream exposing its backing buffer directly to avoid per-frame copies. */
    private static final class DirectByteArrayOutputStream extends ByteArrayOutputStream {
        DirectByteArrayOutputStream(int size) {
            super(size);
        }

        byte[] rawBuffer() {
            return buf;
        }
    }

    // Triple-buffer Latest-Frame-Wins handoff (guarded by slotLock).
    private final Object slotLock = new Object();
    private FrameSlot producerSlot;
    private FrameSlot readySlot;
    private final FrameSlot[] freeStack = new FrameSlot[2];
    private int freeTop = 0;
    private boolean droppedSinceLastConsume = false;
    private boolean firstFrameReceived = false;

    // Pacing & stats.
    private final long minFrameIntervalNs;
    private long lastAcceptedNs = 0L;
    private long frameSeq = 0L;
    private final AtomicLong framesEmitted = new AtomicLong(0L);
    private final AtomicLong framesDropped = new AtomicLong(0L);
    private final AtomicLong framesCaptured = new AtomicLong(0L);

    RawFrameSession(
        DisplayManager displayManager,
        StreamConfig config,
        int sourceWidth,
        int sourceHeight,
        int sourceDpi,
        int rotation
    ) {
        this.displayManager = displayManager;
        this.config = config;
        this.sourceDisplayWidth = Math.max(64, sourceWidth);
        this.sourceDisplayHeight = Math.max(64, sourceHeight);
        this.sourceDisplayDpi = Math.max(120, sourceDpi);
        this.currentRotation = rotation & 0x03;

        // 90% tolerance avoids beating against 60Hz VSync when maxFps == 30 or 60.
        this.minFrameIntervalNs = config.maxFps >= 120
            ? 0L
            : (long) ((1_000_000_000.0 / config.maxFps) * 0.90);

        int bpp = Rfr1Frame.bytesPerPixel(config.pixelFormat);
        int initCap = bpp > 0
            ? config.width * config.height * bpp
            : config.width * config.height * 3;
        this.producerSlot = new FrameSlot(initCap);
        this.freeStack[0] = new FrameSlot(initCap);
        this.freeStack[1] = new FrameSlot(initCap);
        this.freeTop = 2;
    }

    StreamConfig getConfig() {
        return config;
    }

    String getMirrorTier() {
        return mirrorTier;
    }

    long getFramesEmitted() {
        return framesEmitted.get();
    }

    long getFramesDropped() {
        return framesDropped.get();
    }

    long getFramesCaptured() {
        return framesCaptured.get();
    }

    void updateDisplayGeometry(int width, int height, int rotation) {
        if (width > 0) this.sourceDisplayWidth = width;
        if (height > 0) this.sourceDisplayHeight = height;
        this.currentRotation = rotation & 0x03;
        SurfaceControlMirror sc = scMirror;
        if (sc != null && width > 0 && height > 0) {
            sc.updateProjection(width, height);
        }
    }

    /**
     * Starts the ImageReader and mirror display. For the main display ({@code displayId == 0}),
     * tries Tier A1 {@code AUTO_MIRROR} first and falls back to Tier A2 {@link SurfaceControlMirror}.
     * For secondary virtual displays ({@code displayId > 0}), mirrors the display's layer stack
     * directly via {@link SurfaceControlMirror} so {@link VirtualScreen} and H.264 remain intact.
     */
    void start() throws Exception {
        if (closed.get()) throw new IllegalStateException("RawFrameSession already closed");
        running = true;

        readerThread = new HandlerThread("riffet-t2-rawframe-reader");
        readerThread.start();
        readerHandler = new Handler(readerThread.getLooper());
        imageReader = ImageReader.newInstance(config.width, config.height, PixelFormat.RGBA_8888, 3);
        imageReader.setOnImageAvailableListener(this::onImageAvailable, readerHandler);

        String tier1Reason = null;
        if (config.displayId == 0) {
            VirtualDisplay vd = SurfaceControlMirror.tryAutoMirror(
                displayManager,
                "RiffetRawMirror",
                config.width,
                config.height,
                sourceDisplayDpi,
                imageReader.getSurface()
            );
            if (vd != null) {
                this.virtualDisplay = vd;
                if (waitForFirstFrame(FIRST_FRAME_PROBE_MS)) {
                    mirrorTier = "auto_mirror";
                    return;
                }
                releaseVirtualDisplayOnly();
                tier1Reason = "AUTO_MIRROR produced no frame within " + FIRST_FRAME_PROBE_MS + "ms";
            } else {
                tier1Reason = "AUTO_MIRROR createVirtualDisplay unavailable";
            }
        }

        try {
            scMirror = SurfaceControlMirror.create(
                "RiffetRawMirror",
                config.displayId,
                imageReader.getSurface(),
                sourceDisplayWidth,
                sourceDisplayHeight,
                config.width,
                config.height
            );
            mirrorTier = "surface_control";
        } catch (Throwable tier2Err) {
            close();
            String msg = "RawFrame mirror failed"
                + (tier1Reason != null ? " (" + tier1Reason + "; " : " (")
                + tier2Err.getClass().getSimpleName() + ": " + tier2Err.getMessage() + ")";
            throw new IllegalStateException(msg, tier2Err);
        }
    }

    private void releaseVirtualDisplayOnly() {
        VirtualDisplay vd = virtualDisplay;
        virtualDisplay = null;
        if (vd != null) {
            try { vd.release(); } catch (Throwable ignored) {}
        }
    }

    private boolean waitForFirstFrame(long timeoutMs) {
        long deadline = SystemClock.uptimeMillis() + timeoutMs;
        synchronized (slotLock) {
            while (running && !firstFrameReceived) {
                long rem = deadline - SystemClock.uptimeMillis();
                if (rem <= 0L) break;
                try {
                    slotLock.wait(Math.min(rem, 50L));
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
            return firstFrameReceived;
        }
    }

    /** Producer callback on dedicated {@link #readerThread}; never blocks on TCP. */
    private void onImageAvailable(ImageReader reader) {
        if (!running) return;
        Image img;
        try {
            img = reader.acquireLatestImage();
        } catch (Throwable ignored) {
            return;
        }
        if (img == null) return;

        long nowNs = SystemClock.elapsedRealtimeNanos();
        try {
            if (minFrameIntervalNs > 0L && lastAcceptedNs > 0L
                && (nowNs - lastAcceptedNs) < minFrameIntervalNs) {
                return;
            }
            lastAcceptedNs = nowNs;
            framesCaptured.incrementAndGet();

            FrameSlot slot = producerSlot;
            if (!extractImageIntoSlot(img, slot, nowNs / 1000L)) {
                return;
            }

            synchronized (slotLock) {
                firstFrameReceived = true;
                if (readySlot != null) {
                    // Supersede unread frame (Latest-Frame-Wins, zero backlog).
                    FrameSlot stale = readySlot;
                    readySlot = slot;
                    producerSlot = stale;
                    droppedSinceLastConsume = true;
                    framesDropped.incrementAndGet();
                } else {
                    readySlot = slot;
                    producerSlot = freeStack[--freeTop];
                    freeStack[freeTop] = null;
                }
                slotLock.notify();
            }
        } catch (Throwable ignored) {
            // Transient surface resize or teardown race.
        } finally {
            try { img.close(); } catch (Throwable ignored) {}
        }
    }

    private boolean extractImageIntoSlot(Image img, FrameSlot slot, long captureUptimeUs) {
        Image.Plane[] planes = img.getPlanes();
        if (planes == null || planes.length == 0) return false;
        Image.Plane plane = planes[0];
        ByteBuffer buf = plane.getBuffer();
        if (buf == null) return false;

        int w = img.getWidth();
        int h = img.getHeight();
        int pixelStride = plane.getPixelStride();
        int rowStride = plane.getRowStride();
        if (w <= 0 || h <= 0 || pixelStride < 3 || rowStride < w * pixelStride) return false;

        int fmt = config.pixelFormat;
        int outLen;
        boolean nearlyBlack;

        if (fmt == Rfr1Frame.FMT_JPEG) {
            outLen = extractJpeg(buf, w, h, pixelStride, rowStride, slot);
            nearlyBlack = false;
        } else {
            buf.rewind();
            int requiredBytes = rowStride * (h - 1) + w * pixelStride;
            if (buf.remaining() < requiredBytes) return false;
            if (rgbaScratch.length < requiredBytes) {
                rgbaScratch = new byte[requiredBytes];
            }
            buf.get(rgbaScratch, 0, requiredBytes);

            if (fmt == Rfr1Frame.FMT_RGB_888) {
                outLen = w * h * 3;
                slot.ensureCapacity(outLen);
                byte[] dst = slot.payload;
                int dstOff = 0;
                for (int y = 0; y < h; y++) {
                    int srcOff = y * rowStride;
                    for (int x = 0; x < w; x++) {
                        dst[dstOff] = rgbaScratch[srcOff];
                        dst[dstOff + 1] = rgbaScratch[srcOff + 1];
                        dst[dstOff + 2] = rgbaScratch[srcOff + 2];
                        srcOff += pixelStride;
                        dstOff += 3;
                    }
                }
                nearlyBlack = probeNearlyBlack(dst, outLen, 3);
            } else if (fmt == Rfr1Frame.FMT_RGBA_8888) {
                outLen = w * h * 4;
                slot.ensureCapacity(outLen);
                byte[] dst = slot.payload;
                if (pixelStride == 4 && rowStride == w * 4) {
                    System.arraycopy(rgbaScratch, 0, dst, 0, outLen);
                } else {
                    int dstOff = 0;
                    for (int y = 0; y < h; y++) {
                        int srcOff = y * rowStride;
                        for (int x = 0; x < w; x++) {
                            dst[dstOff] = rgbaScratch[srcOff];
                            dst[dstOff + 1] = rgbaScratch[srcOff + 1];
                            dst[dstOff + 2] = rgbaScratch[srcOff + 2];
                            dst[dstOff + 3] = rgbaScratch[srcOff + 3];
                            srcOff += pixelStride;
                            dstOff += 4;
                        }
                    }
                }
                nearlyBlack = probeNearlyBlack(dst, outLen, 4);
            } else if (fmt == Rfr1Frame.FMT_GRAY_8) {
                outLen = w * h;
                slot.ensureCapacity(outLen);
                byte[] dst = slot.payload;
                int dstOff = 0;
                for (int y = 0; y < h; y++) {
                    int srcOff = y * rowStride;
                    for (int x = 0; x < w; x++) {
                        int r = rgbaScratch[srcOff] & 0xFF;
                        int g = rgbaScratch[srcOff + 1] & 0xFF;
                        int b = rgbaScratch[srcOff + 2] & 0xFF;
                        dst[dstOff++] = (byte) ((77 * r + 150 * g + 29 * b) >>> 8);
                        srcOff += pixelStride;
                    }
                }
                nearlyBlack = probeNearlyBlack(dst, outLen, 1);
            } else {
                return false;
            }
        }

        if (outLen <= 0) return false;
        int flags = Rfr1Frame.FLAG_KEY;
        if (nearlyBlack) flags |= Rfr1Frame.FLAG_SECURE_BLACK;

        slot.payloadLen = outLen;
        slot.width = w;
        slot.height = h;
        slot.rotation = currentRotation;
        slot.flags = flags;
        slot.captureUptimeUs = captureUptimeUs;
        return true;
    }

    private int extractJpeg(ByteBuffer buf, int w, int h, int pixelStride, int rowStride, FrameSlot slot) {
        int rawW = rowStride / Math.max(1, pixelStride);
        if (jpegBitmap == null || jpegBitmap.getWidth() != rawW || jpegBitmap.getHeight() != h) {
            if (jpegBitmap != null) jpegBitmap.recycle();
            jpegBitmap = Bitmap.createBitmap(rawW, h, Bitmap.Config.ARGB_8888);
        }
        buf.rewind();
        jpegBitmap.copyPixelsFromBuffer(buf);
        Bitmap toCompress;
        if (rawW == w) {
            toCompress = jpegBitmap;
        } else {
            if (jpegCropBitmap == null || jpegCropBitmap.getWidth() != w || jpegCropBitmap.getHeight() != h) {
                if (jpegCropBitmap != null) jpegCropBitmap.recycle();
                jpegCropBitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
                jpegCropCanvas = new Canvas(jpegCropBitmap);
            }
            jpegCropRect.set(0, 0, w, h);
            jpegCropCanvas.drawBitmap(jpegBitmap, jpegCropRect, jpegCropRect, null);
            toCompress = jpegCropBitmap;
        }
        if (jpegOut == null) jpegOut = new DirectByteArrayOutputStream(64 * 1024);
        jpegOut.reset();
        toCompress.compress(Bitmap.CompressFormat.JPEG, config.jpegQuality, jpegOut);
        int len = jpegOut.size();
        slot.ensureCapacity(len);
        System.arraycopy(jpegOut.rawBuffer(), 0, slot.payload, 0, len);
        return len;
    }

    /** Fast 16-point sample check for FLAG_SECURE black frames (< 0.01 ms). */
    private static boolean probeNearlyBlack(byte[] data, int len, int stride) {
        if (len < stride) return true;
        int pixels = len / stride;
        int step = Math.max(1, pixels / 16);
        int channels = Math.min(3, stride);
        for (int p = 0; p < pixels; p += step) {
            int base = p * stride;
            for (int c = 0; c < channels; c++) {
                if ((data[base + c] & 0xFF) > 4) return false;
            }
        }
        return true;
    }

    /** Starts capture, writes the JSON handshake line, and streams RFR1 frames until EOF/close. */
    void run(Socket s, BufferedReader in) {
        boolean handshakeSent = false;
        try {
            // Keep JPEG socket buffers tight (~2 frames) so slow remote tunnels backpressure
            // promptly and Latest-Frame-Wins drops stale frames instead of building latency queues;
            // raw loopback streams retain larger buffers for 90+ Mbps throughput.
            boolean isJpeg = config.pixelFormat == Rfr1Frame.FMT_JPEG;
            int sendBufBytes = isJpeg ? 32 * 1024 : 512 * 1024;
            int streamBufBytes = isJpeg ? 32 * 1024 : 128 * 1024;
            try { s.setSendBufferSize(sendBufBytes); } catch (Throwable ignored) {}
            start();
            Map<String, Object> ack = new LinkedHashMap<>();
            ack.put("ok", true);
            ack.put("role", "rawframe");
            ack.put("target", config.target);
            ack.put("width", config.width);
            ack.put("height", config.height);
            ack.put("fps", config.maxFps);
            ack.put("pixelFormat", config.pixelFormat);
            ack.put("format", Rfr1Frame.formatName(config.pixelFormat));
            ack.put("mirrorTier", getMirrorTier());
            ack.put("displayId", config.displayId);
            ack.put("displayWidth", sourceDisplayWidth);
            ack.put("displayHeight", sourceDisplayHeight);
            ack.put("rotation", currentRotation);

            OutputStream rawOut = new BufferedOutputStream(s.getOutputStream(), streamBufBytes);
            rawOut.write((MiniJson.stringify(ack) + "\n").getBytes(StandardCharsets.UTF_8));
            rawOut.flush();
            handshakeSent = true;

            if (in != null) {
                // Detect peer disconnect / stop even when the display is static and produces no frames,
                // preventing VirtualDisplay / ImageReader leaks across idle screens.
                Thread peerWatcher = new Thread(() -> {
                    try {
                        String line;
                        while (running && (line = in.readLine()) != null) {
                            if (line.trim().isEmpty()) continue;
                            if (line.contains("\"stop\"")) {
                                close();
                                return;
                            }
                        }
                    } catch (Throwable ignored) {
                        // Socket closed or reset by peer.
                    } finally {
                        close();
                        try { s.close(); } catch (Throwable ignored) {}
                    }
                }, "riffet-t2-rawframe-eof");
                peerWatcher.setDaemon(true);
                peerWatcher.start();
            }

            streamLoop(rawOut);
        } catch (Throwable t) {
            if (!handshakeSent) {
                try {
                    Map<String, Object> err = new LinkedHashMap<>();
                    err.put("id", 0L);
                    err.put("ok", false);
                    err.put("code", "RAWFRAME_FAILED");
                    err.put("message", t.getMessage() != null ? t.getMessage() : t.getClass().getSimpleName());
                    OutputStream os = s.getOutputStream();
                    os.write((MiniJson.stringify(err) + "\n").getBytes(StandardCharsets.UTF_8));
                    os.flush();
                } catch (Throwable ignored) {}
            }
        } finally {
            close();
        }
    }

    /** Blocking sender loop writing RFR1 frames to {@code out} until stopped or disconnected. */
    void streamLoop(OutputStream out) throws IOException {
        byte[] headerScratch = new byte[Rfr1Frame.HEADER_SIZE];
        while (running) {
            FrameSlot toSend;
            boolean hadDrop;
            synchronized (slotLock) {
                while (running && readySlot == null) {
                    try {
                        slotLock.wait(250L);
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                        return;
                    }
                }
                if (!running || readySlot == null) break;
                toSend = readySlot;
                readySlot = null;
                hadDrop = droppedSinceLastConsume;
                droppedSinceLastConsume = false;
            }

            try {
                int flags = toSend.flags;
                if (hadDrop) flags |= Rfr1Frame.FLAG_DROPPED_PREV;
                long seq = frameSeq++;
                Rfr1Frame.writeFrame(
                    out,
                    headerScratch,
                    config.pixelFormat,
                    toSend.width,
                    toSend.height,
                    toSend.rotation,
                    flags,
                    seq,
                    toSend.captureUptimeUs,
                    toSend.payload,
                    0,
                    toSend.payloadLen
                );
                out.flush();
                framesEmitted.incrementAndGet();
            } finally {
                synchronized (slotLock) {
                    freeStack[freeTop++] = toSend;
                }
            }
        }
    }

    void close() {
        if (!closed.compareAndSet(false, true)) return;
        running = false;
        synchronized (slotLock) {
            slotLock.notifyAll();
        }
        releaseVirtualDisplayOnly();
        SurfaceControlMirror sc = scMirror;
        scMirror = null;
        if (sc != null) sc.close();

        ImageReader r = imageReader;
        imageReader = null;
        if (r != null) {
            try { r.close(); } catch (Throwable ignored) {}
        }
        HandlerThread ht = readerThread;
        readerThread = null;
        readerHandler = null;
        if (ht != null) {
            try { ht.quitSafely(); } catch (Throwable ignored) {}
            if (Thread.currentThread() != ht) {
                try { ht.join(200L); } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
            }
        }
        if (jpegCropBitmap != null) {
            try { jpegCropBitmap.recycle(); } catch (Throwable ignored) {}
            jpegCropBitmap = null;
            jpegCropCanvas = null;
        }
        if (jpegBitmap != null) {
            try { jpegBitmap.recycle(); } catch (Throwable ignored) {}
            jpegBitmap = null;
        }
    }
}
