package riffet.t2;

import android.content.Context;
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
import android.util.Base64;
import android.view.Display;
import android.view.Surface;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Manages a hidden Android 14+ VirtualDisplay backed by an RGBA_8888 [ImageReader].
 * Caches the latest rendered frame on a dedicated HandlerThread so `capture()` works even on
 * completely static screens (zero extra permission dialogs, works while main screen is busy/locked).
 */
final class VirtualScreen {
    private static final int FLAG_PUBLIC = 1 << 0;
    private static final int FLAG_OWN_CONTENT_ONLY = 1 << 3;
    private static final int FLAG_SUPPORTS_TOUCH = 1 << 6;
    private static final int FLAG_ROTATES_WITH_CONTENT = 1 << 7;
    private static final int FLAG_DESTROY_CONTENT_ON_REMOVAL = 1 << 8;
    private static final int FLAG_SHOULD_SHOW_SYSTEM_DECORATIONS = 1 << 9;
    private static final int FLAG_TRUSTED = 1 << 10;
    private static final int FLAG_OWN_DISPLAY_GROUP = 1 << 11;
    private static final int FLAG_ALWAYS_UNLOCKED = 1 << 12;
    private static final int FLAG_OWN_FOCUS = 1 << 14;
    private static final int LUMA_EDGE = 160;

    /** Live viewport geometry; swapped by {@link #rotate()} and read by the dispatch thread. */
    volatile int width;
    volatile int height;
    final int dpi;
    final int displayId;
    final boolean trusted;
    final boolean ownFocus;

    private final HandlerThread readerThread;
    private Handler readerHandler;
    private ImageReader reader;
    private final VirtualDisplay virtualDisplay;
    private final Object frameLock = new Object();
    /** Serializes encoding against bitmap recycling in rotate()/close() without an extra full-frame copy. */
    private final Object bitmapUseLock = new Object();
    /** Latest acquired-but-not-yet-converted Image; only the reader thread stores it. */
    private Image latestImage;
    /** Reusable full-row-stride scratch bitmap, reallocated only when stride/dimensions change. */
    private Bitmap scratchRawBitmap;
    /** Reusable cropped frame bitmap handed to capture compression; never recycled per frame. */
    private Bitmap cachedBitmap;
    private Canvas cropCanvas;
    private final Rect cropSrc = new Rect();
    private final Rect cropDst = new Rect();
    private long latestTimestampMs;
    /** Encoder input Surface currently owning the display output, or null when the ImageReader owns it. */
    private volatile Surface encoderSurface;
    /** Fired after a temporary ImageReader grab re-attaches the encoder so it can request an IDR. */
    private volatile Runnable encoderReattachCallback;

    VirtualScreen(Context systemContext, int width, int height, int dpi) {
        this.width = width;
        this.height = height;
        this.dpi = dpi;
        this.readerThread = new HandlerThread("riffet-t2-reader");
        this.readerThread.start();
        this.readerHandler = new Handler(readerThread.getLooper());
        this.reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 3);
        this.reader.setOnImageAvailableListener(this::onImageAvailable, readerHandler);

        DisplayManager dm = obtainDisplayManager(systemContext);
        if (dm == null) throw new IllegalStateException("DisplayManager unavailable");

        // Deliberately omit FLAG_SHOULD_SHOW_SYSTEM_DECORATIONS so OEM desktop modes (e.g. Samsung DeX)
        // stay silent on the main display and apps get the full virtual viewport without a taskbar.
        int baseFlags = FLAG_PUBLIC | FLAG_OWN_CONTENT_ONLY | FLAG_SUPPORTS_TOUCH
            | FLAG_ROTATES_WITH_CONTENT | FLAG_DESTROY_CONTENT_ON_REMOVAL;

        // Progressive flag negotiation across Android 14/15/16 & OEMs (Samsung One UI, Honor MagicOS, AOSP).
        int[] flagTiers = new int[] {
            baseFlags | FLAG_TRUSTED | FLAG_OWN_DISPLAY_GROUP | FLAG_ALWAYS_UNLOCKED | FLAG_OWN_FOCUS,
            baseFlags | FLAG_TRUSTED | FLAG_OWN_DISPLAY_GROUP | FLAG_OWN_FOCUS,
            baseFlags | FLAG_TRUSTED | FLAG_OWN_DISPLAY_GROUP,
            baseFlags | FLAG_TRUSTED,
            baseFlags,
        };

