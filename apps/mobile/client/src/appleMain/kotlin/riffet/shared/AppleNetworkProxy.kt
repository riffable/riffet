package riffet.shared

/**
 * Apple-side proxy seam for optional network channels, mirroring the Android `RiffetNetworkProxy`.
 *
 * `NSURLSessionConfiguration.connectionProxyDictionary` applies to every request of a session, so
 * it can route all of the app's traffic or none of it, but not a selection of destinations: split
 * routing is not available through this seam. A channel installs the loopback proxy of its tunnel,
 * or null to connect directly.
 *
 * The dictionary is fixed when a session is created, and the app keeps its clients for as long as
 * it stays on one server. [onChange] listeners are told whenever the proxy changes, and the host
 * rebuilds its clients then so requests on existing connections follow the new route.
 */
object AppleNetworkProxy {
    private val connectionLogTags = listOf(" [sync]", " [reach]", " [store]", " [device]", " [stats]", " [room]", " [auth]")

    data class Descriptor(val host: String, val port: Int)

    @kotlin.concurrent.Volatile
    private var descriptor: Descriptor? = null

    @kotlin.concurrent.Volatile
    private var listeners: List<() -> Unit> = emptyList()

    /** Routes every request through [descriptor], or null to connect directly. */
    fun install(descriptor: Descriptor?) {
        if (this.descriptor == descriptor) return
        this.descriptor = descriptor
        notifyChanged()
    }

    fun current(): Descriptor? = descriptor

    /**
     * Told, in words, what became of the app's connection after the proxy changed: whether its
     * clients were remade for the new route, and why not when they were not. The app's own log
     * stays on the device where few can read it; a channel that keeps a readable record of its own
     * passes a listener here so that the two accounts can be read together.
     */
    @kotlin.concurrent.Volatile
    private var routeNoteListener: ((String) -> Unit)? = null

    fun onRouteNote(listener: (String) -> Unit) {
        routeNoteListener = listener
    }

    /** Records one line about the app's route. Heard by the listener, if a channel set one. */
    fun noteRoute(text: String) {
        routeNoteListener?.let { runCatching { it(text) } }
    }

    /**
     * Keeps the lines of the app's log that say how its connections are faring, and hands them to
     * the listener a channel set. Those are the lines about the streams a conversation is shown
     * through and about requests that failed: what tells a tunnel that carries nothing from one
     * that carries everything but what the screen is waiting for.
     */
    fun observeConnectionLog() {
        AppLog.onLine { line ->
            // Everything else stays in the app's log only. "store" includes which conversation
            // was opened and what became of opening it.
            if (connectionLogTags.any { line.contains(it) }) {
                routeNoteListener?.let { runCatching { it("应用 " + line.trimEnd()) } }
            }
        }
    }

    /** Adds a listener told on every change of the active proxy. */
    fun onChange(listener: () -> Unit) {
        listeners = listeners + listener
    }

    private fun notifyChanged() {
        listeners.toList().forEach { listener -> runCatching { listener() } }
    }
}
