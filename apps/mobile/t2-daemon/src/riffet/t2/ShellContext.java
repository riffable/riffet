package riffet.t2;

import android.content.AttributionSource;
import android.content.ContentResolver;
import android.content.Context;
import android.content.ContextWrapper;
import android.os.Build;
import android.os.Process;

/**
 * Lightweight Context shim declaring `com.android.shell` (UID 2000) without invoking
 * `ActivityThread.systemMain()` (which triggers OEM Resources/Theme crashes on MIUI/MagicOS).
 * Pattern inspired by Scrcpy's `FakeContext` (Apache-2.0).
 */
final class ShellContext extends ContextWrapper {
    static final String SHELL_PACKAGE = "com.android.shell";

    ShellContext() {
        super(null);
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
        return null;
    }

    // Hidden Android API used by DisplayManagerGlobal on some OEM builds.
    public int getUserId() {
        return 0;
    }

    public int getDeviceId() {
        return 0;
    }
}
