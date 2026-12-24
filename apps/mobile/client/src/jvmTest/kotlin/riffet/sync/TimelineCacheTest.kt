package riffet.sync

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.yield
import kotlinx.coroutines.runBlocking
import kotlin.coroutines.EmptyCoroutineContext
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import riffet.cache.FileTranscriptIndex
import riffet.cache.InMemoryLocalFiles
import riffet.cache.ListCache
import riffet.cache.LocalFiles
import riffet.cache.SyncWindow
import riffet.cache.TimelineCache
import riffet.cache.TimelineMeta
import riffet.cache.TimelineSnapshot
import riffet.cache.safeName
import riffet.contracts.TimelineRow
import riffet.contracts.RiffetJson
import riffet.core.TimelineItem
import riffet.core.timelineItem

/** The v3 device copy (docs/SYNC-V3.md, 预算): replay log round-trip, torn writes, window caps and LRU. */
class TimelineCacheTest {
    private val url = "http://mac:4317"
    private val files = InMemoryLocalFiles()
    private var clock = 0L

    private fun cache(window: SyncWindow = SyncWindow.MAC, budget: Long = 64L * 1024 * 1024) =
        TimelineCache(files, url, io = EmptyCoroutineContext, now = { ++clock }, window = window, budgetBytes = budget)

    private fun decoded(json: String): TimelineRow = RiffetJson.instance.decodeFromString(TimelineRow.serializer(), json)

    private fun log(sessionId: String) = "servers/${safeName(url)}/v3/${safeName(sessionId)}.log"
    private fun meta(sessionId: String) = "servers/${safeName(url)}/v3/${safeName(sessionId)}.meta"

