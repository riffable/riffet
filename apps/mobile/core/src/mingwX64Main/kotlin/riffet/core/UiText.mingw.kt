package riffet.core

import kotlinx.cinterop.ExperimentalForeignApi
import kotlinx.cinterop.allocArray
import kotlinx.cinterop.memScoped
import kotlinx.cinterop.toKStringFromUtf16
import platform.windows.GetUserDefaultLocaleName
import platform.windows.LOCALE_NAME_MAX_LENGTH
import platform.windows.WCHARVar

/** System UI locale on Windows (`en`/`en-*` -> `en`, otherwise `zh-Hans`). */
@OptIn(ExperimentalForeignApi::class)
internal actual fun platformUiLocale(): String {
    val tag = memScoped {
        val buf = allocArray<WCHARVar>(LOCALE_NAME_MAX_LENGTH)
        val written = GetUserDefaultLocaleName(buf, LOCALE_NAME_MAX_LENGTH)
        if (written > 0) buf.toKStringFromUtf16() else ""
    }
    return if (tag.equals("en", ignoreCase = true) || tag.startsWith("en-", ignoreCase = true)) "en" else "zh-Hans"
}
