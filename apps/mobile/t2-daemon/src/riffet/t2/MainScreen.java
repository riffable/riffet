package riffet.t2;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.PixelFormat;
import android.graphics.Point;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.view.Display;
import android.view.Surface;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Captures the phone's real foreground main screen ({@code displayId = 0}) under shell UID 2000
 * without any MediaProjection dialog.
 *
 * Tier A (fast path): a shell-privileged {@link VirtualDisplay} created with
 * {@code FLAG_PUBLIC | FLAG_AUTO_MIRROR} mirrors the default display into an {@link ImageReader},
 * reusing the same zero-churn latest-{@link Image} + reusable-{@link Bitmap} pattern as
 * {@link VirtualScreen}, including the {@code sinceTimestampMs} unchanged fast path.
 *
 * Tier B (fallback): some OEM Android 15/16 builds (ColorOS 16 / One UI / MIUI) reject
 * {@code AUTO_MIRROR} or never deliver a frame; those seamlessly fall back to {@code screencap -p}
 * and always return a fresh JPEG.
 */
final class MainScreen {
    private static final int FLAG_PUBLIC = 1 << 0;
    private static final int FLAG_AUTO_MIRROR = 1 << 4;
    private static final int LUMA_EDGE = 160;
    private static final long FIRST_FRAME_WAIT_MS = 1500L;
    private static final Pattern SIZE_PATTERN = Pattern.compile("(\\d+)\\s*[x×]\\s*(\\d+)");

    private final Context context;
    private final DisplayManager dm;

    /** Callback invoked when the default display's geometry or rotation changes. */
    interface DisplayChangeCallback {
        void onDisplayChanged(int width, int height, int rotation, boolean rotated);
    }

    /** Current default-display real metrics; refreshed at most once per second unless invalidated. */
    private volatile int width;
    private volatile int height;
    private volatile int dpi;
    private volatile int rotation;
    private volatile long metricsFetchedAtMs;
    private static final long METRICS_TTL_MS = 1000L;

    private final Object frameLock = new Object();
    private final Object bitmapUseLock = new Object();
    private HandlerThread readerThread;
    private Handler readerHandler;
    private ImageReader reader;
    private VirtualDisplay mirror;
    private SurfaceControlMirror scMirror;
    /** Dedicated AUTO_MIRROR (or Tier A2 SurfaceControl) display feeding the H.264 encoder. */
    private VirtualDisplay streamMirror;
    private SurfaceControlMirror streamScMirror;
    /** Set once both Tier A1 and Tier A2 are proven unavailable; later captures go to screencap. */
    private boolean mirrorUnavailable;

    private HandlerThread displayListenerThread;
    private DisplayManager.DisplayListener displayListener;

    private Image latestImage;
    private Bitmap scratchRawBitmap;
    private Bitmap cachedBitmap;
    private Canvas cropCanvas;
    private final Rect cropSrc = new Rect();
    private final Rect cropDst = new Rect();
    private long latestTimestampMs;
    private int readerWidth;
    private int readerHeight;

    MainScreen(Context context) {
        this.context = context;
        this.dm = obtainDisplayManager(context);
        int[] metrics = resolveMetrics();
        this.width = metrics[0];
        this.height = metrics[1];
        this.dpi = metrics[2];
        this.rotation = metrics[3];
    }

    int displayId() {
        return Display.DEFAULT_DISPLAY;
    }

    DisplayManager displayManager() {
        return dm;
    }

    int[] size() {
        refreshMetrics(false);
        return new int[] { width, height };
    }

    int width() {
        refreshMetrics(false);
        return width;
    }

    int height() {
        refreshMetrics(false);
        return height;
    }

    int dpi() {
        return dpi;
    }

    int rotation() {
        refreshMetrics(false);
        return rotation;
    }

    void refreshGeometryNow() {
        refreshMetrics(true);
    }

