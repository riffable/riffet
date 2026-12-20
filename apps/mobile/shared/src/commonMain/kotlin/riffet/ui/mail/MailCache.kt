package riffet.ui.mail

import kotlinx.serialization.Serializable
import riffet.contracts.MailAccount
import riffet.contracts.MailDraft
import riffet.contracts.MailFolder
import riffet.contracts.MailLabel
import riffet.contracts.MailMessage
import riffet.contracts.MailMessageSummary
import riffet.contracts.MailProviderInfo
import riffet.contracts.MailThread
import riffet.contracts.RiffetJson
import riffet.shared.AppPreferences
import riffet.ui.platform.CacheRegistry
import riffet.ui.platform.RegisteredCache
import riffet.ui.timeline.platformNowMillis

private const val PREF_PREFIX = "mail-cache.v1."
private const val MAX_BUCKETS = 6
private const val MAX_ITEMS_PER_BUCKET = 30
private const val MAX_DETAIL_ENTRIES = 24
private const val MAX_SNIPPET_CHARS = 180
private const val DETAIL_CACHE_LIMIT_BYTES = 4L * 1024L * 1024L

@Serializable
internal data class MailCachedList(
    val messages: List<MailMessageSummary> = emptyList(),
    val drafts: List<MailDraft> = emptyList(),
    val nextPageToken: String? = null,
    val hasMore: Boolean = false,
    val updatedAt: Long = 0L,
)

@Serializable
internal data class MailCachedSnapshot(
    val version: Int = 1,
    val providers: List<MailProviderInfo> = emptyList(),
    val accounts: List<MailAccount> = emptyList(),
    val activeAccountId: String? = null,
    val foldersByAccount: Map<String, List<MailFolder>> = emptyMap(),
    val labelsByAccount: Map<String, List<MailLabel>> = emptyMap(),
    val lists: Map<String, MailCachedList> = emptyMap(),
)

internal data class MailCachedDetail(
    val thread: MailThread? = null,
    val message: MailMessage,
    val updatedAt: Long = 0L,
)

/**
 * Bounded mail cache for mobile:
 * - Persists account/folder/label metadata and first-page summaries in [AppPreferences]
 *   (no HTML bodies persisted) so reopening Mail renders immediately.
 * - Keeps opened message/thread details in an in-memory LRU registered with [CacheRegistry]
 *   so system memory-pressure callbacks can drop them together.
 */
internal object MailCache {
    private val detailEntries = LinkedHashMap<String, MailCachedDetail>()
    private var registered = false

    private fun ensureRegistered() {
        if (registered) return
        registered = true
        CacheRegistry.register(
            RegisteredCache(
                name = "mail-detail-cache",
                limitBytes = DETAIL_CACHE_LIMIT_BYTES,
                sizeBytes = {
                    detailEntries.values.sumOf { detail ->
                        val bodyLen = detail.thread?.messages?.sumOf { (it.bodyHtml?.length ?: 0) + (it.bodyText?.length ?: 0) }
                            ?: ((detail.message.bodyHtml?.length ?: 0) + (detail.message.bodyText?.length ?: 0))
                        bodyLen.toLong() * 2L
                    }
                },
                clear = { detailEntries.clear() },
            ),
        )
    }

    fun scopeKey(baseUrl: String, targetServerId: String?, pluginId: String?): String {
        val raw = "${baseUrl.trimEnd('/')}|${targetServerId.orEmpty()}|${pluginId.orEmpty()}"
        // Stable compact key safe for SharedPreferences / NSUserDefaults key names.
        val hash = raw.fold(1125899906842597L) { acc, ch -> acc * 31L + ch.code.toLong() }
            .toULong()
            .toString(16)
        return "$PREF_PREFIX$hash"
    }

    fun listKey(
        accountId: String,
        bucket: MailBucket,
        folderId: String?,
        labelId: String?,
        unreadOnly: Boolean,
        query: String,
    ): String {
        val scope = when (bucket) {
            MailBucket.FOLDER -> "folder:${folderId.orEmpty()}"
            MailBucket.LABEL -> "label:${labelId.orEmpty()}"
            MailBucket.FLAGGED -> "flagged"
            MailBucket.DRAFTS -> "drafts"
        }
        return "$accountId|$scope|${if (unreadOnly) "1" else "0"}|${query.trim()}"
    }

