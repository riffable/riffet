package riffet.prose

import android.util.Log

/**
 * JNI declarations matching `crates/riffet-prose/src/jni.rs` (`Java_riffet_prose_RiffetProseJni_native*`).
 * Preserved by ProGuard/R8 rules in `apps/mobile/androidApp/proguard-rules.pro`.
 */
object RiffetProseJni {
    val isLoaded: Boolean = try {
        System.loadLibrary("riffet_prose")
        val hash = try { nativeBuildHash()?.take(12) ?: "?" } catch (_: Throwable) { "?" }
        Log.i("RiffetLifecycle", "prose.native loaded buildHash=$hash")
        true
    } catch (e: UnsatisfiedLinkError) {
        Log.w("RiffetLifecycle", "prose.native unavailable: ${e.message}")
        false
    } catch (e: SecurityException) {
        Log.w("RiffetLifecycle", "prose.native blocked: ${e.message}")
        false
    }

    @JvmStatic
    external fun nativeBuildHash(): String?

    @JvmStatic
    external fun nativeParse(input: ByteArray, flags: Int): ByteArray?

    @JvmStatic
    external fun nativeHighlight(lang: ByteArray, code: ByteArray): ByteArray?

    @JvmStatic
    external fun nativeMathLayout(tex: ByteArray, displayMode: Int): ByteArray?

    @JvmStatic
    external fun nativeVisibleText(input: ByteArray): ByteArray?

    @JvmStatic
    external fun nativeExcerpt(input: ByteArray, maxVisible: Int, maxRaw: Int): ByteArray?

    @JvmStatic
    external fun nativeSliceSelection(input: ByteArray, visStart: Int, visEnd: Int): ByteArray?

    @JvmStatic
    external fun nativeStreamNew(flags: Int): Long

    @JvmStatic
    external fun nativeStreamUpdate(handle: Long, input: ByteArray, isStreaming: Int): ByteArray?

    @JvmStatic
    external fun nativeStreamFree(handle: Long)
}

internal actual object ProseNativeBridge {
    actual val isAvailable: Boolean
        get() = RiffetProseJni.isLoaded

    actual fun buildHash(): String? =
        if (!isAvailable) null else RiffetProseJni.nativeBuildHash()

    actual fun parse(input: ByteArray, flags: Int): ByteArray? =
        if (!isAvailable) null else RiffetProseJni.nativeParse(input, flags)

    actual fun highlight(lang: ByteArray, code: ByteArray): ByteArray? =
        if (!isAvailable) null else RiffetProseJni.nativeHighlight(lang, code)

    actual fun mathLayout(tex: ByteArray, displayMode: Int): ByteArray? =
        if (!isAvailable) null else RiffetProseJni.nativeMathLayout(tex, displayMode)

    actual fun visibleText(input: ByteArray): ByteArray? =
        if (!isAvailable) null else RiffetProseJni.nativeVisibleText(input)

    actual fun excerpt(input: ByteArray, maxVisible: Int, maxRaw: Int): ByteArray? =
        if (!isAvailable) null else RiffetProseJni.nativeExcerpt(input, maxVisible, maxRaw)

    actual fun sliceSelection(input: ByteArray, visStart: Int, visEnd: Int): ByteArray? =
        if (!isAvailable) null else RiffetProseJni.nativeSliceSelection(input, visStart, visEnd)

    actual fun streamNew(flags: Int): Long =
        if (!isAvailable) 0L else RiffetProseJni.nativeStreamNew(flags)

    actual fun streamUpdate(handle: Long, input: ByteArray, isStreaming: Int): ByteArray? =
        if (!isAvailable) null else RiffetProseJni.nativeStreamUpdate(handle, input, isStreaming)

    actual fun streamFree(handle: Long) {
        if (isAvailable) RiffetProseJni.nativeStreamFree(handle)
    }
}
