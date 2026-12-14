package riffet.cache

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.IO
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import riffet.contracts.AgentMember
import riffet.contracts.AppSettings
import riffet.contracts.Project
import riffet.contracts.ServerInfo
import riffet.contracts.Session
import riffet.contracts.RiffetJson
import riffet.ui.state.traced
import riffet.ui.timeline.platformNowMillis
import kotlin.coroutines.CoroutineContext

/** The project and session lists as last fetched, so a cold start can draw the sidebar at once. */
@Serializable
data class CachedList(
    val projects: List<Project>,
    val sessions: List<Session>,
    val settings: AppSettings? = null,
    val savedAt: Long,
    /** Null from a server without team members, or a copy saved before they existed. */
    val teamMembers: List<AgentMember>? = null,
    /** Entry server id (`server-links-v1`); null from older copies or peer caches. */
    val serverId: String? = null,
    /** Entry server's known linked servers (`server-links-v1`); null from older copies or peer caches. */
    val servers: List<ServerInfo>? = null,
)

/**
 * The device copy of one server's lists. Conversations have their own ([TimelineCache]); this is only
 * what the sidebar needs before the first read answers. Disposable like them: anything that does not
 * decode reads as nothing.
 */
class ListCache(
    private val files: LocalFiles,
    private val serverUrl: String,
    private val io: CoroutineContext = Dispatchers.IO,
    private val now: () -> Long = ::platformNowMillis,
    private val previousWrites: Job? = null,
) {
    private val path = "servers/${safeName(serverUrl.trimEnd('/').lowercase())}/list.json"
    private val mutex = Mutex()

    /** A separate device copy for one linked peer reached through this entry server. */
    fun forPeer(peerId: String): ListCache = forPeer(peerId, null)

    // A retiring instance first waits for its own predecessor, including a previous store.
    internal fun forPeer(peerId: String, retiring: Job?): ListCache =
        ListCache(files, "${serverUrl.trimEnd('/')}#peer:$peerId", io, now, retiring ?: previousWrites)

    // Only the startup owner can prime or discard before handoff. After publication
    // all accesses are serialised by the existing lock. Never await inside it.
    private var primed: Deferred<Result<CachedList?>>? = null

    /** Called before handing this instance to a store. Only its first read may take the result. */
    fun prime(scope: CoroutineScope) {
        check(primed == null)
        primed = scope.async(io) {
            try {
                Result.success(readList())
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                Result.failure(failure)
            }
        }
    }

    /** Drop an instance that won't be installed. */
    fun discardPrime() {
        primed?.cancel()
        primed = null
    }

    suspend fun loadList(): CachedList? {
        val read = mutex.withLock { primed.also { primed = null } } ?: return readList()
        return try {
            read.await().getOrElse { readList() }
        } finally {
            read.cancel()
        }
    }

    private suspend fun readList(): CachedList? = locked {
        traced("riffet.list.read") { files.read(path) }?.let { text ->
            traced("riffet.list.decode") { runCatching { RiffetJson.instance.decodeFromString<CachedList>(text) }.getOrNull() }
        }
    }

    suspend fun saveList(
        projects: List<Project>,
        sessions: List<Session>,
        settings: AppSettings?,
        teamMembers: List<AgentMember>? = null,
        serverId: String? = null,
        servers: List<ServerInfo>? = null,
    ) = locked {
        discardPrime()
        files.write(path, RiffetJson.instance.encodeToString(CachedList(projects, sessions, settings, now(), teamMembers, serverId, servers)))
    }

    suspend fun clear() = retire(forget = true)

    /** Drain a blocking save already inside this instance's lock, even when keeping its copy. */
    internal suspend fun retire(forget: Boolean) = locked<Unit> {
        discardPrime()
        if (forget) files.delete(path)
    }

    private suspend fun <T> locked(block: () -> T): T {
        previousWrites?.join()
        return withContext(io) { mutex.withLock { block() } }
    }
}

/** A readable, filesystem-safe name that still cannot collide: the sanitised text plus a hash. */
internal fun safeName(value: String): String {
    val readable = value.map { if (it.isLetterOrDigit() && it.code < 128) it else '_' }.joinToString("").take(48)
    var hash = 0xcbf29ce484222325uL
    for (byte in value.encodeToByteArray()) {
        hash = (hash xor byte.toUByte().toULong()) * 0x100000001b3uL
    }
    return "$readable-${hash.toString(16)}"
}