        VirtualDisplay created = null;
        int grantedFlags = 0;
        Throwable lastErr = null;
        for (int candidate : flagTiers) {
            try {
                created = dm.createVirtualDisplay("RiffetVirtual", width, height, dpi, reader.getSurface(), candidate);
                if (created != null && created.getDisplay() != null && created.getDisplay().getDisplayId() > 0) {
                    grantedFlags = candidate;
                    break;
                }
            } catch (Throwable t) {
                lastErr = t;
            }
        }
        if (created == null || created.getDisplay() == null) {
            reader.close();
            readerThread.quitSafely();
            throw new IllegalStateException("createVirtualDisplay failed: " + (lastErr != null ? lastErr.getMessage() : "null"));
        }

        this.virtualDisplay = created;
        Display display = created.getDisplay();
        this.displayId = display.getDisplayId();
        int actualFlags = display.getFlags();
        // Display.FLAG_TRUSTED is @hide (1 << 7 in AOSP Display.java).
        int displayFlagTrusted = 1 << 7;
        this.trusted = (grantedFlags & FLAG_TRUSTED) != 0 && ((actualFlags & displayFlagTrusted) != 0 || actualFlags == 0);
        this.ownFocus = (grantedFlags & FLAG_OWN_FOCUS) != 0;
    }

    private void onImageAvailable(ImageReader r) {
        Image img;
        try {
            img = r.acquireLatestImage();
        } catch (Throwable ignored) {
            // Reader closed / surface reconfiguration race.
            return;
        }
        if (img == null) return;
        synchronized (frameLock) {
            // Only one unconsumed Image is retained; close the previous one so its GraphicBuffer
            // returns to the reader instead of accumulating. No Bitmap allocation or pixel copy
            // happens here, so 60 Hz vsync callbacks never churn the heap.
            if (latestImage != null) {
                try { latestImage.close(); } catch (Throwable ignored) {}
            }
            latestImage = img;
            latestTimestampMs = System.currentTimeMillis();
        }
    }

    boolean hasFrame() {
        synchronized (frameLock) {
            return latestImage != null || cachedBitmap != null;
        }
    }

    Map<String, Object> capture(int maxEdge, int quality, boolean includeLuma, long sinceTimestampMs) {
        synchronized (bitmapUseLock) {
            if (encoderSurface != null) {
                // The encoder owns the display surface, so the ImageReader receives no new frames.
                // Serve the last cached still; only briefly borrow the ImageReader when we have
                // never produced a bitmap (e.g. observe before the first pull during streaming).
                boolean hasRetained;
                synchronized (frameLock) {
                    hasRetained = cachedBitmap != null || latestImage != null;
                }
                if (!hasRetained) temporaryGrabStill();
            }
            // Pull once synchronously in case the listener hasn't drained yet.
            onImageAvailable(reader);
            Bitmap frame;
            long ts;
            synchronized (frameLock) {
                if (latestImage == null && cachedBitmap == null) {
                    Map<String, Object> empty = new LinkedHashMap<>();
                    empty.put("ok", false);
                    empty.put("code", "NO_FRAME");
                    empty.put("message", "Virtual display has not rendered a frame yet; launch an app on it first");
                    return empty;
                }
                if (sinceTimestampMs > 0 && latestTimestampMs > 0 && latestTimestampMs <= sinceTimestampMs) {
                    // Caller already holds this exact frame: no pixel work at all.
                    Map<String, Object> unchanged = new LinkedHashMap<>();
                    unchanged.put("ok", true);
                    unchanged.put("unchanged", true);
                    unchanged.put("displayId", displayId);
                    unchanged.put("timestampMs", latestTimestampMs);
                    return unchanged;
                }
                if (latestImage != null) {
                    try {
                        convertLatestImageLocked();
                    } catch (Throwable ignored) {
                        // Surface reconfiguration or transient reader race; keep the previous cached frame.
                    }
                }
                if (cachedBitmap == null) {
                    Map<String, Object> empty = new LinkedHashMap<>();
                    empty.put("ok", false);
                    empty.put("code", "NO_FRAME");
                    empty.put("message", "Virtual display has not rendered a frame yet; launch an app on it first");
                    return empty;
                }
                frame = cachedBitmap;
                ts = latestTimestampMs;
            }
            boolean secure = isNearlyBlack(frame);
            int clampedEdge = Math.max(128, Math.min(maxEdge, 1600));
            int longEdge = Math.max(frame.getWidth(), frame.getHeight());
            float scale = Math.min(1.0f, (float) clampedEdge / Math.max(1, longEdge));
            Bitmap scaled = scale < 1.0f
                ? Bitmap.createScaledBitmap(frame, Math.max(1, Math.round(frame.getWidth() * scale)), Math.max(1, Math.round(frame.getHeight() * scale)), true)
                : frame;
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            scaled.compress(Bitmap.CompressFormat.JPEG, Math.max(25, Math.min(quality, 95)), baos);
            int outW = scaled.getWidth();
            int outH = scaled.getHeight();
            if (scaled != frame) scaled.recycle();

            Map<String, Object> res = new LinkedHashMap<>();
            res.put("ok", true);
            res.put("unchanged", false);
            res.put("displayId", displayId);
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
    }

    /**
     * Points the virtual display at the encoder's input Surface. Serialized against
     * {@link #capture} bitmap conversion and {@link #rotate} via {@link #bitmapUseLock}. The
     * display is NOT resized: SurfaceFlinger scales the native viewport into the encoder buffer.
     */
    void attachEncoderSurface(Surface surface) {
        if (surface == null) throw new IllegalArgumentException("encoder surface is null");
        synchronized (bitmapUseLock) {
            try {
                virtualDisplay.setSurface(surface);
            } catch (Throwable t) {
                throw new IllegalStateException("setSurface(encoder) failed: " + t.getMessage(), t);
            }
            encoderSurface = surface;
        }
    }

    /** Restores the ImageReader surface so pull-capture / JPEG fallback works again. */
    void detachEncoderSurface() {
        synchronized (bitmapUseLock) {
            encoderSurface = null;
            try {
                virtualDisplay.setSurface(reader.getSurface());
            } catch (Throwable ignored) {
                // Display/reader torn down concurrently; close() releases everything anyway.
            }
        }
    }

    void setEncoderReattachCallback(Runnable callback) {
        encoderReattachCallback = callback;
    }

    /**
     * Rare fallback for {@link #capture} while streaming with no retained bitmap: briefly switch
     * the display back to the ImageReader, wait for one frame, convert it, then hand the encoder
     * surface back. Never throws — callers fall back to NO_FRAME / the cached bitmap.
     */
    private void temporaryGrabStill() {
        Surface enc = encoderSurface;
        if (enc == null) return;
        try {
            try {
                virtualDisplay.setSurface(reader.getSurface());
            } catch (Throwable ignored) {
                return;
            }
            long deadline = System.currentTimeMillis() + 700L;
            while (System.currentTimeMillis() < deadline) {
                onImageAvailable(reader);
                boolean have;
                synchronized (frameLock) {
                    have = latestImage != null;
                }
                if (have) break;
                try { Thread.sleep(30L); } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
            synchronized (frameLock) {
                if (latestImage != null) {
                    try { convertLatestImageLocked(); } catch (Throwable ignored) {}
                }
            }
        } catch (Throwable ignored) {
            // Surface race; keep any previous cached frame.
        } finally {
            try {
                virtualDisplay.setSurface(enc);
            } catch (Throwable ignored) {}
            Runnable cb = encoderReattachCallback;
            if (cb != null) {
                try { cb.run(); } catch (Throwable ignored) {}
            }
        }
    }

    /**
     * Swaps the virtual display's orientation live: resizes the {@link VirtualDisplay}, recreates
     * the {@link ImageReader} at the new geometry and re-attaches its surface. Geometry-bound
     * cached bitmaps are dropped so the next capture rebuilds them at the swapped dimensions.
     *
     * @return {@code [newWidth, newHeight]}.
     */
    int[] rotate() {
        synchronized (bitmapUseLock) {
            // The daemon stops any active media stream before rotating, which detaches the encoder
            // surface. If a stream somehow remains, the new-reader setSurface() below supersedes it;
            // drop the stale binding so capture() stays on the ImageReader path.
            encoderSurface = null;
            final int newWidth = height;
            final int newHeight = width;
            ImageReader newReader = ImageReader.newInstance(newWidth, newHeight, PixelFormat.RGBA_8888, 3);
            try {
                virtualDisplay.resize(newWidth, newHeight, dpi);
                virtualDisplay.setSurface(newReader.getSurface());
            } catch (Throwable t) {
                try { newReader.close(); } catch (Throwable ignored) {}
                throw t;
            }
            synchronized (frameLock) {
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

                ImageReader oldReader = reader;
                reader = newReader;
                width = newWidth;
                height = newHeight;
                latestTimestampMs = 0L;

                try { oldReader.setOnImageAvailableListener(null, null); } catch (Throwable ignored) {}
                try { oldReader.close(); } catch (Throwable ignored) {}
            }
            // Attach listener only after width/height and reader are swapped cleanly.
            newReader.setOnImageAvailableListener(this::onImageAvailable, readerHandler);
            return new int[] { width, height };
        }
    }

    /**
     * Copies the retained Image into reusable bitmaps. Caller must hold {@link #frameLock}.
     * The raw stride-padded buffer lands in {@link #scratchRawBitmap}; the row padding is cropped
     * into {@link #cachedBitmap} via a reused Canvas so no per-frame Bitmap is allocated.
     */
    private void convertLatestImageLocked() {
        Image img = latestImage;
        if (img == null) return;
        try {
            Image.Plane plane = img.getPlanes()[0];
            ByteBuffer buffer = plane.getBuffer();
            int pixelStride = plane.getPixelStride();
            int rowStride = plane.getRowStride();
            int rowPadding = Math.max(0, rowStride - pixelStride * width);
            int rawWidth = width + rowPadding / Math.max(1, pixelStride);
            if (scratchRawBitmap == null
                || scratchRawBitmap.getWidth() != rawWidth
                || scratchRawBitmap.getHeight() != height) {
                if (scratchRawBitmap != null) scratchRawBitmap.recycle();
                scratchRawBitmap = Bitmap.createBitmap(rawWidth, height, Bitmap.Config.ARGB_8888);
            }
            scratchRawBitmap.copyPixelsFromBuffer(buffer);

            if (cachedBitmap == null
                || cachedBitmap.getWidth() != width
                || cachedBitmap.getHeight() != height) {
                if (cachedBitmap != null) cachedBitmap.recycle();
                cachedBitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
                cropCanvas = new Canvas(cachedBitmap);
            }
            cropSrc.set(0, 0, width, height);
            cropDst.set(0, 0, width, height);
            cropCanvas.drawBitmap(scratchRawBitmap, cropSrc, cropDst, null);
        } finally {
            try { img.close(); } catch (Throwable ignored) {}
            latestImage = null;
        }
    }

    static boolean isNearlyBlack(Bitmap bmp) {
        int w = bmp.getWidth();
        int h = bmp.getHeight();
        if (w < 10 || h < 10) return false;
        for (int i = 0; i < 8; i++) {
            for (int j = 0; j < 8; j++) {
                int p = bmp.getPixel((w - 1) * i / 7, (h - 1) * j / 7);
                int sum = ((p >>> 16) & 0xFF) + ((p >>> 8) & 0xFF) + (p & 0xFF);
                if (sum > 24) return false;
            }
        }
        return true;
    }

    private static DisplayManager obtainDisplayManager(Context ctx) {
        try {
            java.lang.reflect.Constructor<DisplayManager> ctor = DisplayManager.class.getDeclaredConstructor(Context.class);
            ctor.setAccessible(true);
            return ctor.newInstance(ctx);
        } catch (Throwable ignored) {
            return (DisplayManager) ctx.getSystemService(Context.DISPLAY_SERVICE);
        }
    }

    void close() {
        synchronized (bitmapUseLock) {
            encoderSurface = null;
            encoderReattachCallback = null;
            try { virtualDisplay.release(); } catch (Throwable ignored) {}
            try { reader.close(); } catch (Throwable ignored) {}
            synchronized (frameLock) {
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
            }
        }
        readerThread.quitSafely();
    }
}