    /** Registers a DisplayListener on the default display for hot rotation/geometry sync. */
    void registerDisplayListener(DisplayChangeCallback callback) {
        if (dm == null || displayListener != null) return;
        try {
            displayListenerThread = new HandlerThread("riffet-t2-display-listener");
            displayListenerThread.start();
            Handler h = new Handler(displayListenerThread.getLooper());
            displayListener = new DisplayManager.DisplayListener() {
                @Override public void onDisplayAdded(int displayId) {}
                @Override public void onDisplayRemoved(int displayId) {}
                @Override public void onDisplayChanged(int displayId) {
                    if (displayId != Display.DEFAULT_DISPLAY) return;
                    int prevRot = rotation;
                    int prevW = width;
                    int prevH = height;
                    refreshMetrics(true);
                    boolean rotated = (prevRot != rotation) || (prevW != width) || (prevH != height);
                    if (rotated && (width != readerWidth || height != readerHeight)) {
                        tearDownMirror();
                    }
                    if (callback != null) {
                        callback.onDisplayChanged(width, height, rotation, prevRot != rotation);
                    }
                }
            };
            dm.registerDisplayListener(displayListener, h);
        } catch (Throwable ignored) {
            // Best-effort hot-sync; metrics still refresh on handshake and capture.
        }
    }

    /**
     * Creates a dedicated {@code FLAG_PUBLIC | FLAG_AUTO_MIRROR} VirtualDisplay (falling back to
     * Tier A2 {@link SurfaceControlMirror} on OEM ROMs that reject {@code AUTO_MIRROR}) at the
     * encoder geometry. Separate from the {@link ImageReader} JPEG mirror so streaming and
     * {@code capture()} coexist.
     */
    void attachEncoderSurface(Surface surface, int encW, int encH) {
        if (surface == null) throw new IllegalArgumentException("encoder surface is null");
        synchronized (bitmapUseLock) {
            releaseStreamMirrorLocked();
            refreshMetrics(true);
            VirtualDisplay created = SurfaceControlMirror.tryAutoMirror(
                dm, "RiffetMainStream", encW, encH, dpi, surface
            );
            if (created != null) {
                streamMirror = created;
                return;
            }
            try {
                streamScMirror = SurfaceControlMirror.create(
                    "RiffetMainStream",
                    Display.DEFAULT_DISPLAY,
                    surface,
                    width,
                    height,
                    encW,
                    encH
                );
            } catch (Throwable t) {
                throw new IllegalStateException(
                    "attachEncoderSurface failed (AUTO_MIRROR and SurfaceControl unavailable): "
                        + t.getMessage(),
                    t
                );
            }
        }
    }

    /** Releases only the encoder mirror; the JPEG/ImageReader mirror is left intact. */
    void detachEncoderSurface() {
        synchronized (bitmapUseLock) {
            releaseStreamMirrorLocked();
        }
    }

    private void releaseStreamMirrorLocked() {
        if (streamMirror != null) {
            try { streamMirror.release(); } catch (Throwable ignored) {}
            streamMirror = null;
        }
        if (streamScMirror != null) {
            try { streamScMirror.close(); } catch (Throwable ignored) {}
            streamScMirror = null;
        }
    }

    private void refreshMetrics(boolean force) {
        long now = System.currentTimeMillis();
        if (!force && now - metricsFetchedAtMs < METRICS_TTL_MS && width > 0 && height > 0) {
            return;
        }
        int[] metrics = resolveMetrics();
        if (metrics[0] > 0 && metrics[1] > 0) {
            width = metrics[0];
            height = metrics[1];
            if (metrics[2] > 0) dpi = metrics[2];
            rotation = metrics[3] & 0x03;
        }
        metricsFetchedAtMs = now;
    }

