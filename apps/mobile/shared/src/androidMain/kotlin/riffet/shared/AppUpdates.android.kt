package riffet.shared

import android.content.pm.ApplicationInfo
import android.os.Build
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import riffet.contracts.UPDATE_CHECK_BUDGET_CACHE_HOURS
import riffet.contracts.UPDATE_CHECK_BUDGET_RETRY_MINUTES
import java.io.File
import kotlin.time.Duration.Companion.hours
import kotlin.time.Duration.Companion.minutes

private const val AUTO = "updates.automatic"
private const val BETA = "updates.beta"
private const val LAST_CHECK = "updates.checked"
private const val LAST_FAILURE = "updates.failed"
private const val FEED = "updates.feed"
private const val REMINDER = "updates.reminder."

internal actual val appUpdates: AppUpdates? by lazy {
    val app = RiffetAndroid.requireContext().applicationContext
    if (app.packageName == "io.github.riffable.android" && app.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE == 0)
        AndroidUpdates() else null
}

/** One process-wide owner. A server switch or Activity recreation must not start a second transfer. */
private class AndroidUpdates : AppUpdates {
    private val scope = MainScope()
    private val prefs by lazy { createAppPreferences() }
    private val context get() = RiffetAndroid.requireContext().applicationContext
    private lateinit var local: AppBuildInfo
    private var feed: AndroidFeed? = null
    private var download: Job? = null
    private var pending: Pair<AndroidRelease, File>? = null
    private var checking: Deferred<AndroidRelease?>? = null
    private var manualRequested = false
    private val choices = mutableMapOf<String, UpdateReminder>()
    override val state = MutableStateFlow(UpdateState())

    override fun checkIfDue() { startCheck(manual = false) }

    override suspend fun checkNow(): AndroidRelease? = startCheck(manual = true)?.await()

    /** Main-thread commands. The first manual caller can take over a running automatic check.
     * Cancelling the page stops its await, while the shared result still reaches the device cache. */
    private fun startCheck(manual: Boolean): Deferred<AndroidRelease?>? {
        val before = state.value
        if (before.progress != null || before.installing) return null
        checking?.let { active ->
            if (!manual || manualRequested) return null
            manualRequested = true
            return active
        }
        if (!manual && ::local.isInitialized && (!before.automatic || !due())) {
            state.value = before.withReminders(automaticCheck = true)
            return null
        }
        manualRequested = manual
        val task = scope.async(start = CoroutineStart.LAZY) {
            try {
                if (!::local.isInitialized) restore()
                if (manualRequested || (state.value.automatic && due())) {
                    val (text, next) = withContext(Dispatchers.IO) {
                        val text = AndroidUpdateSource.manifest()
                        text to AndroidFeed.parse(text)
                    }
                    val now = System.currentTimeMillis()
                    val selected = select(next, state.value.copy(failed = false, lastCheckedAt = now))
                    feed = next
                    state.value = selected
                    prefs.setString(FEED, text)
                    prefs.setString(LAST_CHECK, now.toString())
                    prefs.setString(LAST_FAILURE, null)
                }
                state.value.available
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                prefs.setString(LAST_FAILURE, System.currentTimeMillis().toString())
                state.update { it.copy(failed = true) }
                null
            } finally {
                checking = null
                state.value = state.value.copy(checking = false).withReminders(automaticCheck = !manualRequested)
            }
        }
        checking = task
        state.value = before.copy(checking = true, prompt = null)
        task.start()
        return task
    }

    private suspend fun restore() {
        val installed = withContext(Dispatchers.IO) {
            appBuildInfo().also { clearInstalledUpdates(context, it.build.toLong()) }
        }
        val (saved, verified) = withContext(Dispatchers.IO) {
            val cached = prefs.string(FEED)?.let { runCatching { AndroidFeed.parse(it) }.getOrNull() }
            cached to cached?.let { restoreUpdate(context, it) }
        }
        for (channel in listOf("stable", "beta")) {
            val text = prefs.string(REMINDER + channel) ?: continue
            val choice = runCatching { Json.decodeFromString<UpdateReminder>(text) }.getOrNull()
            if (choice != null && choice.code > installed.build.toLong()) choices[channel] = choice
            else prefs.setString(REMINDER + channel, null)
        }
        val options = state.value.copy(
            automatic = prefs.string(AUTO) != "false",
            beta = prefs.string(BETA)?.toBoolean() ?: ("-beta." in installed.version),
            failed = prefs.string(LAST_FAILURE) != null,
            lastCheckedAt = prefs.string(LAST_CHECK)?.toLongOrNull(),
        )
        local = installed
        feed = saved
        pending = verified
        state.value = saved?.let { select(it, options) } ?: options
    }

