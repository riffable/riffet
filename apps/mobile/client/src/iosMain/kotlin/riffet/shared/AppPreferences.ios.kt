package riffet.shared

import platform.Foundation.NSUserDefaults

private class IosAppPreferences : AppPreferences {
    // perf-rules: allow user theme preference and one-time legacy key migration only
    private val defaults get() = NSUserDefaults.standardUserDefaults
    /** Runtime key-value blobs (model catalogs, usage, remote choices) stay off `standardUserDefaults`
     *  so writes never invalidate every `@AppStorage` view in the app (docs/guide/ios-performance.md §2.2). */
    // perf-rules: allow fallback only when custom NSUserDefaults suite cannot be created
    private val stateStore: NSUserDefaults = NSUserDefaults(suiteName = "io.github.riffable.iphone.state") ?: NSUserDefaults.standardUserDefaults

    override fun themeMode(): ThemeMode =
        ThemeMode.entries.firstOrNull { it.name == defaults.stringForKey(THEME_KEY) } ?: ThemeMode.SYSTEM

    override fun setThemeMode(mode: ThemeMode) = defaults.setObject(mode.name, forKey = THEME_KEY)

    override fun string(key: String): String? {
        val full = PREFIX + key
        stateStore.stringForKey(full)?.let { return it }
        val legacy = defaults.stringForKey(full) ?: return null
        stateStore.setObject(legacy, forKey = full)
        defaults.removeObjectForKey(full)
        return legacy
    }

    override fun setString(key: String, value: String?) {
        val full = PREFIX + key
        if (value == null) {
            stateStore.removeObjectForKey(full)
            if (defaults.objectForKey(full) != null) defaults.removeObjectForKey(full)
        } else {
            stateStore.setObject(value, forKey = full)
        }
    }

    private companion object {
        const val THEME_KEY = "riffet.theme-mode"
        const val PREFIX = "riffet.pref."
    }
}

actual fun createAppPreferences(): AppPreferences = IosAppPreferences()