    /** Returns {@code [width, height, dpi, rotation]} for the current default display. */
    private int[] resolveMetrics() {
        try {
            Display d = dm != null ? dm.getDisplay(Display.DEFAULT_DISPLAY) : null;
            if (d != null) {
                Point size = new Point();
                d.getRealSize(size);
                DisplayMetrics dm2 = new DisplayMetrics();
                d.getRealMetrics(dm2);
                if (size.x > 0 && size.y > 0) {
                    return new int[] {
                        size.x,
                        size.y,
                        Math.max(120, dm2.densityDpi > 0 ? dm2.densityDpi : 420),
                        d.getRotation() & 0x03,
                    };
                }
            }
        } catch (Throwable ignored) {
            // Fall through to DisplayManagerGlobal / `wm size`.
        }
        int[] dmgInfo = SurfaceControlMirror.queryDisplayInfo(Display.DEFAULT_DISPLAY);
        if (dmgInfo != null) {
            return dmgInfo;
        }
        return wmMetrics();
    }

    /** Last-resort metrics via {@code wm size} / {@code wm density} (array args, no shell). */
    private int[] wmMetrics() {
        int w = 1080;
        int h = 2400;
        int density = 420;
        try {
            ShellCmd.Result size = ShellCmd.run("wm", "size");
            String output = size.output;
            String override = null;
            String physical = null;
            for (String line : output.split("\\r?\\n")) {
                String trimmed = line.trim();
                if (trimmed.startsWith("Override size:")) override = trimmed;
                else if (trimmed.startsWith("Physical size:")) physical = trimmed;
            }
            String chosen = override != null ? override : physical;
            if (chosen != null) {
                Matcher m = SIZE_PATTERN.matcher(chosen);
                if (m.find()) {
                    w = Integer.parseInt(m.group(1));
                    h = Integer.parseInt(m.group(2));
                }
            }
        } catch (Throwable ignored) {
            // Keep defaults.
        }
        try {
            ShellCmd.Result densityOut = ShellCmd.run("wm", "density");
            Matcher m = Pattern.compile("(\\d+)").matcher(densityOut.output);
            if (m.find()) density = Integer.parseInt(m.group(1));
        } catch (Throwable ignored) {
            // Keep default density.
        }
        return new int[] { w, h, Math.max(120, density), w > h ? 1 : 0 };
    }

    Map<String, Object> capture(int maxEdge, int quality, boolean includeLuma, long sinceTimestampMs) {
        if (!mirrorUnavailable) {
            try {
                Map<String, Object> mirrored = captureMirror(maxEdge, quality, includeLuma, sinceTimestampMs);
                if (mirrored != null) return mirrored;
            } catch (Throwable t) {
                // Both AUTO_MIRROR and SurfaceControl mirror setup failed; fall back to screencap.
                tearDownMirror();
                mirrorUnavailable = true;
            }
        }
        return captureScreencap(maxEdge, quality, includeLuma);
    }

    /** @return response map, or {@code null} when Tier A1+A2 could not produce a frame. */
    private Map<String, Object> captureMirror(int maxEdge, int quality, boolean includeLuma, long sinceTimestampMs)
        throws Exception {
        ensureMirror();

        if (!waitForMirrorFrame(FIRST_FRAME_WAIT_MS)) {
            // If Tier A1 AUTO_MIRROR produced no frame, promote to Tier A2 SurfaceControl before screencap.
            if (mirror != null && scMirror == null && tryPromoteMirrorToSurfaceControl()) {
                waitForMirrorFrame(FIRST_FRAME_WAIT_MS);
            }
        }
        if (!hasFrame()) {
            tearDownMirror();
            mirrorUnavailable = true;
            return null;
        }

        synchronized (bitmapUseLock) {
            Bitmap frame;
            long ts;
            synchronized (frameLock) {
                if (sinceTimestampMs > 0 && latestTimestampMs > 0 && latestTimestampMs <= sinceTimestampMs) {
                    Map<String, Object> unchanged = new LinkedHashMap<>();
                    unchanged.put("ok", true);
                    unchanged.put("unchanged", true);
                    unchanged.put("displayId", Display.DEFAULT_DISPLAY);
                    unchanged.put("timestampMs", latestTimestampMs);
                    return unchanged;
                }
                if (latestImage != null) {
                    try {
                        convertLatestImageLocked();
                    } catch (Throwable ignored) {
                        // Surface reconfiguration race; keep the previous cached frame.
                    }
                }
                if (cachedBitmap == null) {
                    tearDownMirror();
                    mirrorUnavailable = true;
                    return null;
                }
                frame = cachedBitmap;
                ts = latestTimestampMs;
            }
            return encodeFrame(frame, ts, maxEdge, quality, includeLuma);
        }
    }

