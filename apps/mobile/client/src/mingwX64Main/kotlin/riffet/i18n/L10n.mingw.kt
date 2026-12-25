package riffet.i18n

import kotlinx.cinterop.ExperimentalForeignApi
import kotlinx.cinterop.allocArray
import kotlinx.cinterop.memScoped
import kotlinx.cinterop.toKStringFromUtf16
import platform.windows.GetUserDefaultLocaleName
import platform.windows.LOCALE_NAME_MAX_LENGTH
import platform.windows.WCHARVar

/** System locale tag on Windows (e.g. `zh-CN`, `en-US`). */
@OptIn(ExperimentalForeignApi::class)
internal actual fun platformLocale(): String = memScoped {
    val buf = allocArray<WCHARVar>(LOCALE_NAME_MAX_LENGTH)
    val len = GetUserDefaultLocaleName(buf, LOCALE_NAME_MAX_LENGTH)
    if (len > 0) buf.toKStringFromUtf16() else "en-US"
}
