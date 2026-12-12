package riffet.android

import android.app.Application
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.res.Configuration
import android.os.Build
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import riffet.cache.createLogFiles
import riffet.shared.AppLog
import riffet.shared.AppLanguages
import riffet.shared.RiffetAndroid
import riffet.shared.preloadAppPreferences
import riffet.ui.state.traced
import riffet.ui.platform.CacheRegistry
import java.text.SimpleDateFormat
import java.util.Date
import java.util.concurrent.ForkJoinPool
import java.util.Locale

/**
 * Captures the application context the platform seams need. This is the only place that hands
 * `shared` a `Context`, and it is the application context so it cannot outlive the process or leak
 * an Activity.
 */
class RiffetApplication : Application() {
    override fun attachBaseContext(base: Context) {
        super.attachBaseContext(base)
        // Initialise the process scope alongside the provider pass. The scope has no
        // Android owner until onCreate. Dispatch directly to IO, without waiting for Main.
        ForkJoinPool.commonPool().execute {
            traced("riffet.start.runtime") {
                RiffetHost.connectionScope.launch(Dispatchers.IO) {
                    traced("riffet.start.preferences") { preloadAppPreferences(base) }
                }
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        traced("riffet.start.platform") { RiffetAndroid.initialize(this, AppLanguages::localize) }
        traced("riffet.start.language") { AppLanguages.initialize(this) }
        CrashLog.install()
        traced("riffet.start.host") { RiffetHost.initialize(this) }
        // A channel needed earlier is created by its notifier. The normal process
        // refresh can yield to the initial window traversal.
        android.os.Handler(mainLooper).post { observeLanguage() }
    }

    private fun observeLanguage() {
        // Channel registration and language refresh call the notification service.
        // Both notification owners serialize refresh with posting and dismissal.
        MainScope().launch(Dispatchers.IO) {
            AppLanguages.changes.collectLatest {
                RiffetHost.notifier.refreshLanguage()
                DeviceNotices.refreshLanguage(this@RiffetApplication)
                // notify() is asynchronous. Catch recent posts after they become visible, while
                // still respecting notifications dismissed before this second pass.
                delay(1_000L)
                RiffetHost.notifier.refreshLanguage()
                DeviceNotices.refreshLanguage(this@RiffetApplication)
            }
        }
    }

    /** Caches are rebuilt on demand; empty them once the UI is hidden or the system runs low (performance.md §3.1). */
    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (level >= ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN || level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW || level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL) CacheRegistry.clear()
    }

    override fun onLowMemory() {
        super.onLowMemory()
        CacheRegistry.clear()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        AppLanguages.refresh(this)
    }
}

/**
 * Writes an uncaught exception into [AppLog] before the process dies, so 导出日志 / 上传日志 carry
 * it with what led up to it (export redacts credentials). The system's handler still runs after it
 * and shows the usual crash dialog.
 */
private object CrashLog {
    fun install() {
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            try {
                record(thread, error, BuildConfig.VERSION_NAME)
            } catch (_: Throwable) {
                // The crash itself is what matters; a log that cannot be written must not hide it.
            }
            previous?.uncaughtException(thread, error)
        }
    }

    /**
     * Synchronous: the process is about to go. Lines still queued are written out first (the
     * export flushes [AppLog]'s queue under its lock), then the trace is appended straight to the
     * file [AppLog] writes, so it lands even if its writer is the thread that died.
     */
    private fun record(thread: Thread, error: Throwable, version: String?) {
        runCatching { runBlocking { withTimeoutOrNull(FLUSH_MILLIS) { AppLog.export() } } }
        val time = SimpleDateFormat("HH:mm:ss.SSS", Locale.ROOT).format(Date())
        val text = "$time [crash] uncaught on ${thread.name} version=$version android=${Build.VERSION.SDK_INT}\n" +
            error.stackTraceToString().trimEnd() + "\n"
        createLogFiles().append(CURRENT_LOG, text)
    }

    /** `AppLog`'s current file; the two must agree. */
    private const val CURRENT_LOG = "logs/current.log"
    private const val FLUSH_MILLIS = 1_500L
}
