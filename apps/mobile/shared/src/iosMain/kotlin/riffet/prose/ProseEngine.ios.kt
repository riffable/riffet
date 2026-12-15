package riffet.prose

/**
 * iOS target stub until the `riffet-prose` XCFramework cinterop is wired into `shared`.
 * Reports [isAvailable] = false so Compose falls back to the pure-Kotlin renderer cleanly.
 */
internal actual object ProseNativeBridge {
    actual val isAvailable: Boolean = false
    actual fun buildHash(): String? = null
    actual fun parse(input: ByteArray, flags: Int): ByteArray? = null
    actual fun highlight(lang: ByteArray, code: ByteArray): ByteArray? = null
    actual fun mathLayout(tex: ByteArray, displayMode: Int): ByteArray? = null
    actual fun visibleText(input: ByteArray): ByteArray? = null
    actual fun excerpt(input: ByteArray, maxVisible: Int, maxRaw: Int): ByteArray? = null
    actual fun sliceSelection(input: ByteArray, visStart: Int, visEnd: Int): ByteArray? = null
    actual fun streamNew(flags: Int): Long = 0L
    actual fun streamUpdate(handle: Long, input: ByteArray, isStreaming: Int): ByteArray? = null
    actual fun streamFree(handle: Long) = Unit
}
