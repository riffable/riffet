package riffet.ui.state

import kotlinx.cinterop.ExperimentalForeignApi
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Runnable
import platform.darwin.dispatch_async
import platform.darwin.dispatch_get_global_queue
import platform.posix.QOS_CLASS_BACKGROUND
import kotlin.coroutines.CoroutineContext

/**
 * Dedicated QoS `.background` GCD dispatcher for deferrable `TempoWork` slices (prefetch, index maintenance)
 * so Apple Silicon schedules them on Efficiency cores without preempting Main or CoreAnimation RenderServer.
 */
@OptIn(ExperimentalForeignApi::class)
private object AppleBackgroundQueueDispatcher : CoroutineDispatcher() {
    private val queue = dispatch_get_global_queue(QOS_CLASS_BACKGROUND.toLong(), 0u)

    override fun dispatch(context: CoroutineContext, block: Runnable) {
        dispatch_async(queue) { block.run() }
    }
}

actual val tempoBackgroundDispatcher: CoroutineDispatcher =
    AppleBackgroundQueueDispatcher.limitedParallelism(2)