    @Test
    fun openingOneLaneReadsOnlyItsPairAndPreservesMixedRows(): Unit = runBlocking {
        val messages = listOf(
            decoded(row("q", 1, 1, "提问", kind = "user", runId = "r1",
                extra = ""","attachments":[],"pending":"queued","senderName":"李明"""")),
            decoded(row("a", 2, 2, "答复", extra = ""","phase":"final_answer"""", runId = "r1")),
            decoded(row("new", 3, 3, kind = "future")),
            decoded(row("bad", 4, 4, kind = "user")),
        )
        val writer = cache()
        for (id in listOf("target", "other")) {
            writer.save(TimelineSnapshot(id, generation = "g", lastSeq = 4, hasBefore = false, rows = messages))
        }
        val reads = mutableListOf<String>()
        val isolated = object : LocalFiles by files {
            override fun list(dir: String): List<String> = error("A point read must not scan the directory")
            override fun read(path: String): String? {
                reads += path
                return files.read(path)
            }
        }
        val stored = assertNotNull(TimelineCache(isolated, url, io = EmptyCoroutineContext).load("target"))
        assertEquals(listOf(meta("target"), log("target")), reads)
        assertEquals(messages, stored.rows)
        assertEquals("李明", assertIs<TimelineItem.User>(timelineItem(stored.rows.first(), "target")).senderName)
        assertEquals(4L, stored.meta.lastSeq)
        assertEquals(messages.map { RiffetJson.instance.encodeToString(TimelineRow.serializer(), it).encodeToByteArray().size }, stored.sizes)
    }

    @Test
    fun aFullWindowKeepsMixedToolsAndStopsAtDamageEvenInsideTheSecondHalf(): Unit = runBlocking {
        val rows = listOf(
            decoded(userRow("q", 1, 1, "提问")),
            decoded(row("tool", 2, 2, kind = "tool", extra = ""","job":{"toolCallId":"c","title":"job","command":"ls","status":"running"},
                "subagent":{"lane":"sub:c","agentId":"a","running":true,"rows":1},"activity":{"id":"x"}""").replace(
                """"data":{}""", """"data":{"output":"结果\n 🦆"}""")),
            decoded(row("future", 3, 3, kind = "tool", extra = ""","job":{"unexpected":true}""")),
            decoded(row("answer", 4, 4)),
        )
        fun reader() = cache(SyncWindow.PHONE.copy(rows = rows.size))
        reader().save(TimelineSnapshot("s1", generation = "g", lastSeq = 4, hasBefore = true, rows = rows))
        val stored = assertNotNull(reader().loadOpening("s1", kotlinx.coroutines.Dispatchers.Default))
        assertEquals(rows, stored.rows)
        assertEquals(4L, stored.meta.lastSeq)
        // Corrupt one key separator without changing the size, log identity or row count.
        val before = files.read(log("s1"))!!
        files.write(log("s1"), before.replaceFirst(""""key":"future"""", """"key" "future""""))
        val damaged = assertNotNull(reader().loadOpening("s1", kotlinx.coroutines.Dispatchers.Default))
        assertEquals(rows.take(2), damaged.rows)
        assertNull(damaged.meta.lastSeq)
    }

    @Test
    fun savesAppendWhatMovedAndReplayToTheWindow(): Unit = runBlocking {
        val cache = cache()
        val a = decoded(row("a", 1, 1))
        val b = decoded(row("b", 2, 2))
        val c = decoded(row("c", 3, 3))
        cache.save(TimelineSnapshot("s1", generation = "g1", lastSeq = 3, hasBefore = true, rows = listOf(a, b, c)))
        val b2 = decoded(row("b", 2, 4, text = "b2"))
        cache.save(TimelineSnapshot("s1", generation = "g1", lastSeq = 4, hasBefore = true, rows = listOf(a, b2), changed = setOf("b"), deleted = setOf("c")))
        assertEquals(6, files.read(log("s1"))!!.lines().count { it.isNotBlank() })
        val stored = assertNotNull(TimelineCache(files, url, io = EmptyCoroutineContext).load("s1"))
        assertEquals(listOf(a, b2), stored.rows)
        assertEquals(4L, stored.meta.lastSeq)
        assertTrue(stored.meta.hasBefore)
    }

    @Test
    fun aLatePrefetchCannotResurrectOrRollBackAnotherWritersWindow(): Unit = runBlocking {
        val cache = cache()
        fun snapshot(seq: Long, generation: String = "g", changed: Set<String>? = null) =
            TimelineSnapshot("s1", generation = generation, lastSeq = seq, hasBefore = false,
                rows = listOf(decoded(row("a", 1, seq))), changed = changed)
        val miss = cache.readForPrefetch("s1")
        cache.clear()
        miss.save(snapshot(1))
        assertNull(cache.load("s1"))

        val delayed = cache.readForPrefetch("s1")
        cache.readForPrefetch("s1").save(snapshot(2))
        delayed.save(snapshot(1))
        val base = cache.readForPrefetch("s1")
        assertEquals(2L, base.stored?.meta?.lastSeq)
        // A cursor can advance without an append. A stale delta still cannot attach to it.
        cache.save(TimelineSnapshot("s1", generation = "g", lastSeq = 4, hasBefore = false,
            rows = snapshot(2).rows, changed = emptySet()))
        base.save(snapshot(5, changed = setOf("a")))
        assertEquals(4L, cache.meta("s1")?.lastSeq)

        val previous = cache.readForPrefetch("s1")
        cache.forget("s1")
        cache.save(snapshot(1, generation = "new"))
        previous.save(snapshot(6))
        assertEquals("new", cache.meta("s1")?.generation)
        val current = cache.readForPrefetch("s1")
        cache.load("s1") // Another reader only touches access time.
        current.save(snapshot(2, generation = "new", changed = setOf("a")))
        assertEquals(2L, cache.load("s1")?.rows?.single()?.seq)
    }

    @Test
    fun aFullRewriteWithEqualCountsCannotUseThePreviousGenerationsCursor(): Unit = runBlocking {
        val cache = cache()
        cache.save(TimelineSnapshot("s1", generation = "g1", lastSeq = 10, hasBefore = false, rows = listOf(decoded(row("a", 1, 10)))))
        val before = files.read(meta("s1"))!!
        cache.save(TimelineSnapshot("s1", generation = "g2", lastSeq = 1, hasBefore = false, rows = listOf(decoded(row("a", 1, 1)))))
        files.write(meta("s1"), before)
        val stored = assertNotNull(cache().load("s1"))
        assertEquals(1L, stored.rows.single().seq)
        assertNull(stored.meta.lastSeq)
        assertNull(cache().load("s1")?.meta?.lastSeq)
    }

    @Test
    fun restartRepairsStaleAndOrphanedSearchResultsBeforeServingThem(): Unit = runBlocking {
        fun open() = TimelineCache(files, url, io = EmptyCoroutineContext, index = FileTranscriptIndex(files, url))
        val original = open()
        original.save(TimelineSnapshot("s1", generation = "g", lastSeq = 1, hasBefore = false, rows = listOf(decoded(row("a", 1, 1, "alpha")))))
        original.indexPending()
        assertEquals(1, original.search("alpha").size)
        original.save(TimelineSnapshot("s1", generation = "g", lastSeq = 2, hasBefore = false, rows = listOf(decoded(row("a", 1, 2, "bravo"))), changed = setOf("a")))
        // Kill the process after each change, before its deferred indexing job.
        val reopened = open()
        assertTrue(reopened.search("alpha").isEmpty())
        reopened.indexMissing()
        reopened.indexPending()
        assertEquals(1, reopened.search("bravo").size)
        reopened.forgetSession("s1")
        val afterDelete = open()
        assertTrue(afterDelete.search("bravo").isEmpty())
        afterDelete.indexMissing()
        afterDelete.indexPending()
        assertTrue(FileTranscriptIndex(files, url).sessions().isEmpty())
    }

    @Test
    fun scopedSearchAppliesTheResultLimitAfterFiltering(): Unit = runBlocking {
        val cache = TimelineCache(files, url, io = EmptyCoroutineContext, index = FileTranscriptIndex(files, url))
        val ids = listOf("eligible-old", "eligible-new", "outside")
        for ((index, id) in ids.withIndex()) {
            val seq = index + 1L
            val message = decoded(row("answer", seq, seq, "common text"))
            cache.save(TimelineSnapshot(id, generation = "g", lastSeq = seq, hasBefore = false, rows = listOf(message)))
        }
        cache.indexPending()
        assertEquals("outside", cache.search("common", limit = 1).single().sessionId)
        val hit = cache.searchInSessions("common", setOf("eligible-old", "eligible-new"), limit = 1).single()
        assertEquals("eligible-new", hit.sessionId)
        assertEquals(2L, hit.sequence)
        assertTrue(cache.searchInSessions("common", emptySet()).isEmpty())
    }

    @Test
    fun multibyteLogWritesAndAppendsCountUtf8Bytes(): Unit = runBlocking {
        val cache = cache()
        for (seq in 1L..2L) {
            val answer = decoded(row("a", 1, seq, "汉🦆".repeat(1000)))
            cache.save(TimelineSnapshot("s1", generation = "g1", lastSeq = seq, hasBefore = false, rows = listOf(answer), changed = setOf("a")))
            assertEquals(files.read(log("s1"))!!.encodeToByteArray().size.toLong(), cache.meta("s1")?.logBytes)
            assertEquals(seq, cache().load("s1")?.meta?.lastSeq)
        }
    }

    @Test
    fun aPrimedListWaitsForTheRetiringStoreAndCannotOutliveAWriteOrClear(): Unit = runBlocking {
        var reads = 0
        val counting = object : LocalFiles by files {
            override fun read(path: String): String? = files.read(path).also { reads++ }
        }
        val previous = CompletableDeferred<Unit>()
        val next = ListCache(counting, url, io = EmptyCoroutineContext, previousWrites = previous)
        next.prime(this)
        val load = async(start = CoroutineStart.UNDISPATCHED) { next.loadList() }
        assertTrue(!load.isCompleted)
        ListCache(files, url, io = EmptyCoroutineContext).saveList(emptyList(), emptyList(), null, serverId = "saved")
        previous.complete(Unit)
        assertEquals("saved", load.await()?.serverId)
        assertEquals(1, reads)

        coroutineScope { next.prime(this) }
        next.saveList(emptyList(), emptyList(), null, serverId = "new")
        assertEquals("new", next.loadList()?.serverId)
        coroutineScope { next.prime(this) }
        next.clear()
        assertNull(next.loadList())
    }

    @Test
    fun replacingAStartupReadBeforeTheWriteBarrierCannotLeakThePreviousList(): Unit = runBlocking {
        val writes = CompletableDeferred<Unit>()
        var reads = 0
        val retired = object : LocalFiles by files {
            override fun read(path: String): String? = files.read(path).also { reads++ }
        }
        val previous = ListCache(retired, url, io = EmptyCoroutineContext, previousWrites = writes)
        previous.prime(this)
        yield()
        previous.discardPrime()
        // The first reader can also disappear after it has taken ownership.
        val interrupted = ListCache(retired, url, io = EmptyCoroutineContext, previousWrites = writes)
        interrupted.prime(this)
        val reader = async(start = CoroutineStart.UNDISPATCHED) { interrupted.loadList() }
        yield()
        reader.cancelAndJoin()
        val next = ListCache(files, "$url/other", io = EmptyCoroutineContext)
        next.saveList(emptyList(), emptyList(), null, serverId = "other")
        next.prime(this)
        writes.complete(Unit)
        assertEquals("other", next.loadList()?.serverId)
        yield()
        assertEquals(0, reads)
    }

    @Test
    fun linkedListWaitsForPreviousStoresFinalWrite(): Unit = runBlocking {
        val previous = CompletableDeferred<Unit>()
        val next = ListCache(files, url, io = EmptyCoroutineContext, previousWrites = previous).forPeer("peer")
        val load = async(start = CoroutineStart.UNDISPATCHED) { next.loadList() }
        assertTrue(!load.isCompleted)
        ListCache(files, url, io = EmptyCoroutineContext).forPeer("peer").saveList(emptyList(), emptyList(), null, serverId = "peer")
        previous.complete(Unit)
        assertEquals("peer", load.await()?.serverId)
    }

    @Test
    fun relinkingCannotRaceAnOldPeersDelayedClear(): Unit = runBlocking {
        val previous = CompletableDeferred<Unit>()
        val root = ListCache(files, url, io = EmptyCoroutineContext, previousWrites = previous)
        val old = root.forPeer("peer")
        val clearing = async(start = CoroutineStart.UNDISPATCHED) { old.retire(forget = true) }
        val next = root.forPeer("peer", clearing)
        val load = async(start = CoroutineStart.UNDISPATCHED) { next.loadList() }
        assertTrue(!load.isCompleted)
        ListCache(files, url, io = EmptyCoroutineContext).forPeer("peer").saveList(emptyList(), emptyList(), null, serverId = "old")
        previous.complete(Unit)
        assertNull(load.await())
        next.saveList(emptyList(), emptyList(), null, serverId = "new")
        assertEquals("new", root.forPeer("peer").loadList()?.serverId)
    }

    @Test
    fun aTornWriteKeepsTheRowsButNotTheSeq(): Unit = runBlocking {
        val cache = cache()
        cache.save(TimelineSnapshot("s1", generation = "g1", lastSeq = 2, hasBefore = false, rows = listOf(decoded(row("a", 1, 1)), decoded(row("b", 2, 2)))))
        files.append(log("s1"), """{"row":{"key":"c","pos":3""")
        val stored = assertNotNull(TimelineCache(files, url, io = EmptyCoroutineContext).load("s1"))
        assertEquals(listOf("a", "b"), stored.rows.map { it.key })
        assertNull(stored.meta.lastSeq)
    }

    @Test
    fun aCursorAheadOfTheStoredRowsForcesASnapshot(): Unit = runBlocking {
        val cache = cache()
        val a = decoded(row("a", 1, 1))
        val b = decoded(row("b", 2, 2))
        cache.save(TimelineSnapshot("s1", generation = "g1", lastSeq = 2, hasBefore = false, rows = listOf(a, b)))
        val advanced = assertNotNull(cache.meta("s1")).copy(lastSeq = 3, rows = 3)
        files.write(meta("s1"), RiffetJson.instance.encodeToString(TimelineMeta.serializer(), advanced))

        val stored = assertNotNull(cache().load("s1"))
        assertEquals(listOf("a", "b"), stored.rows.map { it.key })
        assertNull(stored.meta.lastSeq)
    }

    @Test
    fun versionOneRowsRemainVisibleButDoNotResumeFromAnUntrustedCursor(): Unit = runBlocking {
        val cache = cache()
        val answer = decoded(row("answer", 1, 7, text = "saved reply"))
        cache.save(TimelineSnapshot("s1", generation = "g1", lastSeq = 7, hasBefore = false, rows = listOf(answer)))
        val oldMeta = assertNotNull(cache.meta("s1")).copy(version = 1)
        files.write(meta("s1"), RiffetJson.instance.encodeToString(TimelineMeta.serializer(), oldMeta))

        val stored = assertNotNull(cache().load("s1"))
        assertEquals(listOf(answer), stored.rows)
        assertEquals(3, stored.meta.version)
        assertNull(stored.meta.lastSeq)
    }

    @Test
    fun aLaneIsCappedToTheWindowNewestFirst(): Unit = runBlocking {
        val cache = cache(SyncWindow(rows = 3, bytes = 1L shl 20))
        cache.save(TimelineSnapshot("s1", generation = "g1", lastSeq = 5, hasBefore = false, rows = (1L..5L).map { decoded(row("r$it", it, it)) }))
        val stored = assertNotNull(cache.load("s1"))
        assertEquals(listOf("r3", "r4", "r5"), stored.rows.map { it.key })
        assertTrue(stored.meta.hasBefore)

        val long = (1L..5L).map { decoded(row("r$it", it, it, text = "x".repeat(300))) }
        // A log line is `{"row":…}` and a newline: room for two of them.
        val line = RiffetJson.instance.encodeToString(TimelineRow.serializer(), long[0]).length + 9L
        val bytes = cache(SyncWindow(rows = 100, bytes = 2 * line + 5))
        bytes.save(TimelineSnapshot("s2", generation = "g1", lastSeq = 5, hasBefore = false, rows = long))
        assertEquals(listOf("r4", "r5"), assertNotNull(bytes.load("s2")).rows.map { it.key })
    }

    @Test
    fun theLeastRecentlyReadLaneGoesFirst(): Unit = runBlocking {
        val one = (1L..3L).map { decoded(row("r$it", it, it, text = "y".repeat(200))) }
        val size = RiffetJson.instance.encodeToString(TimelineRow.serializer(), one[0]).length + 10
        // Room for two lanes of three rows each.
        val writer = cache()
        val cache = cache(budget = 2L * 3 * size + 100)
        for (id in listOf("s1", "s2")) writer.save(TimelineSnapshot(id, generation = "g1", lastSeq = 3, hasBefore = false, rows = one))
        assertNotNull(cache.load("s1"))
        cache.save(TimelineSnapshot("s3", generation = "g1", lastSeq = 3, hasBefore = false, rows = one))
        assertNull(cache.meta("s2"))
        assertNotNull(cache.meta("s1"))
        assertNotNull(cache.meta("s3"))
    }
}
