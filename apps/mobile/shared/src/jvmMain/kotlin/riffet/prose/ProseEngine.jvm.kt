package riffet.prose

import java.io.File

/**
 * JVM JNI bridge matching `crates/riffet-prose/src/jni.rs` (`Java_riffet_prose_RiffetProseJni_native*`).
 *
 * Probes, in order:
 * 1. `-Driffet.prose.lib=<abs-path>` system property
 * 2. `RIFFET_PROSE_LIB` environment variable
 * 3. `<repoRoot>/bin/prose/libriffet_prose.(so|dylib)` (or `riffet_prose.dll` on Windows)
 * 4. `System.loadLibrary("riffet_prose")`
 */
object RiffetProseJni {
    internal val loadedLibraryPath: String?
    val isLoaded: Boolean

    init {
        val path = resolveLibraryPath()
        var ok = false
        var resolved: String? = null
        if (path != null) {
            try {
                System.load(path)
                ok = true
                resolved = path
            } catch (_: UnsatisfiedLinkError) {
                ok = false
            } catch (_: SecurityException) {
                ok = false
            }
        }
        if (!ok) {
            try {
                System.loadLibrary("riffet_prose")
                ok = true
                resolved = "java.library.path:riffet_prose"
            } catch (_: UnsatisfiedLinkError) {
                ok = false
            } catch (_: SecurityException) {
                ok = false
            }
        }
        isLoaded = ok
        loadedLibraryPath = resolved
    }

    private fun resolveLibraryPath(): String? {
        System.getProperty("riffet.prose.lib")?.trim()?.takeIf { it.isNotEmpty() }?.let { prop ->
            val f = File(prop)
            if (f.isFile) return f.absolutePath
        }
        System.getenv("RIFFET_PROSE_LIB")?.trim()?.takeIf { it.isNotEmpty() }?.let { env ->
            val f = File(env)
            if (f.isFile) return f.absolutePath
        }
        val os = (System.getProperty("os.name") ?: "").lowercase()
        val libFileName = when {
            os.contains("mac") || os.contains("darwin") -> "libriffet_prose.dylib"
            os.contains("win") -> "riffet_prose.dll"
            else -> "libriffet_prose.so"
        }
        var dir: File? = File(System.getProperty("user.dir") ?: ".").absoluteFile
        repeat(8) {
            val current = dir ?: return@repeat
            val candidate = File(current, "bin/prose/$libFileName")
            if (candidate.isFile) return candidate.absolutePath
            dir = current.parentFile
        }
        return null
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