    private fun select(feed: AndroidFeed, options: UpdateState): UpdateState {
        val selected = feed.select(local, Build.VERSION.SDK_INT, options)
        val cached = pending?.first
        val next = selected.available
        val ready = cached != null && next != null && cached.versionCode == next.versionCode && cached.apk == next.apk
        return selected.copy(ready = ready).withReminders(automaticCheck = false)
    }

    private fun UpdateState.withReminders(automaticCheck: Boolean) =
        reminders(available?.let { choices[it.channel] }, System.currentTimeMillis(), automaticCheck)

    override fun later(release: AndroidRelease) {
        if (state.value.showBadge) remember(UpdateReminder(release.versionCode, System.currentTimeMillis()))
    }

    override fun skip(release: AndroidRelease) = remember(UpdateReminder(release.versionCode))

    private fun remember(choice: UpdateReminder) {
        val release = state.value.available?.takeIf { it.versionCode == choice.code } ?: return
        choices[release.channel] = choice
        prefs.setString(REMINDER + release.channel, Json.encodeToString(UpdateReminder.serializer(), choice))
        state.update { it.withReminders(automaticCheck = false) }
    }

    private fun due(): Boolean {
        val now = System.currentTimeMillis()
        val failed = prefs.string(LAST_FAILURE)?.toLongOrNull()
        val last = failed ?: prefs.string(LAST_CHECK)?.toLongOrNull() ?: return true
        val interval = if (failed != null) UPDATE_CHECK_BUDGET_RETRY_MINUTES.minutes else {
            if (feed == null) return true
            UPDATE_CHECK_BUDGET_CACHE_HOURS.hours
        }
        return now - last !in 0 until interval.inWholeMilliseconds
    }

    override fun automatic(enabled: Boolean) {
        prefs.setString(AUTO, enabled.toString())
        state.update { it.copy(automatic = enabled, prompt = null) }
        if (enabled) checkIfDue()
    }

    override fun beta(enabled: Boolean) {
        if (state.value.let { it.checking || it.progress != null || it.installing }) return
        prefs.setString(BETA, enabled.toString())
        val options = state.value.copy(beta = enabled, prompt = null)
        state.value = feed?.let { select(it, options) } ?: options
    }

    override suspend fun notes(release: AndroidRelease, language: String) = withContext(Dispatchers.IO) {
        AndroidUpdateSource.notes(release.versionName, language)
    }

    override fun download(release: AndroidRelease) {
        val current = state.value
        if (current.available != release || current.ready || current.progress != null || current.installing || current.checking) return
        remember(UpdateReminder(release.versionCode, System.currentTimeMillis()))
        pending = null
        state.update { it.copy(progress = 0, downloadFailed = false) }
        download = scope.launch(start = CoroutineStart.UNDISPATCHED) {
            try {
                pending = release to downloadUpdate(context, release) { percent -> state.update { it.copy(progress = percent) } }
                state.update { it.copy(ready = true) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                state.update { it.copy(downloadFailed = true) }
            } finally {
                state.update { it.copy(progress = null) }
            }
        }
    }

    override fun cancel() { download?.cancel() }

    override suspend fun install(release: AndroidRelease) {
        val current = state.value
        if (current.available != release || !current.ready || current.progress != null || current.installing || current.checking) return
        later(release)
        state.update { it.copy(installing = true) }
        try {
            installUpdate(context, release, checkNotNull(pending).second)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            pending = null
            state.update { it.copy(ready = false, downloadFailed = true) }
        } finally {
            state.update { it.copy(installing = false) }
        }
    }
}
