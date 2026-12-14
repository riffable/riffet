package riffet.ui.state

import android.os.Process
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.asCoroutineDispatcher
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

private val backgroundThreadId = AtomicInteger(1)

private val androidTempoBackgroundDispatcher: CoroutineDispatcher by lazy {
    Executors.newFixedThreadPool(2) { runnable ->
        Thread(
            {
                Process.setThreadPriority(Process.THREAD_PRIORITY_BACKGROUND)
                runnable.run()
            },
            "riffet-bg-${backgroundThreadId.getAndIncrement()}",
        ).apply { isDaemon = true }
    }.asCoroutineDispatcher()
}

actual val tempoBackgroundDispatcher: CoroutineDispatcher
    get() = androidTempoBackgroundDispatcher
