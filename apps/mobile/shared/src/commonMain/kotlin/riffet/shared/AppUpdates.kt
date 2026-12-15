package riffet.shared

import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import riffet.contracts.FILE_BUDGET_ATTACHMENT_BYTES
import kotlin.time.Duration.Companion.days

/** A device capability, independent of any pairing or server session. */
internal expect val appUpdates: AppUpdates?

internal interface AppUpdates {
    val state: StateFlow<UpdateState>
    fun checkIfDue()
    suspend fun checkNow(): AndroidRelease?
    fun later(release: AndroidRelease)
    fun skip(release: AndroidRelease)
    fun automatic(enabled: Boolean)
    fun beta(enabled: Boolean)
    suspend fun notes(release: AndroidRelease, language: String): String
    fun download(release: AndroidRelease)
    fun cancel()
    suspend fun install(release: AndroidRelease)
}

internal data class UpdateState(
    val automatic: Boolean = true,
    val beta: Boolean = false,
    val checking: Boolean = false,
    val failed: Boolean = false,
    val checked: Boolean = false,
    val lastCheckedAt: Long? = null,
    val available: AndroidRelease? = null,
    val prompt: AndroidRelease? = null,
    val showBadge: Boolean = false,
    val history: List<AndroidRelease> = emptyList(),
    val progress: Int? = null,
    val ready: Boolean = false,
    val downloadFailed: Boolean = false,
    val installing: Boolean = false,
) {
    /** An explicit check returns its own result to the caller. Only automatic checks post a prompt. */
    fun reminders(choice: UpdateReminder?, now: Long, automaticCheck: Boolean): UpdateState {
        val current = choice?.takeIf { it.code == available?.versionCode }
        val skipped = current != null && current.laterAt == null
        val snoozed = current?.laterAt?.let { now - it in 0 until 1.days.inWholeMilliseconds } == true
        return copy(
            showBadge = available != null && !skipped,
            prompt = available?.takeIf { automaticCheck && automatic && !failed && !skipped && !snoozed },
        )
    }
}

/** A missing reminder time means the user skipped this build. Keep one decision per channel. */
@Serializable
internal data class UpdateReminder(val code: Long, val laterAt: Long? = null)

@Serializable
internal data class UpdateApk(val url: String, val size: Long, val sha256: String)

@Serializable
internal data class AndroidRelease(
    val versionName: String,
    val versionCode: Long,
    val channel: String,
    val minSdk: Int,
    val publishedAt: String,
    val apk: UpdateApk,
    val summary: Map<String, List<String>> = emptyMap(),
    val mobileNotes: Map<String, List<String>> = emptyMap(),
)

// The repository publishes X.Y.Z and X.Y.Z-beta.N. A maintenance build can have a
// higher versionCode than a newer branch already installed on this device.
private val versionPattern = Regex("""(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?""")
private val digest = Regex("[0-9a-f]{64}")
private val feedJson = Json { ignoreUnknownKeys = true }

private fun versionParts(name: String): List<Int> {
    val parts = requireNotNull(versionPattern.matchEntire(name)).groupValues
    return parts.drop(1).map { if (it.isEmpty()) Int.MAX_VALUE else it.toInt() }
}

@Serializable
internal data class AndroidFeed(val releases: List<AndroidRelease>) {
    companion object {
        fun parse(text: String): AndroidFeed {
            val feed = feedJson.decodeFromString<AndroidFeed>(text)
            // An empty, well-formed feed withdraws the last APK, including any cached offer.
            for (release in feed.releases) {
                val name = release.versionName
                versionParts(name)
                require(release.channel == if ("-beta." in name) "beta" else "stable")
                require(release.versionCode > 0 && release.minSdk > 0)
                val apk = release.apk
                require(apk.url == "https://github.com/riffable/riffet/releases/download/v$name/Riffet-$name.apk")
                require(apk.size in 1..FILE_BUDGET_ATTACHMENT_BYTES && digest.matches(apk.sha256))
            }
            return feed
        }
    }

    fun select(local: AppBuildInfo, sdk: Int, state: UpdateState): UpdateState {
        val current = versionParts(local.version)
        val history = releases.filter { state.beta || it.channel == "stable" }.sortedByDescending { it.versionCode }
        val installed = local.build.toLong()
        // Prefer the highest compatible branch. For identical versions the first build is newest.
        var best = current
        var next: AndroidRelease? = null
        for (release in history) {
            if (release.minSdk > sdk || release.versionCode <= installed) continue
            val remote = versionParts(release.versionName)
            val difference = best.indices.firstOrNull { best[it] != remote[it] }
            if (difference == null && next != null) continue
            if (difference != null && remote[difference] < best[difference]) continue
            best = remote
            next = release
        }
        return state.copy(
            history = history, available = next, checked = true,
            ready = next == state.available && state.ready,
            downloadFailed = next == state.available && state.downloadFailed,
        )
    }
}
