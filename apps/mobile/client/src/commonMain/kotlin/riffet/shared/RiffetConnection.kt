package riffet.shared

import io.ktor.client.HttpClient
import io.ktor.http.Url
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.selects.select
import riffet.i18n.L10n
import riffet.ui.timeline.platformNowMillis
import kotlin.coroutines.CoroutineContext

/** How long one pairing address may take to answer before the next in line is used. */
private const val REACH_TIMEOUT_MILLIS = 4_000L

/** How long a proven address waits for a preferred one still being answered (RFC 8305 §5 uses 250 ms). */
private const val PREFERENCE_GRACE_MILLIS = 250L

/** One installed connection; saved credentials remain bound to each service's origin. */
class RiffetConnection(
    private val tokens: DeviceTokenStore,
    private val deviceInfo: DeviceInfo = createDeviceInfo(),
    http: HttpClient? = createRiffetHttpClient(),
    private val config: RiffetClientConfig = RiffetClientConfig(),
    private val parseContext: CoroutineContext = Dispatchers.Default,
) {
    private val transport = if (http == null) lazy { createRiffetHttpClient() } else lazyOf(http)
    private val http by transport
    internal fun prepareTransport() { transport.value }

    private var api: RiffetApi? = null
    /** Moves paired servers to TLS in the background ([securePairings]); ends with [close]. */
    private val background = CoroutineScope(SupervisorJob() + parseContext)

    var baseUrl: String? = null
        private set

    /** The host prunes device records only after a successful read or durable pairing change. */
    var onDeviceBindingsChanged: ((Set<String>) -> Unit)? = null

    private fun publishBindings(state: PairedServices) {
        onDeviceBindingsChanged?.invoke(state.servers.mapTo(mutableSetOf()) { it.deviceBinding() })
    }

    @Throws(Exception::class)
    suspend fun hasStoredToken(): Boolean = pairingChanges.withLock {
        val state = tokens.pairings()
        state.servers.any { it.origin == state.activeOrigin }
    }

    /**
     * The server at [serverBaseUrl] itself. Neither probing nor pairing sends any saved credential to the entered address,
     * and a route saved for that origin is not followed: an address a pairing tries must answer on its own, or an old
     * origin whose route moved elsewhere gets paired and then is never reached.
     */
    fun probe(serverBaseUrl: String): RiffetApi =
        RiffetApi(http = http, baseUrl = serverBaseUrl.trim().trimEnd('/'), config = config, parseContext = parseContext, direct = true)

    private fun authenticated(serverBaseUrl: String): RiffetApi {
        val base = serverBaseUrl.trim().trimEnd('/')
        return RiffetApi(http = http, baseUrl = base, tokenProvider = { tokens.tokenFor(base) }, config = config, parseContext = parseContext)
    }

    internal fun connect(serverBaseUrl: String): RiffetApi = install(authenticated(serverBaseUrl))

    private fun install(created: RiffetApi): RiffetApi {
        api = created
        baseUrl = created.baseUrl
        return created
    }

    /** Debug/host address override. Only a previously paired origin can become the saved selection. */
    @Throws(Exception::class)
    suspend fun connectAndRemember(serverBaseUrl: String): RiffetApi = pairingChanges.withLock {
        val state = tokens.pairings()
        val origin = serverOrigin(serverBaseUrl)
        val known = state.servers.firstOrNull { it.origin == origin }
        if (known != null) {
            tokens.savePairings(state.copy(activeOrigin = known.origin).encoded())
        }
        connect(serverBaseUrl)
    }

    /** Startup can restore the last service while offline; it does not probe the network. */
    @Throws(Exception::class)
    suspend fun restore(): RiffetApi? = restoreWith { it.pairings() }

    /** Preserve a single pairing critical section. The platform can prepare its local
     * dependencies off Main while state publication still runs on the caller. */
    internal suspend fun restoreWith(read: suspend (DeviceTokenStore) -> PairedServices): RiffetApi? = pairingChanges.withLock {
        val state = read(tokens)
        publishBindings(state)
        state.applyRoutes()
        if (state.servers.any { it.tlsFingerprint == null || (presentsDeviceCertificate && !it.certificateBound) }) background.launch { securePairings() }
        state.servers.firstOrNull { it.origin == state.activeOrigin }?.let { connect(it.baseUrl) }
    }

    /**
     * Moves every paired server that speaks TLS on its port, and has no certificate pinned yet, to TLS
     * (docs/TRANSPORT-SECURITY.md §11). The fingerprint comes from `/api/devices/prove`, under an HMAC only the server
     * holding this device's record can give, and is kept only once that server answers over TLS with it. A server
     * reached through an HTTPS front door, or too old to say, stays as it is.
     */
    @Throws(Exception::class)
    suspend fun securePairings() {
        val pending = pairingChanges.withLock { tokens.pairings().servers.filter { it.tlsFingerprint == null && !it.baseUrl.startsWith("https") } }
        if (pending.isEmpty()) return bindCertificates()
        for (credential in pending) {
            val address = credential.route ?: credential.baseUrl
            val fingerprint = http.proveDevice(address, credential.token)?.tlsFingerprint ?: continue
            // An unavailable TLS engine or an unreachable peer must not stop upgrades of other saved servers.
            try {
                if (!withPairingClient(fingerprint) { client -> answers(pairingProbe(address, client)) }) continue
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                AppLog.log("pair", "TLS upgrade deferred: ${error::class.simpleName}")
                continue
            }
            pairingChanges.withLock {
                val state = tokens.pairings()
                val current = state.servers.firstOrNull { it.origin == credential.origin && it.token == credential.token }
                if (current == null || current.route != credential.route || current.tlsFingerprint != null) return@withLock
                val next = state.copy(servers = state.servers.map { if (it === current) it.copy(tlsFingerprint = fingerprint) else it })
                withContext(NonCancellable) {
                    tokens.savePairings(next.encoded())
                    next.applyRoutes()
                }
            }
        }
        bindCertificates()
    }

    /**
     * Binds each server reached over TLS to this device's certificate (docs/TRANSPORT-SECURITY.md §11): the server
     * records the certificate the device presents, and from then on the token counts only with it.
     */
    private suspend fun bindCertificates() {
        if (!presentsDeviceCertificate) return
        val pending = pairingChanges.withLock { tokens.pairings().servers.filter { it.tlsFingerprint != null && !it.certificateBound } }
        for (credential in pending) {
            val bound = try {
                authenticated(credential.baseUrl).bindDeviceCertificate()
                true
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Throwable) {
                false
            }
            if (!bound) continue
            pairingChanges.withLock {
                val state = tokens.pairings()
                if (state.servers.none { it.origin == credential.origin && it.token == credential.token }) return@withLock
                val next = state.copy(servers = state.servers.map { if (it.origin == credential.origin && it.token == credential.token) it.copy(certificateBound = true) else it })
                withContext(NonCancellable) { tokens.savePairings(next.encoded()) }
            }
        }
    }

    @Throws(Exception::class)
    suspend fun pairedServers(): List<PairedServer> = pairingChanges.withLock {
        val state = tokens.pairings()
        state.servers.sortedWith(compareByDescending<PairedCredential> { it.origin == state.activeOrigin }
            .thenByDescending { it.lastUsedAt }).map { it.server() }
    }

    /** A local name change preserves the selected service and all saved authorization. */
    @Throws(Exception::class)
    suspend fun renameServer(origin: String, name: String): PairedServer = pairingChanges.withLock {
        val value = name.trim()
        require(PairedServer.isValidName(value)) { L10n.uiText("connection.invalidServerName") }
        val state = tokens.pairings()
        val previous = state.servers.firstOrNull { it.origin == origin }
            ?: throw IllegalArgumentException(L10n.uiText("connection.pairingRemoved"))
        if (previous.name == value) return@withLock previous.server()
        val renamed = previous.copy(name = value)
        withContext(NonCancellable) {
            tokens.savePairings(state.copy(
                servers = state.servers.map { if (it.origin == origin) renamed else it },
            ).encoded())
        }
        renamed.server()
    }

    /** No selection or installed API changes until the candidate's protected bootstrap succeeds. */
    @Throws(Exception::class)
    suspend fun switchServer(origin: String): RiffetApi = pairingChanges.withLock {
        val state = tokens.pairings()
        val target = state.servers.firstOrNull { it.origin == origin }
            ?: throw IllegalArgumentException(L10n.uiText("connection.pairingRemoved"))
        state.applyRoutes()
        val candidate = authenticated(target.baseUrl)
        if (withTimeoutOrNull(10_000) { candidate.bootstrap(); true } != true) {
            throw RiffetNetworkException(L10n.uiText("connection.bootstrapTimeout"), IllegalStateException("Service bootstrap timed out"))
        }
        val updated = state.copy(
            activeOrigin = origin,
            servers = state.servers.map { if (it.origin == origin) it.copy(lastUsedAt = platformNowMillis()) else it },
        )
        withContext(NonCancellable) {
            tokens.savePairings(updated.encoded())
            install(candidate)
        }
    }

    /**
     * Whether the active server answers, moving its route when it answers somewhere else, e.g. its
     * Mac joined another network or a `.local` name resolved to an address this network cannot reach.
     * The current route, the paired address and the QR's alternates are asked at once, and only when
     * none answers, or only a `.local` name does, are [candidates] (discovered `scheme://host:port`
     * addresses) looked for and asked.
     * Each must prove it holds this device's record before any request with the token goes there; see
     * [firstProven] for which of several that do is kept. False when none proved.
     */
    @Throws(Exception::class)
    suspend fun reach(candidates: suspend () -> List<String>): Boolean {
        val current = pairingChanges.withLock {
            val state = tokens.pairings()
            state.servers.firstOrNull { it.origin == state.activeOrigin }
        } ?: return false
        val reached = current.route ?: current.baseUrl
        val scheme = Url(current.baseUrl).protocol.name
        fun usable(urls: List<String>) = urls.map { it.trim().trimEnd('/') }.distinct()
            .filter { runCatching { Url(it).protocol.name == scheme }.getOrDefault(false) }
        val known = usable(listOf(reached, current.baseUrl) + current.alternates)
        val prove: suspend (String) -> Boolean = { http.provesDevice(it, current.token) }
        val discovered: suspend () -> String? = {
            val urls = usable(candidates()) - known.toSet()
            AppLog.log("reach", "discovered ${urls.joinToString().ifEmpty { "nothing" }}")
            firstProven(urls, prove)
        }
        val found = when (val first = firstProven(known, prove)) {
            null -> discovered() ?: return false
            // A `.local` name answers only while it resolves to an address the server listens on, and mDNS often
            // returns just IPv6 to a server on IPv4: a concrete address found on this network does not flip.
            else -> if (isMdnsHost(first)) discovered() ?: first else first
        }
        if (found == reached) return true
        val route = found.takeUnless { serverOrigin(it) == current.origin }
        pairingChanges.withLock {
            val state = tokens.pairings()
            // Re-paired or forgotten meanwhile: the proof was for a credential no longer saved.
            if (state.servers.none { it.origin == current.origin && it.token == current.token }) return false
            val next = state.copy(servers = state.servers.map { if (it.origin == current.origin) it.copy(route = route) else it })
            withContext(NonCancellable) {
                tokens.savePairings(next.encoded())
                next.applyRoutes()
            }
        }
        AppLog.log("reach", "route moved to $found")
        return true
    }

    /**
     * A paired server's API without selecting or installing it, for work addressed to that server
     * whichever one is open: a notification action, this device's report. Null when not paired.
     */
    @Throws(Exception::class)
    suspend fun pairedApi(origin: String): RiffetApi? = pairingChanges.withLock {
        val state = tokens.pairings()
        state.applyRoutes()
        state.servers.firstOrNull { it.origin == origin }?.let { authenticated(it.baseUrl) }
    }

    fun requireApi(): RiffetApi = api ?: throw RiffetNotConnectedException()
    fun apiOrNull(): RiffetApi? = api

    // Probing and redemption must use the same trust decision. Never publish an unverified QR pin
    // to other connections, even temporarily. Only the successful save below changes the shared pins.
    private suspend fun <T> withPairingClient(fingerprint: String, block: suspend (HttpClient) -> T): T {
        val client = platformHttpClient(fingerprint) {
            installRiffetClient(config)
            followRedirects = false
        }
        return try { block(client) } finally { client.close() }
    }

    // The stored origin stays stable. Only the wire request uses TLS on the same explicit port.
    private fun pairingProbe(address: String, client: HttpClient?): RiffetApi {
        if (client == null) return probe(address)
        return RiffetApi(http = client, baseUrl = "https://" + address.substringAfter("://"),
            config = config, parseContext = parseContext, direct = true)
    }

    @Throws(Exception::class)
    suspend fun pair(payload: PairingPayload): IssuedDevice {
        val urls = payload.baseUrls
        val fingerprint = payload.fingerprint
        AppLog.log("pair", "addresses ${urls.joinToString()} tls=${fingerprint != null}")
        suspend fun redeem(client: HttpClient?): IssuedDevice {
            // Only the primary probe records its failure. If every probe fails, keep the OS error
            // (including denied local network access) without trying to redeem at a failed address.
            var primaryFailure: RiffetNetworkException? = null
            val base = urls.singleOrNull() ?: firstProven(urls) { url ->
                try {
                    answers(pairingProbe(url, client))
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (error: Exception) {
                    if (url == urls.first() && error is RiffetNetworkException) primaryFailure = error
                    false
                }
            } ?: throw (primaryFailure ?: RiffetNetworkException(L10n.uiText("connection.pairingTimeout"), IllegalStateException("No pairing address answered")))
            AppLog.log("pair", "pairing at $base")
            return if (client == null) pair(base, payload.code, deviceInfo.deviceName, payload.name, urls - base)
            else pairLocked(base, payload.code, deviceInfo.deviceName, payload.name, urls - base, fingerprint, client)
        }
        return if (fingerprint == null) redeem(null) else withPairingClient(fingerprint, ::redeem)
    }

    private suspend fun answers(target: RiffetApi): Boolean =
        withTimeoutOrNull(REACH_TIMEOUT_MILLIS) { target.authStatus() } != null

    @Throws(Exception::class)
    suspend fun pair(
        baseUrl: String,
        code: String,
        deviceName: String,
        name: String? = null,
        alternates: List<String> = emptyList(),
    ): IssuedDevice {
        val issued = pairLocked(baseUrl, code, deviceName, name, alternates, null, null)
        // An older QR or a typed address can upgrade after the server proves it holds the record.
        try {
            withTimeoutOrNull(2 * REACH_TIMEOUT_MILLIS) { securePairings() }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Throwable) {
            // The next start tries again.
        }
        return issued
    }

    private suspend fun pairLocked(
        baseUrl: String,
        code: String,
        deviceName: String,
        name: String?,
        alternates: List<String>,
        tlsFingerprint: String?,
        client: HttpClient?,
    ): IssuedDevice =
        pairingChanges.withLock {
            val state = tokens.pairings()
            val address = baseUrl.trim().trimEnd('/')
            val target = pairingProbe(address, client)
            val origin = serverOrigin(address)
                ?: throw IllegalArgumentException(L10n.uiText("connection.invalidAddress"))
            val issued = withTimeoutOrNull(10_000) { target.pairDevice(code.trim(), deviceName) }
                ?: throw RiffetNetworkException(L10n.uiText("connection.pairingTimeout"), IllegalStateException("Device pairing timed out"))
            val previous = state.servers.firstOrNull { it.origin == origin }
            val saved = PairedCredential(
                origin = origin,
                baseUrl = address,
                token = issued.token,
                name = previous?.name ?: name?.trim()?.takeIf { it.isNotEmpty() },
                deviceId = issued.device.id,
                lastUsedAt = platformNowMillis(),
                alternates = alternates.map { it.trim().trimEnd('/') }.filter { serverOrigin(it) != origin }.distinct()
                    .ifEmpty { previous?.alternates.orEmpty() },
                tlsFingerprint = tlsFingerprint,
                certificateBound = !issued.device.certFingerprint.isNullOrBlank(),
            )
            withContext(NonCancellable) {
                val next = state.copy(activeOrigin = origin, servers = state.servers.filterNot { it.origin == origin } + saved)
                tokens.savePairings(next.encoded())
                publishBindings(next)
                next.applyRoutes()
                connect(address)
            }
            issued
        }

    /** Removes only local authorization. Other saved services and remote tasks remain untouched. */
    @Throws(Exception::class)
    suspend fun forgetServer(origin: String): Boolean = pairingChanges.withLock {
        val state = tokens.pairings()
        val wasCurrent = state.activeOrigin == origin
        val disconnect = baseUrl?.let { serverOrigin(it) == origin } ?: wasCurrent
        withContext(NonCancellable) {
            val next = state.copy(
                activeOrigin = state.activeOrigin.takeUnless { wasCurrent },
                servers = state.servers.filterNot { it.origin == origin },
            )
            tokens.savePairings(next.encoded())
            publishBindings(next)
            next.applyRoutes()
            if (baseUrl?.let(::serverOrigin) == origin) {
                api = null
                baseUrl = null
            }
        }
        disconnect
    }

    @Throws(Exception::class)
    suspend fun forget() {
        val origin = baseUrl?.let(::serverOrigin) ?: pairingChanges.withLock { tokens.pairings().activeOrigin }
        if (origin != null) forgetServer(origin)
    }

    fun close() {
        background.cancel()
        if (transport.isInitialized()) http.close()
    }
}

/**
 * All of [urls] asked at once (RFC 8305's racing, by address rather than by IP): a concrete address
 * is preferred over a `.local` name, then the given order. The first proof is held for
 * [PREFERENCE_GRACE_MILLIS] so a preferred address still being answered can take its place; an
 * address the network drops costs one timeout in total, not one each.
 */
internal suspend fun firstProven(urls: List<String>, prove: suspend (String) -> Boolean): String? {
    if (urls.isEmpty()) return null
    val ordered = urls.sortedBy { if (isMdnsHost(it)) 1 else 0 }
    return coroutineScope {
        val proofs = ordered.map { url -> async { prove(url) } }
        suspend fun awaitAny(indices: List<Int>) = select<Unit> { indices.forEach { proofs[it].onAwait { } } }
        suspend fun proven(): Int? = proofs.indices.firstOrNull { proofs[it].isCompleted && proofs[it].await() }
        try {
            // Until the first proof, or until every address has failed.
            var best = proven()
            while (best == null) {
                val waiting = proofs.indices.filter { !proofs[it].isCompleted }
                if (waiting.isEmpty()) return@coroutineScope proven()?.let { ordered[it] }
                awaitAny(waiting)
                best = proven()
            }
            // A preferred address still being answered gets a moment to take its place.
            withTimeoutOrNull(PREFERENCE_GRACE_MILLIS) {
                while (true) {
                    val waiting = (0 until best!!).filter { !proofs[it].isCompleted }
                    if (waiting.isEmpty()) break
                    awaitAny(waiting)
                    best = proven()
                }
            }
            ordered[best!!]
        } finally {
            proofs.forEach { it.cancel() }
        }
    }
}

private fun isMdnsHost(url: String): Boolean =
    runCatching { Url(url.trim()).host.trimEnd('.').endsWith(".local", ignoreCase = true) }.getOrDefault(false)

/**
 * `scheme://host:port` of [url], lower-cased and with the default port spelled out, or null when it
 * is not an absolute http(s) or ws(s) URL. A WebSocket URL has the origin of its HTTP counterpart.
 */
fun serverOrigin(url: String): String? {
    // Ktor resolves a URL without a scheme against `http://localhost`; that is not an origin.
    if ("://" !in url) return null
    val parsed = runCatching { Url(url.trim()) }.getOrNull() ?: return null
    val scheme = when (parsed.protocol.name.lowercase()) {
        "http", "ws" -> "http"
        "https", "wss" -> "https"
        else -> return null
    }
    val host = parsed.host.lowercase().takeIf { it.isNotEmpty() } ?: return null
    val port = parsed.specifiedPort.takeIf { it > 0 } ?: if (scheme == "https") 443 else 80
    return "$scheme://$host:$port"
}

/**
 * The origin the stored token may be sent to, or null when no token is stored. A token stored before
 * origins were recorded belongs to the server stored with it; it is bound to that server here, once.
 */
suspend fun DeviceTokenStore.boundOrigin(): String? {
    loadPairings()?.let { return PairedServices.decode(it).activeOrigin }
    val token = load()?.takeIf { it.isNotEmpty() } ?: return null
    return loadOrigin() ?: bindToStoredServer(token)
}

/** The stored token when [url] has the origin it was issued by, and null for any other URL. */
suspend fun DeviceTokenStore.tokenFor(url: String): String? {
    val requestedOrigin = serverOrigin(url) ?: return null
    loadPairings()?.let { raw ->
        return PairedServices.decode(raw).servers.firstOrNull { it.origin == requestedOrigin }?.token
    }
    val token = load()?.takeIf { it.isNotEmpty() } ?: return null
    val origin = loadOrigin() ?: bindToStoredServer(token) ?: return null
    return token.takeIf { serverOrigin(url) == origin }
}

private suspend fun DeviceTokenStore.bindToStoredServer(token: String): String? {
    val origin = loadServer()?.let(::serverOrigin) ?: return null
    // Recording the binding is an optimisation; the origin is right whether or not it was persisted.
    try {
        save(token, origin)
    } catch (cancellation: CancellationException) {
        throw cancellation
    } catch (failure: Exception) {
        AppLog.log("auth", "token bind failed ${failure::class.simpleName}")
    }
    return origin
}
