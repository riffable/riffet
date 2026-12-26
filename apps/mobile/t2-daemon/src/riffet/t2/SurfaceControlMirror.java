package riffet.t2;

import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.os.IBinder;
import android.view.Surface;

import java.lang.reflect.Method;
import java.util.concurrent.atomic.AtomicBoolean;

import dalvik.system.PathClassLoader;

/**
 * Shared display mirror helper implementing the two-tier acquisition strategy under shell UID 2000:
 * <ol>
 *   <li><b>Tier A1 ({@code auto_mirror})</b>: {@link DisplayManager#createVirtualDisplay} with
 *       {@code FLAG_PUBLIC | FLAG_AUTO_MIRROR} (default display only).</li>
 *   <li><b>Tier A2 ({@code surface_control})</b>: reflection fallback via
 *       {@code SurfaceControl.createDisplay} (Android 11-13) or
 *       {@code com.android.server.display.DisplayControl.createDisplay} (Android 14-16) +
 *       {@code setDisplaySurface / setDisplayProjection / setDisplayLayerStack}. Works for both
 *       the main display ({@code displayId = 0}) and hidden virtual displays.</li>
 * </ol>
 */
final class SurfaceControlMirror {
    private static final int FLAG_PUBLIC = 1 << 0;
    private static final int FLAG_AUTO_MIRROR = 1 << 4;

    private final Class<?> scClass;
    private final Class<?> destroyOwnerClass;
    private final IBinder token;
    private final int dstWidth;
    private final int dstHeight;
    private final AtomicBoolean closed = new AtomicBoolean(false);

    private SurfaceControlMirror(
        Class<?> scClass,
        Class<?> destroyOwnerClass,
        IBinder token,
        int dstWidth,
        int dstHeight
    ) {
        this.scClass = scClass;
        this.destroyOwnerClass = destroyOwnerClass;
        this.token = token;
        this.dstWidth = dstWidth;
        this.dstHeight = dstHeight;
    }

    /**
     * Tier A1 helper: attempts {@code FLAG_PUBLIC | FLAG_AUTO_MIRROR} VirtualDisplay creation.
     * Returns {@code null} instead of throwing when OEM policies or API constraints reject it.
     */
    static VirtualDisplay tryAutoMirror(
        DisplayManager dm,
        String name,
        int width,
        int height,
        int dpi,
        Surface surface
    ) {
        if (dm == null || surface == null) return null;
        try {
            VirtualDisplay vd = dm.createVirtualDisplay(
                name,
                width,
                height,
                Math.max(120, dpi),
                surface,
                FLAG_PUBLIC | FLAG_AUTO_MIRROR
            );
            if (vd == null || vd.getDisplay() == null) {
                if (vd != null) {
                    try { vd.release(); } catch (Throwable ignored) {}
                }
                return null;
            }
            return vd;
        } catch (Throwable ignored) {
            return null;
        }
    }

    /**
     * Tier A2 helper: creates a SurfaceFlinger mirror display targeting {@code displayId}'s layer
     * stack and projects {@code (0,0,srcWidth,srcHeight)} onto {@code (0,0,dstWidth,dstHeight)}.
     */
    static SurfaceControlMirror create(
        String name,
        int displayId,
        Surface surface,
        int srcWidth,
        int srcHeight,
        int dstWidth,
        int dstHeight
    ) throws Exception {
        if (surface == null) throw new IllegalArgumentException("mirror surface is null");
        Class<?> scClass = Class.forName("android.view.SurfaceControl");
        IBinder token = null;
        Class<?> ownerClass = null;

        // 1. Android 11-13: SurfaceControl.createDisplay(String, boolean)
        try {
            Method createDisplay = scClass.getMethod("createDisplay", String.class, boolean.class);
            token = (IBinder) createDisplay.invoke(null, name, Boolean.FALSE);
            ownerClass = scClass;
        } catch (Throwable ignored) {
            // Fall through to Android 14-16 DisplayControl.
        }

        // 2. Android 14-16: com.android.server.display.DisplayControl.createDisplay(String, boolean)
        if (token == null) {
            Class<?> dcClass = loadDisplayControlClass();
            if (dcClass != null) {
                Method createDisplay = dcClass.getMethod("createDisplay", String.class, boolean.class);
                token = (IBinder) createDisplay.invoke(null, name, Boolean.FALSE);
                ownerClass = dcClass;
            }
        }

        if (token == null) {
            throw new IllegalStateException("Neither SurfaceControl nor DisplayControl createDisplay succeeded");
        }

        int layerStack = resolveLayerStack(displayId);
        Rect layerStackRect = new Rect(0, 0, Math.max(1, srcWidth), Math.max(1, srcHeight));
        Rect displayRect = new Rect(0, 0, Math.max(1, dstWidth), Math.max(1, dstHeight));

        try {
            Method openTx = scClass.getMethod("openTransaction");
            Method closeTx = scClass.getMethod("closeTransaction");
            Method setSurface = scClass.getMethod("setDisplaySurface", IBinder.class, Surface.class);
            Method setProjection = scClass.getMethod(
                "setDisplayProjection", IBinder.class, int.class, Rect.class, Rect.class
            );
            Method setLayerStack = scClass.getMethod("setDisplayLayerStack", IBinder.class, int.class);

            openTx.invoke(null);
            try {
                setSurface.invoke(null, token, surface);
                setProjection.invoke(null, token, 0, layerStackRect, displayRect);
                setLayerStack.invoke(null, token, layerStack);
            } finally {
                closeTx.invoke(null);
            }
        } catch (Throwable t) {
            destroyToken(ownerClass, token);
            if (t instanceof Exception) throw (Exception) t;
            throw new IllegalStateException("SurfaceControl mirror configuration failed", t);
        }

        return new SurfaceControlMirror(scClass, ownerClass, token, dstWidth, dstHeight);
    }

