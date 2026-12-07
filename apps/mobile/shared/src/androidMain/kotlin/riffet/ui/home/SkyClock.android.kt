package riffet.ui.home

import android.content.pm.ApplicationInfo
import riffet.shared.RiffetAndroid

/**
 * A debuggable build reads `debug.riffet.sky.time` (`HH:MM`, set with `adb shell setprop`) so 天空 can be checked
 * at any hour without changing the device's clock; a release build never looks.
 */
internal actual fun debugSkyHours(): Float? {
    val context = runCatching { RiffetAndroid.requireContext() }.getOrNull() ?: return null
    if (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE == 0) return null
    val value = runCatching {
        Class.forName("android.os.SystemProperties").getMethod("get", String::class.java).invoke(null, DebugSkyTimeProperty) as String
    }.getOrNull()
    return value?.let(::parseSkyHours)
}

private const val DebugSkyTimeProperty = "debug.riffet.sky.time"
