package riffet.ui.state

import kotlin.concurrent.Volatile

/**
 * Platform trace bridge for Apple targets. Swift hosts (iOS `IOSTempo`, macOS `PerfMonitor`) install
 * an `OSSignposter`-backed sink at startup so KMP spans appear natively in Instruments Points of Interest.
 */
interface AppleTraceSink {
    fun begin(name: String)
    fun end()
    fun asyncBegin(name: String, cookie: Int)
    fun asyncEnd(name: String, cookie: Int)
    fun lifecycle(message: String)
}

object AppleTraceBridge {
    @Volatile
    var sink: AppleTraceSink? = null

    @Volatile
    var lifecycleEnabled: Boolean = false
}

actual fun traceBegin(name: String) {
    AppleTraceBridge.sink?.begin(name)
}

actual fun traceEnd() {
    AppleTraceBridge.sink?.end()
}

actual fun traceAsyncBegin(name: String, cookie: Int) {
    AppleTraceBridge.sink?.asyncBegin(name, cookie)
}

actual fun traceAsyncEnd(name: String, cookie: Int) {
    AppleTraceBridge.sink?.asyncEnd(name, cookie)
}

actual fun lifecycleTraceEnabled(): Boolean = AppleTraceBridge.lifecycleEnabled

actual fun lifecycleTrace(message: String) {
    if (AppleTraceBridge.lifecycleEnabled) {
        AppleTraceBridge.sink?.lifecycle(message)
    }
}