    /** Updates the source projection rect after a live screen rotation. */
    void updateProjection(int srcWidth, int srcHeight) {
        if (closed.get() || srcWidth <= 0 || srcHeight <= 0) return;
        try {
            Method openTx = scClass.getMethod("openTransaction");
            Method closeTx = scClass.getMethod("closeTransaction");
            Method setProjection = scClass.getMethod(
                "setDisplayProjection", IBinder.class, int.class, Rect.class, Rect.class
            );
            Rect layerStackRect = new Rect(0, 0, srcWidth, srcHeight);
            Rect displayRect = new Rect(0, 0, dstWidth, dstHeight);
            openTx.invoke(null);
            try {
                setProjection.invoke(null, token, 0, layerStackRect, displayRect);
            } finally {
                closeTx.invoke(null);
            }
        } catch (Throwable ignored) {
            // Best-effort hot projection refresh.
        }
    }

    void close() {
        if (!closed.compareAndSet(false, true)) return;
        destroyToken(destroyOwnerClass, token);
    }

    private static void destroyToken(Class<?> ownerClass, IBinder token) {
        if (ownerClass == null || token == null) return;
        try {
            ownerClass.getMethod("destroyDisplay", IBinder.class).invoke(null, token);
        } catch (Throwable ignored) {}
    }

    private static Class<?> loadDisplayControlClass() {
        final String name = "com.android.server.display.DisplayControl";
        try {
            return Class.forName(name);
        } catch (Throwable ignored) {
            // Not on default bootclasspath; load from services.jar.
        }
        try {
            PathClassLoader loader = new PathClassLoader(
                "/system/framework/services.jar",
                ClassLoader.getSystemClassLoader()
            );
            return loader.loadClass(name);
        } catch (Throwable ignored) {
            return null;
        }
    }

    static int resolveLayerStack(int displayId) {
        try {
            Class<?> dmgClass = Class.forName("android.hardware.display.DisplayManagerGlobal");
            Object dmg = dmgClass.getMethod("getInstance").invoke(null);
            Object info = dmgClass.getMethod("getDisplayInfo", int.class).invoke(dmg, displayId);
            if (info != null) {
                return info.getClass().getField("layerStack").getInt(info);
            }
        } catch (Throwable ignored) {
            // Default layer stack 0 for primary display.
        }
        return displayId == 0 ? 0 : displayId;
    }

    /** Queries {@code DisplayManagerGlobal.getDisplayInfo} for {@code [width, height, dpi, rotation]}. */
    static int[] queryDisplayInfo(int displayId) {
        try {
            Class<?> dmgClass = Class.forName("android.hardware.display.DisplayManagerGlobal");
            Object dmg = dmgClass.getMethod("getInstance").invoke(null);
            Object info = dmgClass.getMethod("getDisplayInfo", int.class).invoke(dmg, displayId);
            if (info != null) {
                int w = info.getClass().getField("logicalWidth").getInt(info);
                int h = info.getClass().getField("logicalHeight").getInt(info);
                int dpi = info.getClass().getField("logicalDensityDpi").getInt(info);
                int rot = info.getClass().getField("rotation").getInt(info) & 0x03;
                if (w > 0 && h > 0) {
                    return new int[] { w, h, Math.max(120, dpi), rot };
                }
            }
        } catch (Throwable ignored) {}
        return null;
    }
}