    fun detailKey(scopeKey: String, accountId: String, threadId: String?, messageId: String): String =
        "$scopeKey|$accountId|${if (!threadId.isNullOrBlank()) "t:$threadId" else "m:$messageId"}"

    fun loadSnapshot(preferences: AppPreferences, scopeKey: String): MailCachedSnapshot? {
        val raw = runCatching { preferences.string(scopeKey) }.getOrNull() ?: return null
        return runCatching {
            val parsed = RiffetJson.instance.decodeFromString(MailCachedSnapshot.serializer(), raw)
            if (parsed.version == 1) parsed else null
        }.getOrNull()
    }

    fun saveSnapshot(
        preferences: AppPreferences,
        scopeKey: String,
        updater: (MailCachedSnapshot) -> MailCachedSnapshot,
    ) {
        runCatching {
            val prev = loadSnapshot(preferences, scopeKey) ?: MailCachedSnapshot()
            val next = updater(prev)
            val pruned = next.copy(
                version = 1,
                lists = pruneLists(next.lists),
            )
            preferences.setString(scopeKey, RiffetJson.instance.encodeToString(MailCachedSnapshot.serializer(), pruned))
        }
    }

    fun clearScope(preferences: AppPreferences, scopeKey: String) {
        runCatching { preferences.setString(scopeKey, null) }
        val prefix = "$scopeKey|"
        detailEntries.keys.filter { it.startsWith(prefix) }.forEach { detailEntries.remove(it) }
    }

    private fun compactSummary(item: MailMessageSummary): MailMessageSummary =
        if (item.snippet.length <= MAX_SNIPPET_CHARS) item
        else item.copy(snippet = item.snippet.take(MAX_SNIPPET_CHARS - 1) + "…")

    private fun pruneLists(lists: Map<String, MailCachedList>): Map<String, MailCachedList> =
        lists.entries
            .sortedByDescending { it.value.updatedAt }
            .take(MAX_BUCKETS)
            .associate { (key, value) ->
                key to value.copy(
                    messages = value.messages.take(MAX_ITEMS_PER_BUCKET).map(::compactSummary),
                    drafts = value.drafts.take(MAX_ITEMS_PER_BUCKET).map { it.copy(bodyHtml = null) },
                )
            }

    /**
     * Merges a freshly fetched first page into existing rows without dropping already-loaded
     * older pages when [incomingHasMore] is true.
     */
    fun mergeIncrementalMessages(
        existing: List<MailMessageSummary>,
        incoming: List<MailMessageSummary>,
        incomingHasMore: Boolean,
    ): List<MailMessageSummary> {
        if (existing.isEmpty() || incoming.isEmpty()) return incoming
        if (!incomingHasMore) return incoming
        val incomingIds = incoming.mapTo(HashSet(incoming.size * 2)) { it.id }
        val merged = ArrayList<MailMessageSummary>(incoming.size + existing.size)
        merged.addAll(incoming)
        for (item in existing) {
            if (item.id !in incomingIds) merged.add(item)
        }
        return merged
    }

    fun getDetail(key: String): MailCachedDetail? {
        ensureRegistered()
        val entry = detailEntries.remove(key) ?: return null
        detailEntries[key] = entry
        return entry
    }

    fun putDetail(key: String, thread: MailThread?, message: MailMessage) {
        ensureRegistered()
        detailEntries.remove(key)
        detailEntries[key] = MailCachedDetail(thread = thread, message = message, updatedAt = platformNowMillis())
        while (detailEntries.size > MAX_DETAIL_ENTRIES) {
            val oldest = detailEntries.keys.firstOrNull() ?: break
            detailEntries.remove(oldest)
        }
    }

    fun updateDetailMessage(messageId: String, updater: (MailMessage) -> MailMessage) {
        for (key in detailEntries.keys.toList()) {
            val entry = detailEntries[key] ?: continue
            var changed = false
            val nextMessage = if (entry.message.id == messageId) {
                changed = true
                updater(entry.message)
            } else entry.message
            val nextThread = entry.thread?.let { thread ->
                if (thread.messages.any { it.id == messageId }) {
                    changed = true
                    thread.copy(messages = thread.messages.map { if (it.id == messageId) updater(it) else it })
                } else thread
            }
            if (changed) {
                detailEntries[key] = entry.copy(thread = nextThread, message = nextMessage)
            }
        }
    }
}