    private boolean waitForMirrorFrame(long waitMs) throws InterruptedException {
        long deadline = System.currentTimeMillis() + waitMs;
        while (!hasFrame() && System.currentTimeMillis() < deadline) {
            ImageReader r = reader;
            if (r != null) onImageAvailable(r);
            if (hasFrame()) return true;
            Thread.sleep(40L);
        }
        return hasFrame();
    }

    private boolean tryPromoteMirrorToSurfaceControl() {
        synchronized (frameLock) {
            if (reader == null) return false;
            if (mirror != null) {
                try { mirror.release(); } catch (Throwable ignored) {}
                mirror = null;
            }
            try {
                scMirror = SurfaceControlMirror.create(
                    "RiffetMainMirror",
                    Display.DEFAULT_DISPLAY,
                    reader.getSurface(),
                    readerWidth,
                    readerHeight,
                    readerWidth,
                    readerHeight
                );
                return true;
            } catch (Throwable ignored) {
                return false;
            }
        }
    }

    private void ensureMirror() throws Exception {
        synchronized (frameLock) {
            if (mirror != null || scMirror != null) return;
            int[] metrics = resolveMetrics();
            int w = Math.max(360, metrics[0]);
            int h = Math.max(360, metrics[1]);
            int d = Math.max(120, metrics[2]);

            readerThread = new HandlerThread("riffet-t2-main-reader");
            readerThread.start();
            readerHandler = new Handler(readerThread.getLooper());
            readerWidth = w;
            readerHeight = h;
            reader = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 3);
            reader.setOnImageAvailableListener(this::onImageAvailable, readerHandler);

            VirtualDisplay created = SurfaceControlMirror.tryAutoMirror(
                dm, "RiffetMainMirror", w, h, d, reader.getSurface()
            );
            if (created != null) {
                mirror = created;
                return;
            }
            scMirror = SurfaceControlMirror.create(
                "RiffetMainMirror",
                Display.DEFAULT_DISPLAY,
                reader.getSurface(),
                w,
                h,
                w,
                h
            );
        }
    }

    private void onImageAvailable(ImageReader r) {
        Image img;
        try {
            img = r.acquireLatestImage();
        } catch (Throwable ignored) {
            return;
        }
        if (img == null) return;
        synchronized (frameLock) {
            if (latestImage != null) {
                try { latestImage.close(); } catch (Throwable ignored) {}
            }
            latestImage = img;
            latestTimestampMs = System.currentTimeMillis();
        }
    }

    private boolean hasFrame() {
        synchronized (frameLock) {
            return latestImage != null || cachedBitmap != null;
        }
    }

    /** Copies the retained Image into reusable bitmaps. Caller must hold {@link #frameLock}. */
    private void convertLatestImageLocked() {
        Image img = latestImage;
        if (img == null) return;
        try {
            Image.Plane plane = img.getPlanes()[0];
            ByteBuffer buffer = plane.getBuffer();
            int pixelStride = plane.getPixelStride();
            int rowStride = plane.getRowStride();
            int rowPadding = Math.max(0, rowStride - pixelStride * readerWidth);
            int rawWidth = readerWidth + rowPadding / Math.max(1, pixelStride);
            if (scratchRawBitmap == null
                || scratchRawBitmap.getWidth() != rawWidth
                || scratchRawBitmap.getHeight() != readerHeight) {
                if (scratchRawBitmap != null) scratchRawBitmap.recycle();
                scratchRawBitmap = Bitmap.createBitmap(rawWidth, readerHeight, Bitmap.Config.ARGB_8888);
            }
            scratchRawBitmap.copyPixelsFromBuffer(buffer);

            if (cachedBitmap == null
                || cachedBitmap.getWidth() != readerWidth
                || cachedBitmap.getHeight() != readerHeight) {
                if (cachedBitmap != null) cachedBitmap.recycle();
                cachedBitmap = Bitmap.createBitmap(readerWidth, readerHeight, Bitmap.Config.ARGB_8888);
                cropCanvas = new Canvas(cachedBitmap);
            }
            cropSrc.set(0, 0, readerWidth, readerHeight);
            cropDst.set(0, 0, readerWidth, readerHeight);
            cropCanvas.drawBitmap(scratchRawBitmap, cropSrc, cropDst, null);
        } finally {
            try { img.close(); } catch (Throwable ignored) {}
            latestImage = null;
        }
    }

    /** Tier B: shell {@code screencap -p} PNG -> Bitmap -> scaled JPEG. Always a fresh frame. */
    private Map<String, Object> captureScreencap(int maxEdge, int quality, boolean includeLuma) {
        byte[] png = null;
        Throwable lastErr = null;
        for (String bin : new String[] { "/system/bin/screencap", "screencap" }) {
            try {
                png = ShellCmd.runBytes(bin, "-p");
                if (png != null && png.length > 8) break;
            } catch (Throwable t) {
                lastErr = t;
            }
        }
        if (png == null || png.length <= 8) {
            Map<String, Object> err = new LinkedHashMap<>();
            err.put("ok", false);
            err.put("code", "SCREENCAP_FAILED");
            err.put("message", "main screen capture unavailable"
                + (lastErr != null ? ": " + lastErr.getMessage() : ""));
            return err;
        }
        Bitmap frame = android.graphics.BitmapFactory.decodeByteArray(png, 0, png.length);
        if (frame == null) {
            Map<String, Object> err = new LinkedHashMap<>();
            err.put("ok", false);
            err.put("code", "SCREENCAP_DECODE_FAILED");
            err.put("message", "screencap PNG could not be decoded");
            return err;
        }
        try {
            return encodeFrame(frame, System.currentTimeMillis(), maxEdge, quality, includeLuma);
        } finally {
            frame.recycle();
        }
    }

    private Map<String, Object> encodeFrame(Bitmap frame, long ts, int maxEdge, int quality, boolean includeLuma) {
        boolean secure = VirtualScreen.isNearlyBlack(frame);
        int clampedEdge = Math.max(128, Math.min(maxEdge, 1600));
        int longEdge = Math.max(frame.getWidth(), frame.getHeight());
        float scale = Math.min(1.0f, (float) clampedEdge / Math.max(1, longEdge));
        Bitmap scaled = scale < 1.0f
            ? Bitmap.createScaledBitmap(frame, Math.max(1, Math.round(frame.getWidth() * scale)),
                Math.max(1, Math.round(frame.getHeight() * scale)), true)
            : frame;
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        scaled.compress(Bitmap.CompressFormat.JPEG, Math.max(25, Math.min(quality, 95)), baos);
        int outW = scaled.getWidth();
        int outH = scaled.getHeight();
        if (scaled != frame) scaled.recycle();

        Map<String, Object> res = new LinkedHashMap<>();
        res.put("ok", true);
        res.put("unchanged", false);
        res.put("displayId", Display.DEFAULT_DISPLAY);
        res.put("width", outW);
        res.put("height", outH);
        res.put("secure", secure);
        res.put("timestampMs", ts);
        res.put("jpegBase64", Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP));

        if (includeLuma) {
            float lScale = Math.min(1.0f, (float) LUMA_EDGE / Math.max(1, longEdge));
            int lw = Math.max(1, Math.round(frame.getWidth() * lScale));
            int lh = Math.max(1, Math.round(frame.getHeight() * lScale));
            Bitmap small = lScale < 1.0f ? Bitmap.createScaledBitmap(frame, lw, lh, true) : frame;
            int[] px = new int[lw * lh];
            small.getPixels(px, 0, lw, 0, 0, lw, lh);
            if (small != frame) small.recycle();
            byte[] luma = new byte[lw * lh];
            for (int i = 0; i < px.length; i++) {
                int c = px[i];
                int r = (c >>> 16) & 0xFF;
                int g = (c >>> 8) & 0xFF;
                int b = c & 0xFF;
                luma[i] = (byte) ((77 * r + 150 * g + 29 * b) >>> 8);
            }
            res.put("lumaWidth", lw);
            res.put("lumaHeight", lh);
            res.put("lumaBase64", Base64.encodeToString(luma, Base64.NO_WRAP));
        }
        return res;
    }

    /**
     * Disables auto-rotation and toggles {@code user_rotation} between 0 and 1, then waits for the
     * real display metrics to reflect the new orientation. Returns {@code [width, height]}.
     */
    int[] rotate() throws Exception {
        int[] before = resolveMetrics();
        try {
            ShellCmd.run("settings", "put", "system", "accelerometer_rotation", "0");
            ShellCmd.Result current = ShellCmd.run("settings", "get", "system", "user_rotation");
            String value = current.output.trim();
            int next = "1".equals(value) ? 0 : 1;
            ShellCmd.run("settings", "put", "system", "user_rotation", String.valueOf(next));
        } catch (Throwable ignored) {
            // Some OEMs restrict settings writes; still report current metrics.
        }

        int[] metrics = before;
        int targetW = before[1];
        int targetH = before[0];
        long deadline = System.currentTimeMillis() + 1200L;
        while (System.currentTimeMillis() < deadline) {
            Thread.sleep(60L);
            metrics = resolveMetrics();
            if (metrics[0] == targetW && metrics[1] == targetH) break;
        }
        width = metrics[0];
        height = metrics[1];
        rotation = metrics[3] & 0x03;
        metricsFetchedAtMs = System.currentTimeMillis();
        // Rebuild the mirror surface on next capture if dimensions rotated.
        if (metrics[0] != readerWidth || metrics[1] != readerHeight) {
            tearDownMirror();
        }
        return metrics;
    }

    private void tearDownMirror() {
        synchronized (bitmapUseLock) {
            synchronized (frameLock) {
                try { if (mirror != null) mirror.release(); } catch (Throwable ignored) {}
                mirror = null;
                try { if (scMirror != null) scMirror.close(); } catch (Throwable ignored) {}
                scMirror = null;
                try { if (reader != null) reader.close(); } catch (Throwable ignored) {}
                reader = null;
                readerHandler = null;
                if (readerThread != null) {
                    readerThread.quitSafely();
                    readerThread = null;
                }
                if (latestImage != null) {
                    try { latestImage.close(); } catch (Throwable ignored) {}
                    latestImage = null;
                }
                if (scratchRawBitmap != null) {
                    scratchRawBitmap.recycle();
                    scratchRawBitmap = null;
                }
                if (cachedBitmap != null) {
                    cachedBitmap.recycle();
                    cachedBitmap = null;
                }
                cropCanvas = null;
                latestTimestampMs = 0L;
            }
        }
    }

    void close() {
        if (dm != null && displayListener != null) {
            try { dm.unregisterDisplayListener(displayListener); } catch (Throwable ignored) {}
            displayListener = null;
        }
        if (displayListenerThread != null) {
            try { displayListenerThread.quitSafely(); } catch (Throwable ignored) {}
            displayListenerThread = null;
        }
        synchronized (bitmapUseLock) {
            releaseStreamMirrorLocked();
        }
        tearDownMirror();
    }

    private static DisplayManager obtainDisplayManager(Context ctx) {
        try {
            java.lang.reflect.Constructor<DisplayManager> ctor =
                DisplayManager.class.getDeclaredConstructor(Context.class);
            ctor.setAccessible(true);
            return ctor.newInstance(ctx);
        } catch (Throwable ignored) {
            return (DisplayManager) ctx.getSystemService(Context.DISPLAY_SERVICE);
        }
    }
}
