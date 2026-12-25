package riffet.ui.state

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.IO

actual val tempoBackgroundDispatcher: CoroutineDispatcher = Dispatchers.IO.limitedParallelism(2)

actual fun traceBegin(name: String) = Unit

actual fun traceEnd() = Unit

actual fun traceAsyncBegin(name: String, cookie: Int) = Unit

actual fun traceAsyncEnd(name: String, cookie: Int) = Unit

actual fun lifecycleTraceEnabled(): Boolean = false

actual fun lifecycleTrace(message: String) = Unit
