package riffet.t2;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Base64;
import android.view.Display;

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

    final int width;
    final int height;
    final int dpi;
    final int displayId;
    final boolean trusted;
    final boolean ownFocus;

    private final HandlerThread readerThread;
    private final ImageReader reader;
    private final VirtualDisplay virtualDisplay;
    private final Object frameLock = new Object();
    private Bitmap latestBitmap;
    private long latestTimestampMs;

    VirtualScreen(Context systemContext, int width, int height, int dpi) {
        this.width = width;
        this.height = height;
        this.dpi = dpi;
        this.readerThread = new HandlerThread("riffet-t2-reader");
        this.readerThread.start();
        Handler handler = new Handler(readerThread.getLooper());
        this.reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2);
        this.reader.setOnImageAvailableListener(this::onImageAvailable, handler);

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
        Image img = null;
        try {
            img = r.acquireLatestImage();
            if (img == null) return;
            Image.Plane plane = img.getPlanes()[0];
            ByteBuffer buffer = plane.getBuffer();
            int pixelStride = plane.getPixelStride();
            int rowStride = plane.getRowStride();
            int rowPadding = rowStride - pixelStride * width;
            Bitmap raw = Bitmap.createBitmap(width + rowPadding / pixelStride, height, Bitmap.Config.ARGB_8888);
            raw.copyPixelsFromBuffer(buffer);
            Bitmap cropped = rowPadding == 0 ? raw : Bitmap.createBitmap(raw, 0, 0, width, height);
            if (cropped != raw) raw.recycle();
            synchronized (frameLock) {
                if (latestBitmap != null && latestBitmap != cropped) latestBitmap.recycle();
                latestBitmap = cropped;
                latestTimestampMs = System.currentTimeMillis();
            }
        } catch (Throwable ignored) {
            // Surface reconfiguration or transient reader race.
        } finally {
            if (img != null) img.close();
        }
    }

    boolean hasFrame() {
        synchronized (frameLock) {
            return latestBitmap != null;
        }
    }

    Map<String, Object> capture(int maxEdge, int quality, boolean includeLuma) {
        // Pull once synchronously in case listener hasn't drained yet.
        onImageAvailable(reader);
        Bitmap copy;
        long ts;
        synchronized (frameLock) {
            if (latestBitmap == null) {
                Map<String, Object> empty = new LinkedHashMap<>();
                empty.put("ok", false);
                empty.put("code", "NO_FRAME");
                empty.put("message", "Virtual display has not rendered a frame yet; launch an app on it first");
                return empty;
            }
            copy = latestBitmap.copy(Bitmap.Config.ARGB_8888, false);
            ts = latestTimestampMs;
        }
        try {
            boolean secure = isNearlyBlack(copy);
            int clampedEdge = Math.max(256, Math.min(maxEdge, 1600));
            int longEdge = Math.max(copy.getWidth(), copy.getHeight());
            float scale = Math.min(1.0f, (float) clampedEdge / Math.max(1, longEdge));
            Bitmap scaled = scale < 1.0f
                ? Bitmap.createScaledBitmap(copy, Math.max(1, Math.round(copy.getWidth() * scale)), Math.max(1, Math.round(copy.getHeight() * scale)), true)
                : copy;
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            scaled.compress(Bitmap.CompressFormat.JPEG, Math.max(40, Math.min(quality, 95)), baos);
            int outW = scaled.getWidth();
            int outH = scaled.getHeight();
            if (scaled != copy) scaled.recycle();

            Map<String, Object> res = new LinkedHashMap<>();
            res.put("ok", true);
            res.put("displayId", displayId);
            res.put("width", outW);
            res.put("height", outH);
            res.put("secure", secure);
            res.put("timestampMs", ts);
            res.put("jpegBase64", Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP));

            if (includeLuma) {
                float lScale = Math.min(1.0f, (float) LUMA_EDGE / Math.max(1, longEdge));
                int lw = Math.max(1, Math.round(copy.getWidth() * lScale));
                int lh = Math.max(1, Math.round(copy.getHeight() * lScale));
                Bitmap small = lScale < 1.0f ? Bitmap.createScaledBitmap(copy, lw, lh, true) : copy;
                int[] px = new int[lw * lh];
                small.getPixels(px, 0, lw, 0, 0, lw, lh);
                if (small != copy) small.recycle();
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
        } finally {
            copy.recycle();
        }
    }

    private static boolean isNearlyBlack(Bitmap bmp) {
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
        try { virtualDisplay.release(); } catch (Throwable ignored) {}
        try { reader.close(); } catch (Throwable ignored) {}
        synchronized (frameLock) {
            if (latestBitmap != null) {
                latestBitmap.recycle();
                latestBitmap = null;
            }
        }
        readerThread.quitSafely();
    }
}
