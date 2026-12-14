package riffet.ui.app

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import riffet.contracts.ANDROID_TEMPO_CONSTRAINED_WORKERS
import riffet.ui.state.BackgroundWork
import riffet.ui.state.BackgroundWork.Slice
import riffet.ui.state.tempoBackgroundDispatcher
import riffet.ui.state.traceAsyncBegin
import riffet.ui.state.traceAsyncEnd
import riffet.ui.state.traced
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.TimeSource

/** Main-confined. The shortcut collector, prefetch loop and index writer are each
 * single producers. They suspend here instead of filling an executor's work queue. */
class TempoWork internal constructor(
    foreground: Boolean,
    private val dispatcher: CoroutineDispatcher = tempoBackgroundDispatcher,
) : BackgroundWork {
    var foreground by mutableStateOf(foreground)
    internal var window by mutableStateOf<TempoLoad?>(null)
    internal var drawn by mutableStateOf(false)
    private val waiting = mutableStateListOf<Slice>()
    private val running = mutableStateListOf<CompletableDeferred<Unit>>()
    internal val idle get() = running.isEmpty() && waiting.isEmpty()

    private fun available(): Boolean = !foreground || (drawn && window?.busy == false)

    suspend fun checkpoint() {
        while (!available()) snapshotFlow { available() }.first { it }
        currentCoroutineContext().ensureActive()
    }

    private fun eligible(slice: Slice): Boolean {
        if (!foreground) return running.size < ANDROID_TEMPO_CONSTRAINED_WORKERS
        if (!available() || running.size >= (window?.workers ?: return false)) return false
        // User operations bypass this queue. Prefer visible shortcuts to speculative
        // reads, and speculative reads to maintenance. Never interrupt an atomic write.
        return when (slice) {
            Slice.SHORTCUT_UPDATE -> true
            Slice.INDEX_WRITE -> waiting.none { it != slice }
            else -> Slice.SHORTCUT_UPDATE !in waiting
        }
    }

    override suspend fun <T> run(slice: Slice, block: suspend () -> T): T {
        currentCoroutineContext().ensureActive()
        if (!eligible(slice)) {
            waiting.add(slice)
            try {
                tempoSpan(slice.name, "wait", hashCode()) {
                    // Recheck after resumption: two waiters can observe the same free slot.
                    while (!eligible(slice)) {
                        // A cold service can run before Compose installs its snapshot observer.
                        if (!foreground) running.first().await()
                        else snapshotFlow { !foreground || eligible(slice) }.first { it }
                    }
                }
            } finally {
                waiting.remove(slice)
            }
        }
        currentCoroutineContext().ensureActive()
        val done = CompletableDeferred<Unit>()
        running.add(done)
        try {
            return tempoSpan(slice.name, "run", hashCode(), slice.budgetMs) {
                withContext(dispatcher) { block() }
            }
        } finally {
            running.remove(done)
            done.complete(Unit)
        }
    }
}

/** Same clock and fixed labels for initial and recurring work. A failed/cancelled
 * slice has no successful completion and never incurs an additional budget alert. */
internal suspend inline fun <T> tempoSpan(
    task: String, phase: String, cookie: Int, budgetMs: Int? = null, block: () -> T,
): T {
    val name = "riffet.tempo.$task.$phase"
    traceAsyncBegin(name, cookie)
    val start = TimeSource.Monotonic.markNow()
    try {
        val result = block()
        if (budgetMs != null && start.elapsedNow() > budgetMs.milliseconds) {
            traced("riffet.tempo.$task.over") { }
        }
        return result
    } catch (cancelled: CancellationException) {
        traced("riffet.tempo.$task.cancel") { }
        throw cancelled
    } catch (failure: Exception) {
        traced("riffet.tempo.$task.failure") { }
        throw failure
    } finally {
        traceAsyncEnd(name, cookie)
    }
}
