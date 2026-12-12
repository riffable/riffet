package riffet.ui.app

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import riffet.ui.app.Tempo.Task
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class TempoTest {
    @Test fun firstWindowRecreationAndFailedCacheShareOneAdmissionPerTask() = runTest(UnconfinedTestDispatcher()) {
        val tempo = Tempo(this)
        val events = mutableListOf<Task>()
        val loading = CompletableDeferred<Unit>()
        tempo.submit(Task.INDEX_REPAIR) { events += Task.INDEX_REPAIR }
        val refresh = tempo.submit(Task.THEME_SYNC) { events += Task.THEME_SYNC }
        tempo.submit(Task.SHORTCUTS) { events += Task.SHORTCUTS }
        tempo.submit(Task.THEME_CACHE, requiredForDraw = true) {
            events += Task.THEME_CACHE
            loading.await()
            error("unreadable theme")
        }
        tempo.onFrame(quiet = true)
        assertEquals(listOf(Task.THEME_CACHE), events)
        tempo.contentDrawn()
        tempo.onFrame(quiet = true)
        assertEquals(listOf(Task.THEME_CACHE, Task.SHORTCUTS), events)
        loading.complete(Unit)
        assertSame(refresh, tempo.submit(Task.THEME_SYNC) { error("duplicate refresh") })
        tempo.onFrame(quiet = true)
        assertEquals(Task.THEME_SYNC, events.last())
        tempo.onFrame(quiet = false)
        assertEquals(3, events.size)
        tempo.onFrame(quiet = true)
        assertEquals(Task.INDEX_REPAIR, events.last())
        assertSame(refresh, tempo.submit(Task.THEME_SYNC) { error("already ran") })
        assertNull(tempo.next(quiet = true))
    }

    @Test fun retiringAnInstallationCancelsBothAdmittedAndQueuedWork() = runTest(UnconfinedTestDispatcher()) {
        val owner = CoroutineScope(coroutineContext + SupervisorJob())
        val old = Tempo(owner)
        val read = CompletableDeferred<Unit>()
        val results = mutableListOf<String>()
        val running = old.submit(Task.THEME_CACHE, requiredForDraw = true) { read.await(); results += "old" }
        val pending = old.submit(Task.INDEX_REPAIR) { results += "stale" }
        owner.cancel()
        old.onFrame(quiet = true)
        read.complete(Unit)
        assertTrue(running.isCancelled && pending.isCancelled)
        val next = Tempo(this)
        next.submit(Task.INDEX_REPAIR) { results += "new" }
        next.contentDrawn()
        next.onFrame(quiet = true)
        assertEquals(listOf("new"), results)
    }
}
