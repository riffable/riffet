package riffet.ui.app

import androidx.compose.runtime.mutableStateMapOf
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import riffet.shared.AppLog
import riffet.contracts.ANDROID_TEMPO_RUN_MS_INDEX_REPAIR
import riffet.contracts.ANDROID_TEMPO_RUN_MS_SHORTCUTS
import riffet.contracts.ANDROID_TEMPO_RUN_MS_THEME_CACHE
import riffet.contracts.ANDROID_TEMPO_RUN_MS_THEME_SYNC

/**
 * One main-thread task table per installation. The installation owns execution, the current
 * window only supplies frames. Every key can have at most one job, including after failure.
 * A dependency waits for settlement: a missing local theme must still allow a network refresh.
 */
class Tempo(private val scope: CoroutineScope, foreground: Boolean = false) {
    val work = TempoWork(foreground)

    enum class Phase { CONTENT, QUIET }

    // Registration order is immaterial. Declaration order breaks ties within a phase.
    enum class Task(val phase: Phase, val budgetMs: Int, val after: Task? = null) {
        THEME_CACHE(Phase.CONTENT, ANDROID_TEMPO_RUN_MS_THEME_CACHE),
        THEME_SYNC(Phase.CONTENT, ANDROID_TEMPO_RUN_MS_THEME_SYNC, THEME_CACHE),
        SHORTCUTS(Phase.CONTENT, ANDROID_TEMPO_RUN_MS_SHORTCUTS),
        INDEX_REPAIR(Phase.QUIET, ANDROID_TEMPO_RUN_MS_INDEX_REPAIR),
    }

    private val content = CompletableDeferred<Unit>()
    internal fun contentDrawn() {
        if (content.complete(Unit)) {
            work.drawn = true
            riffet.ui.state.traced("riffet.tempo.CONTENT") { }
        }
    }
    internal suspend fun awaitContent() = content.await()

    private val jobs = mutableMapOf<Task, Job>()
    private val waiting = mutableStateMapOf<Task, CompletableDeferred<Unit>>()
    private val settled = mutableStateMapOf<Task, Boolean>()
    internal val pending get() = waiting.isNotEmpty()

    /** Only the selected palette can be a prerequisite for rendering the workbench. */
    fun submit(task: Task, requiredForDraw: Boolean = false, run: suspend () -> Unit): Job {
        require(!requiredForDraw || task == Task.THEME_CACHE)
        jobs[task]?.let { return it }
        val gate = if (requiredForDraw) null else CompletableDeferred<Unit>()
        val job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                if (gate != null) {
                    waiting[task] = gate
                    tempoSpan(task.name, "wait", hashCode()) { gate.await() }
                }
                tempoSpan(task.name, "run", hashCode(), task.budgetMs) { run() }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                AppLog.log("tempo", "${task.name} failed ${failure::class.simpleName}")
            } finally {
                waiting.remove(task)
                settled[task] = true
            }
        }
        // Main.immediate can synchronously reenter submit from an action.
        jobs[task] = job
        job.start()
        return job
    }

    internal fun next(quiet: Boolean): Task? = Task.entries.firstOrNull { task ->
        task in waiting && (quiet || task.phase != Phase.QUIET) &&
            (task.after == null || settled[task.after] == true)
    }

    /** Recheck at the frame boundary. Between frames the window may lose focus or a drag may start. */
    internal fun onFrame(quiet: Boolean) {
        if (!content.isCompleted) return
        val task = next(quiet) ?: return
        waiting.remove(task)?.complete(Unit)
    }
}
