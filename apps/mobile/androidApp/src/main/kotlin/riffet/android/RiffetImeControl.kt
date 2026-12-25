package riffet.android

import android.content.ComponentName
import android.content.ContentResolver
import android.content.Context
import android.content.pm.PackageManager
import android.provider.Settings
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import riffet.shared.AppLog

/**
 * Coordinates temporary access to [RiffetImeService] when `ACTION_SET_TEXT` or `ACTION_IME_ENTER`
 * is rejected by a widget. Mirrors [AccessibilityControl]: never touches system settings unless
 * `WRITE_SECURE_SETTINGS` was granted and Riffet IME is already enabled, and always restores the
 * owner's previous `DEFAULT_INPUT_METHOD` in `finally`.
 */
internal object RiffetImeControl {
    private const val TAG = "ime"
    private const val SWITCH_WAIT_MILLIS = 800L

    private val lock = Mutex()

    fun componentName(context: Context): String =
        ComponentName(context, RiffetImeService::class.java).flattenToShortString()

    fun canWriteSecure(context: Context): Boolean =
        context.checkSelfPermission(android.Manifest.permission.WRITE_SECURE_SETTINGS) == PackageManager.PERMISSION_GRANTED

    fun isEnabled(context: Context): Boolean {
        val setting = runCatching {
            Settings.Secure.getString(context.contentResolver, Settings.Secure.ENABLED_INPUT_METHODS)
        }.getOrNull()
        return isImeEnabledInSetting(setting, componentName(context))
    }

    fun isDefault(context: Context): Boolean {
        val setting = runCatching {
            Settings.Secure.getString(context.contentResolver, Settings.Secure.DEFAULT_INPUT_METHOD)
        }.getOrNull()
        return isImeDefaultInSetting(setting, componentName(context))
    }

    /**
     * Runs [block] against an active [RiffetImeService]:
     * - If already bound and active, invokes [block] directly without modifying settings.
     * - Otherwise, if `WRITE_SECURE_SETTINGS` is granted and Riffet IME is enabled, saves the
     *   previous `DEFAULT_INPUT_METHOD`, switches temporarily, awaits binding (up to 800 ms),
     *   runs [block], and always restores the previous IME in `finally`.
     * - Otherwise returns `false` without touching settings or hijacking user typing.
     */
    suspend fun withAuthorizedIme(
        context: Context,
        block: suspend (RiffetImeService) -> Boolean,
    ): Boolean = lock.withLock {
        if (RiffetImeService.isBoundAndActive()) {
            val active = RiffetImeService.instance.value
            if (active != null) return@withLock block(active)
        }
        if (!canWriteSecure(context) || !isEnabled(context)) return@withLock false

        val resolver = context.contentResolver
        val self = componentName(context)
        val previous = runCatching {
            Settings.Secure.getString(resolver, Settings.Secure.DEFAULT_INPUT_METHOD)
        }.getOrNull()

        val switched = if (isImeDefaultInSetting(previous, self)) {
            false
        } else {
            // Never switch away from an unreadable/blank default IME, or we could not restore it.
            if (previous.isNullOrBlank()) return@withLock false
            if (!putDefaultIme(resolver, self)) return@withLock false
            true
        }

        try {
            val service = withTimeoutOrNull(SWITCH_WAIT_MILLIS) {
                val bound = RiffetImeService.instance.first { it != null }!!
                bound.awaitInputActive()
                bound
            } ?: return@withLock false
            block(service)
        } finally {
            if (switched && !previous.isNullOrBlank()) {
                putDefaultIme(resolver, previous)
            }
        }
    }

    private fun putDefaultIme(resolver: ContentResolver, value: String): Boolean =
        runCatching {
            Settings.Secure.putString(resolver, Settings.Secure.DEFAULT_INPUT_METHOD, value)
        }.onFailure {
            AppLog.log(TAG, "default ime write refused: ${it::class.simpleName}")
        }.getOrDefault(false)
}

/**
 * Normalizes an Android IME component string (dropping optional `;subtype` suffixes and expanding
 * leading-dot short class names like `pkg/.Cls` to `pkg/pkg.Cls`). Returns null for malformed input.
 */
internal fun canonicalComponentName(raw: String?): String? {
    val entry = raw?.substringBefore(';')?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    val slash = entry.indexOf('/')
    if (slash <= 0 || slash == entry.lastIndex) return null
    val pkg = entry.substring(0, slash)
    val cls = entry.substring(slash + 1)
    if (pkg.isBlank() || cls.isBlank()) return null
    val fullCls = if (cls.startsWith('.')) "$pkg$cls" else cls
    return "$pkg/$fullCls"
}

/** Pure helper checking whether [targetComponent] is listed in `ENABLED_INPUT_METHODS`. */
internal fun isImeEnabledInSetting(enabledSetting: String?, targetComponent: String): Boolean {
    val target = canonicalComponentName(targetComponent) ?: return false
    if (enabledSetting.isNullOrBlank()) return false
    return enabledSetting.split(':').any { canonicalComponentName(it) == target }
}

/** Pure helper checking whether [targetComponent] matches `DEFAULT_INPUT_METHOD`. */
internal fun isImeDefaultInSetting(defaultSetting: String?, targetComponent: String): Boolean {
    val target = canonicalComponentName(targetComponent) ?: return false
    return canonicalComponentName(defaultSetting) == target
}
