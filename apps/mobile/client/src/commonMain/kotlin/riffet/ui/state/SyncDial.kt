package riffet.ui.state

import kotlin.coroutines.CoroutineContext
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlin.time.TimeMark
import kotlin.time.TimeSource
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.launch
import riffet.contracts.RunMetrics
import riffet.contracts.SyncFrame
import riffet.shared.SyncQueueBudget
import riffet.shared.SyncQueueFull
import riffet.shared.SyncStream

/** One dial owns one queue, including while its local copy waits for the owner. */
internal class SyncDial(scope: CoroutineScope, private val stream: SyncStream, producer: CoroutineContext) {
    val connection = stream.connection
    private val budget = SyncQueueBudget()
    private val frames = BoundedQueue(scope, stream.sized(budget), budget, producer) { it.bytes }

    /** Only adjacent aggregate updates can be folded. A control frame, row or idle queue
     * publishes the batch immediately, including the last update of a quiet stream. */
    suspend fun consume(
        onMetrics: ((Map<String, RunMetrics>) -> Unit)? = null,
        action: suspend (SyncFrame) -> Unit,
    ): Boolean {
        var updates = mutableMapOf<String, RunMetrics>()
        var folded = 0
        fun publish() {
            folded = 0
            if (updates.isEmpty()) return
            onMetrics?.invoke(updates)
            updates = mutableMapOf()
        }
        return frames.consume { item ->
            val frame = item.frame
            if (frame is SyncFrame.Metrics) {
                // A turn typed in the CLI has a receipt instead of a Run.
                val key = frame.runId ?: frame.nativeMessageId?.let { "native:$it" }
                val aggregate = frame.run
                if (onMetrics != null && key != null && aggregate != null) updates[key] = aggregate
                folded++
                if (budget.empty || folded >= budget.capacity) publish()
            } else {
                publish()
                action(frame)
            }
        }
    }

    fun wake() = stream.wake()
    fun cancel() = frames.cancel()
}

/**
 * Collects with both frame count and payload weight bounded by [budget], queued behind [action];
 * the upstream runs in [producer]. When the queue is full it is dropped, the flow is cancelled and
 * the result is true: the caller resumes from what it applied rather than from what the flow had
 * passed on. False when the flow ended; its error is thrown after the items before it.
 */
internal class BoundedQueue<T>(
    scope: CoroutineScope,
    upstream: Flow<T>,
    private val budget: SyncQueueBudget,
    producer: CoroutineContext,
    private val weigh: (T) -> Int,
) {
    private val queue = Channel<T>(budget.capacity)
    private val overflow = CompletableDeferred<Unit>()
    private val job = scope.launch(producer) {
        try {
            upstream.collect { item ->
                budget.enqueue(weigh(item))
                if (queue.trySend(item).isFailure) throw SyncQueueFull()
            }
            queue.close()
        } catch (_: SyncQueueFull) {
            overflow.complete(Unit)
            queue.close()
        } catch (cancellation: CancellationException) {
            queue.close()
            throw cancellation
        } catch (error: Throwable) {
            queue.close(error)
        }
    }

    fun cancel() {
        job.cancel()
        queue.cancel()
    }

    suspend fun consume(action: suspend (T) -> Unit): Boolean = try {
        while (true) {
            val result = queue.receiveCatching()
            if (overflow.isCompleted) break
            result.exceptionOrNull()?.let { throw it }
            if (result.isClosed) break
            val item = result.getOrThrow()
            budget.dequeue(weigh(item))
            action(item)
        }
        overflow.isCompleted
    } finally {
        // Failed consumers and dropped bursts must release the producer and queued payloads.
        cancel()
    }
}

/**
 * Consecutive overflows of one lane's queue: a consumer that keeps falling behind waits a little
 * before each redial instead of reconnecting every `STREAM_QUEUE_FRAMES` frames.
 */
internal suspend fun redialOnOverflow(consume: suspend (redial: Boolean) -> Boolean) {
    var redial = false
    var count = 0
    var last: TimeMark? = null

    while (consume(redial)) {
        redial = true
        val since = last?.elapsedNow()
        count = if (since != null && since < 30.seconds) count + 1 else 1
        last = TimeSource.Monotonic.markNow()
        if (count >= 2) delay((500L * (count - 1)).coerceAtMost(5_000L).milliseconds)
    }
}
