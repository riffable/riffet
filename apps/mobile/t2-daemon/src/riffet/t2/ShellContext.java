package riffet.t2;

import android.content.AttributionSource;
import android.content.ContentResolver;
import android.content.Context;
import android.content.ContextWrapper;
import android.os.Build;
import android.os.IBinder;
import android.os.Process;
import android.os.UserManager;

import java.lang.reflect.Constructor;
import java.lang.reflect.Method;

/**
 * Context shim declaring `com.android.shell` (UID 2000) across Android 14/15/16 and OEMs.
 *
 * Wraps `ActivityThread.systemMain().getSystemContext()` when available (needed by Android 16's
 * `DisplayManager.createVirtualDisplay`, which queries `UserManager.isVisibleBackgroundUsersSupported()`),
 * while gracefully falling back to a `null` base on OEMs (e.g. MIUI) where `systemMain()` throws
 * during resource initialization.
 */
final class ShellContext extends ContextWrapper {
    static final String SHELL_PACKAGE = "com.android.shell";
    private UserManager fallbackUserManager;

    ShellContext() {
        super(tryObtainSystemContext());
    }

    private static Context tryObtainSystemContext() {
        try {
            Class<?> atClass = Class.forName("android.app.ActivityThread");
            Method currentMethod = atClass.getDeclaredMethod("currentActivityThread");
            Object at = currentMethod.invoke(null);
            if (at == null) {
                Method systemMain = atClass.getDeclaredMethod("systemMain");
                at = systemMain.invoke(null);
            }
            if (at != null) {
                Method getSysCtx = atClass.getDeclaredMethod("getSystemContext");
                Object ctx = getSysCtx.invoke(at);
                if (ctx instanceof Context) return (Context) ctx;
            }
        } catch (Throwable ignored) {
            // Fall back to base == null on OEM builds where systemMain() fails.
        }
        return null;
    }

    @Override
    public String getPackageName() {
        return SHELL_PACKAGE;
    }

    @Override
    public String getOpPackageName() {
        return SHELL_PACKAGE;
    }

    @Override
    public String getAttributionTag() {
        return null;
    }

    @Override
    public Context getApplicationContext() {
        return this;
    }

    @Override
    public AttributionSource getAttributionSource() {
        if (Build.VERSION.SDK_INT >= 31) {
            return new AttributionSource.Builder(Process.myUid())
                .setPackageName(SHELL_PACKAGE)
                .build();
        }
        return super.getAttributionSource();
    }

    @Override
    public ContentResolver getContentResolver() {
        return getBaseContext() != null ? super.getContentResolver() : null;
    }

    @Override
    public String getSystemServiceName(Class<?> serviceClass) {
        if (getBaseContext() != null) {
            return super.getSystemServiceName(serviceClass);
        }
        if (serviceClass == UserManager.class) return Context.USER_SERVICE;
        return null;
    }

    @Override
    public Object getSystemService(String name) {
        if (getBaseContext() != null) {
            return super.getSystemService(name);
        }
        if (Context.USER_SERVICE.equals(name)) {
            return obtainFallbackUserManager();
        }
        return null;
    }

    private UserManager obtainFallbackUserManager() {
        if (fallbackUserManager != null) return fallbackUserManager;
        try {
            Class<?> sm = Class.forName("android.os.ServiceManager");
            IBinder binder = (IBinder) sm.getMethod("getService", String.class).invoke(null, Context.USER_SERVICE);
            Class<?> stub = Class.forName("android.os.IUserManager$Stub");
            Object iface = stub.getMethod("asInterface", IBinder.class).invoke(null, binder);
            Class<?> iumClass = Class.forName("android.os.IUserManager");
            Constructor<UserManager> ctor = UserManager.class.getDeclaredConstructor(Context.class, iumClass);
            ctor.setAccessible(true);
            fallbackUserManager = ctor.newInstance(this, iface);
        } catch (Throwable ignored) {
            // Best-effort fallback only.
        }
        return fallbackUserManager;
    }

    // Hidden Android API used by DisplayManagerGlobal on some OEM builds.
    public int getUserId() {
        return 0;
    }

    public int getDeviceId() {
        return 0;
    }
}
