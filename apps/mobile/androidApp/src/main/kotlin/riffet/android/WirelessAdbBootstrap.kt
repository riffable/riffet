package riffet.android

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import riffet.mobile.t2.wireless.AdbCommand
import riffet.mobile.t2.wireless.AdbCrypto
import riffet.mobile.t2.wireless.AdbIdentity
import riffet.mobile.t2.wireless.AdbPacket
import riffet.mobile.t2.wireless.AdbPairingProtocol
import riffet.mobile.t2.wireless.Spake25519
import riffet.mobile.t2.wireless.T2BootstrapCommands
import riffet.mobile.t2.wireless.T2DaemonReady
import riffet.mobile.t2.wireless.T2LocalClient
import riffet.mobile.t2.wireless.WirelessAdbEndpoint
import riffet.mobile.t2.wireless.WirelessAdbMdns
import riffet.mobile.t2.wireless.WirelessT2Phase
import riffet.shared.AppLanguages
import riffet.shared.AppLog
import riffet.shared.LocalWirelessT2Status
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.DataInputStream
import java.io.File
import java.net.InetSocketAddress
import java.net.Socket
import java.security.SecureRandom
import javax.net.ssl.SSLSocket

internal data class WirelessAdbSnapshot(
    val phase: WirelessT2Phase = WirelessT2Phase.IDLE,
    val paired: Boolean = false,
    val pairingEndpoint: WirelessAdbEndpoint? = null,
    val connectEndpoint: WirelessAdbEndpoint? = null,
    val daemon: T2DaemonReady? = null,
    val detail: String? = null,
    val lastStage: String? = null,
    val lastRawError: String? = null,
) {
    fun toUiStatus(): LocalWirelessT2Status = LocalWirelessT2Status(
        phase = phase.name,
        paired = paired,
        pairingPort = pairingEndpoint?.port,
        connectPort = connectEndpoint?.port,
        displayId = daemon?.displayId,
        detail = detail,
    )
}

/**
 * Untethered on-device Wireless Debugging pairing, mTLS bootstrapper, and local T2 daemon host
 * (docs/DEVICES.md §4, docs/MOBILE-PLUGINS.md).
 *
 * Full untethered flow on Android 11+:
 * 1. Owner taps "Open Developer options" in Riffet -> [beginPairingWatch] keeps [NsdManager]
 *    listening in the background and posts [WirelessPairingNotifier] with an inline `RemoteInput`
 *    action as soon as `_adb-tls-pairing._tcp` appears.
 * 2. Owner enters the 6-digit code in the notification shade (without leaving Android's pairing
 *    dialog) or in Riffet's Wireless debugging page -> [pairWithCode] completes TLS 1.3 +
 *    `adb-label\0` EKM + SPAKE25519 + AES-128-GCM `PeerInfo(ADB_RSA_PUB_KEY)` pairing.
 * 3. [bootstrapLocalDaemon] connects to `127.0.0.1:<connectPort>` using our persisted RSA-2048
 *    mTLS client certificate, stages APK asset `riffet-t2.dex` over 4 KiB `A_WRTE` chunks, starts
 *    `riffet.t2.T2Daemon`, and holds an authenticated [T2LocalClient] for [VirtualScreenPlugin].
 */
internal object WirelessAdbBootstrap {
    private const val TAG = "t2-wireless"
    private const val PREFS_NAME = "riffet_wireless_t2"
    private const val KEY_PAIRED = "paired"
    private const val KEY_LAST_CONNECT_PORT = "last_connect_port"
    private const val ASSET_DEX_NAME = "riffet-t2.dex"

    private val _state = MutableStateFlow(WirelessAdbSnapshot())
    val state: StateFlow<WirelessAdbSnapshot> = _state.asStateFlow()

    @Volatile
    private var appContext: Context? = null
    private var nsdManager: NsdManager? = null
    private var pairingListener: NsdManager.DiscoveryListener? = null
    private var connectListener: NsdManager.DiscoveryListener? = null
    @Volatile
    private var pairingWatchActive: Boolean = false
    @Volatile
    private var daemonSocket: Socket? = null
    @Volatile
    private var client: T2LocalClient? = null
    @Volatile
    private var cachedIdentity: AdbIdentity? = null

    fun initialize(context: Context) {
        val ctx = context.applicationContext
        appContext = ctx
        val prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val paired = prefs.getBoolean(KEY_PAIRED, false)
        val lastPort = prefs.getInt(KEY_LAST_CONNECT_PORT, 0).takeIf { it in 1..65535 }
        updateState {
            copy(
                paired = paired,
                connectEndpoint = connectEndpoint ?: lastPort?.let {
                    WirelessAdbEndpoint("127.0.0.1", it, "last-connect", "connect")
                },
            )
        }
    }

    fun activeClient(): T2LocalClient? = client?.takeIf { it.isOpen }

    fun uiStatus(): LocalWirelessT2Status = _state.value.toUiStatus()

    private fun updateState(transform: WirelessAdbSnapshot.() -> WirelessAdbSnapshot) {
        _state.value = _state.value.transform()
        runCatching { RiffetDevice.platform.refresh() }
    }

    private fun requireIdentity(context: Context): AdbIdentity {
        cachedIdentity?.let { return it }
        val dir = File(context.applicationContext.filesDir, "wireless-adb")
        return AdbCrypto.loadOrCreate(dir).also { cachedIdentity = it }
    }

    private fun markPaired(context: Context, paired: Boolean) {
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit().putBoolean(KEY_PAIRED, paired).apply()
        updateState { copy(paired = paired) }
    }

    private fun saveConnectPort(context: Context, port: Int) {
        if (port !in 1..65535) return
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit().putInt(KEY_LAST_CONNECT_PORT, port).apply()
    }

    fun stopDaemon() {
        runCatching { client?.close() }
        client = null
        runCatching { daemonSocket?.close() }
        daemonSocket = null
        updateState { copy(phase = WirelessT2Phase.IDLE, daemon = null, detail = null) }
    }

    /** Clears local paired state so the owner can re-pair with a fresh 6-digit code. */
    fun resetPairing(context: Context) {
        stopDaemon()
        markPaired(context, false)
        updateState { copy(phase = WirelessT2Phase.IDLE, pairingEndpoint = null, detail = null) }
    }

    /**
     * Starts persistent mDNS discovery + posts the Shizuku-style pairing notification so the owner
     * can type the 6-digit code from the notification shade while Android's pairing dialog is open.
     */
    fun beginPairingWatch(context: Context) {
        val ctx = context.applicationContext
        appContext = ctx
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            updateState { copy(phase = WirelessT2Phase.FAILED, detail = str(ctx, riffet.shared.R.string.host_wireless_err_android11)) }
            return
        }
        pairingWatchActive = true
        startDiscovery(ctx)
        val existingPort = _state.value.pairingEndpoint?.port
        if (existingPort != null) {
            WirelessPairingNotifier.showReadyToReply(ctx, existingPort)
        } else {
            WirelessPairingNotifier.showWaiting(ctx)
        }
    }

    fun startDiscovery(context: Context) {
        val ctx = context.applicationContext
        appContext = ctx
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            updateState { copy(phase = WirelessT2Phase.FAILED, detail = str(ctx, riffet.shared.R.string.host_wireless_err_android11)) }
            return
        }
        stopDiscoveryInternal()
        val mgr = ctx.getSystemService(NsdManager::class.java) ?: return
        nsdManager = mgr
        if (_state.value.phase != WirelessT2Phase.READY) {
            updateState { copy(phase = WirelessT2Phase.DISCOVERING, detail = null) }
        }

        pairingListener = makeListener(mgr, "pairing") { ep ->
            updateState {
                copy(
                    pairingEndpoint = ep,
                    phase = if (phase == WirelessT2Phase.READY) phase else WirelessT2Phase.NEEDS_PAIRING,
                )
            }
            if (pairingWatchActive && !_state.value.paired) {
                WirelessPairingNotifier.showReadyToReply(ctx, ep.port)
            }
        }
        connectListener = makeListener(mgr, "connect") { ep ->
            saveConnectPort(ctx, ep.port)
            updateState { copy(connectEndpoint = ep) }
        }
        runCatching { mgr.discoverServices(WirelessAdbMdns.PAIRING_SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, pairingListener) }
        runCatching { mgr.discoverServices(WirelessAdbMdns.CONNECT_SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, connectListener) }
    }

    /** Called when the Wireless debugging page leaves the screen; keeps discovery alive while pairing notification is active. */
    fun stopDiscovery() {
        if (pairingWatchActive && !_state.value.paired) return
        stopDiscoveryInternal()
    }

    private fun stopDiscoveryInternal() {
        val mgr = nsdManager ?: return
        pairingListener?.let { runCatching { mgr.stopServiceDiscovery(it) } }
        connectListener?.let { runCatching { mgr.stopServiceDiscovery(it) } }
        pairingListener = null
        connectListener = null
    }

    /**
     * Pairs this device's persistent RSA-2048 ADB identity with Android's loopback Wireless
     * Debugging pairing service (`127.0.0.1:<port>`) using the 6-digit code shown in Developer
     * Options -> Wireless debugging -> Pair device with pairing code.
     */
    suspend fun pairWithCode(
        context: Context,
        port: Int,
        pairingCode: String,
    ): Result<String> = withContext(Dispatchers.IO) {
        val ctx = context.applicationContext
        appContext = ctx
        runCatching {
            require(Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) { str(ctx, riffet.shared.R.string.host_wireless_err_android11) }
            require(port in 1..65535) { str(ctx, riffet.shared.R.string.host_wireless_err_bad_code) }
            require(T2BootstrapCommands.isValidPairingCode(pairingCode)) { str(ctx, riffet.shared.R.string.host_wireless_err_bad_code) }
            updateState { copy(phase = WirelessT2Phase.PAIRING, detail = null) }

            val identity = requireIdentity(ctx)
            val sslCtx = AdbCrypto.createMtlsSslContext(identity)
            val raw = Socket()
            raw.connect(InetSocketAddress("127.0.0.1", port), 5_000)
            raw.soTimeout = 10_000
            val tls = sslCtx.socketFactory.createSocket(raw, "127.0.0.1", port, true) as SSLSocket
            tls.use { sock ->
                sock.enabledProtocols = sock.supportedProtocols.filter { it == "TLSv1.3" }.toTypedArray()
                    .ifEmpty { sock.enabledProtocols }
                sock.startHandshake()
                val ekm = exportTlsKeyingMaterial(sock, Spake25519.TLS_EXPORTER_LABEL, Spake25519.TLS_EXPORTER_LENGTH)
                val input = DataInputStream(BufferedInputStream(sock.inputStream))
                val output = BufferedOutputStream(sock.outputStream)
                val peer = AdbPairingProtocol.pairAsClient(
                    input = input,
                    output = output,
                    pairingCode = pairingCode.trim(),
                    exportedKeyingMaterial = ekm,
                    adbPublicKeyLine = identity.adbPublicKeyLine,
                )
                pairingWatchActive = false
                markPaired(ctx, true)
                updateState { copy(phase = WirelessT2Phase.IDLE, pairingEndpoint = null, detail = null) }
                AppLog.log(TAG, "wireless ADB paired with peer=${peer.text.take(40)}")
                peer.text
            }
        }.fold(
            onSuccess = { Result.success(it) },
            onFailure = { err ->
                AppLog.log(TAG, "wireless ADB pairing failed: ${err::class.simpleName}: ${err.message}")
                val friendly = friendlyError(ctx, err, isPairing = true)
                updateState { copy(phase = WirelessT2Phase.FAILED, detail = friendly) }
                Result.failure(IllegalStateException(friendly))
            },
        )
    }

    /**
     * Connects to the locally discovered (or caller-provided) Wireless Debugging connect port on
     * `127.0.0.1`, authenticates with our paired mTLS client certificate, deploys bundled
     * `riffet-t2.dex` if needed, starts `riffet.t2.T2Daemon`, and opens [T2LocalClient].
     */
    suspend fun bootstrapLocalDaemon(
        context: Context? = appContext,
        port: Int? = null,
        dexPath: String = T2BootstrapCommands.REMOTE_DEX_PATH,
        width: Int = 1080,
        height: Int = 2400,
        dpi: Int = 420,
    ): Result<T2DaemonReady> = withContext(Dispatchers.IO) {
        val ctx = context?.applicationContext ?: return@withContext Result.failure(IllegalStateException("Not initialized"))
        appContext = ctx
        val cachedPort = port ?: _state.value.connectEndpoint?.port

        val first = bootstrapOnce(ctx, port, dexPath, width, height, dpi)
        if (first.isSuccess) return@withContext first

        // ColorOS 16 (and stock Android) restarts adbd on a fresh connect port when Wireless
        // Debugging is toggled, leaving the cached port refusing ECONNREFUSED. Clear the stale
        // endpoint, run one mDNS probe, and retry the whole bootstrap once on a different port.
        val firstFailure = first.exceptionOrNull()
        if (cachedPort != null && isConnectionRefused(firstFailure)) {
            AppLog.log(TAG, "cached connect port $cachedPort refused; clearing stale endpoint and rediscovering")
            updateState { copy(connectEndpoint = null) }
            val freshPort = discoverConnectPortOnce(ctx)
            if (freshPort != null && freshPort != cachedPort) {
                AppLog.log(TAG, "discovered fresh connect port $freshPort; retrying T2 bootstrap")
                saveConnectPort(ctx, freshPort)
                return@withContext bootstrapOnce(ctx, freshPort, dexPath, width, height, dpi)
            }
        }
        first
    }

    private suspend fun bootstrapOnce(
        ctx: Context,
        port: Int?,
        dexPath: String,
        width: Int,
        height: Int,
        dpi: Int,
    ): Result<T2DaemonReady> {
        var stage = "init"
        return runCatching {
            activeClient()?.let { existing ->
                if (runCatching { existing.request("ping") }.isSuccess) {
                    return@runCatching existing.ready
                }
                stopDaemon()
            }

            stage = "discover-port"
            var connectPort = port ?: _state.value.connectEndpoint?.port
            if (connectPort == null) {
                connectPort = discoverConnectPortOnce(ctx) ?: throw NoServiceException()
            }
            require(connectPort in 1..65535) { str(ctx, riffet.shared.R.string.host_wireless_err_no_service) }

            updateState { copy(phase = WirelessT2Phase.CONNECTING, detail = null, lastStage = null, lastRawError = null) }
            val identity = requireIdentity(ctx)
            val tokenBytes = ByteArray(16).also { SecureRandom().nextBytes(it) }
            val token = tokenBytes.joinToString("") { "%02x".format(it) }

            stage = "tcp-connect:$connectPort"
            val rawSocket = Socket()
            try {
                rawSocket.connect(InetSocketAddress("127.0.0.1", connectPort), 3_000)
            } catch (connectErr: Throwable) {
                runCatching { rawSocket.close() }
                // Stale cached-port recovery (clear endpoint + mDNS rediscovery + full retry) is
                // handled by bootstrapLocalDaemon so the stale endpoint is cleared first.
                throw connectErr
            }
            saveConnectPort(ctx, connectPort)
            rawSocket.soTimeout = 15_000
            var activeSocket: Socket = rawSocket

            try {
                var input = DataInputStream(BufferedInputStream(activeSocket.getInputStream()))
                var output = BufferedOutputStream(activeSocket.getOutputStream())

                fun send(pkt: AdbPacket) {
                    output.write(pkt.encode())
                    output.flush()
                }

                fun recv(): AdbPacket {
                    val hdr = ByteArray(AdbCommand.HEADER_BYTES)
                    input.readFully(hdr)
                    val parsed = AdbPacket.decodeHeader(hdr)
                    val payload = ByteArray(parsed.dataLength)
                    if (parsed.dataLength > 0) input.readFully(payload)
                    return AdbPacket(parsed.command, parsed.arg0, parsed.arg1, payload)
                }

                // ADB multiplexes streams on one transport; ignore trailing CLSE/OKAY from closed streams.
                fun recvFor(streamLocalId: Int): AdbPacket {
                    repeat(64) {
                        val pkt = recv()
                        if (pkt.arg1 == streamLocalId) return pkt
                    }
                    error("Timed out waiting for ADB packet on stream $streamLocalId")
                }

                // 1. Send CNXN and upgrade via STLS (mTLS with our paired client certificate).
                stage = "adb-cnxn"
                send(AdbPacket.cnxn())
                var reply = recv()
                if (reply.command == AdbCommand.A_STLS) {
                    stage = "adb-stls-handshake"
                    send(AdbPacket.stls())
                    val sslCtx = AdbCrypto.createMtlsSslContext(identity)
                    val tls = sslCtx.socketFactory.createSocket(rawSocket, "127.0.0.1", connectPort, true) as SSLSocket
                    tls.startHandshake()
                    activeSocket = tls
                    input = DataInputStream(BufferedInputStream(tls.getInputStream()))
                    output = BufferedOutputStream(tls.getOutputStream())
                    stage = "adb-post-stls-cnxn"
                    reply = recv()
                }
                if (reply.command != AdbCommand.A_CNXN) {
                    throw UnpairedCertException("cmd=0x${reply.command.toString(16)}")
                }
                markPaired(ctx, true)

                // 2. Copy APK-bundled `riffet-t2.dex` via app external files dir (readable by shell UID 2000)
                //    into `/data/local/tmp/riffet-t2.dex` with chmod 444 (Android 14+ read-only dex policy).
                stage = "stage-dex"
                updateState { copy(phase = WirelessT2Phase.BOOTSTRAPPING_DAEMON, detail = null) }
                val dexBytes = runCatching { ctx.assets.open(ASSET_DEX_NAME).use { it.readBytes() } }.getOrNull()
                if (dexBytes != null && dexBytes.isNotEmpty()) {
                    deployDexViaExternalFiles(ctx, dexBytes, dexPath, ::send, ::recvFor)
                }

                // 3. Open `shell:CLASSPATH=... app_process / riffet.t2.T2Daemon ...`
                stage = "spawn-daemon"
                val shellDest = T2BootstrapCommands.launchShellCommand(dexPath, token, width, height, dpi)
                val localId = 3
                send(AdbPacket.open(localId, shellDest))
                val opened = recvFor(localId)
                check(opened.command == AdbCommand.A_OKAY) { "ADB shell stream refused (cmd=0x${opened.command.toString(16)})" }
                val remoteId = opened.arg0

                // 4. Read stdout until RIFFET_T2_READY arrives, then authenticate T2LocalClient.
                stage = "wait-ready"
                val sb = StringBuilder()
                repeat(96) {
                    val pkt = recvFor(localId)
                    if (pkt.command == AdbCommand.A_WRTE) {
                        send(AdbPacket.okay(localId, remoteId))
                        sb.append(pkt.payload.decodeToString())
                        for (line in sb.toString().lineSequence()) {
                            val ready = T2BootstrapCommands.parseReadyLine(line)
                            if (ready != null) {
                                stage = "t2-local-connect:${ready.port}"
                                val localClient = T2LocalClient.connect(ready, token)
                                runCatching { client?.close() }
                                runCatching { daemonSocket?.close() }
                                daemonSocket = activeSocket
                                client = localClient
                                WirelessPairingNotifier.cancel(ctx)
                                updateState {
                                    copy(
                                        phase = WirelessT2Phase.READY,
                                        daemon = ready,
                                        connectEndpoint = WirelessAdbEndpoint("127.0.0.1", connectPort, "connect", "connect"),
                                        detail = null,
                                        lastStage = "ready",
                                        lastRawError = null,
                                    )
                                }
                                AppLog.log(TAG, "wireless T2 ready displayId=${ready.displayId} port=${ready.port}")
                                return@runCatching ready
                            }
                        }
                    } else if (pkt.command == AdbCommand.A_CLSE) {
                        error("T2 daemon exited before ready: ${sb.toString().take(300)}")
                    }
                }
                error("Timed out waiting for RIFFET_T2_READY: ${sb.toString().take(300)}")
            } catch (e: Throwable) {
                runCatching { activeSocket.close() }
                throw e
            }
        }.fold(
            onSuccess = { Result.success(it) },
            onFailure = { err ->
                val rawErr = "${err::class.simpleName}: ${err.message}"
                AppLog.log(TAG, "wireless T2 bootstrap failed at $stage: $rawErr")
                if (isCertRejected(err)) {
                    markPaired(ctx, false)
                }
                val friendly = friendlyError(ctx, err, isPairing = false, stage = stage)
                updateState { copy(phase = WirelessT2Phase.FAILED, detail = friendly, lastStage = stage, lastRawError = rawErr.take(240)) }
                Result.failure(BootstrapAttemptFailure(err, friendly))
            },
        )
    }

    private class BootstrapAttemptFailure(
        raw: Throwable,
        friendlyMessage: String,
    ) : IllegalStateException(friendlyMessage, raw)

    /** True when a bootstrap failure is a refused connection (cached adbd port rotated away). */
    private fun isConnectionRefused(err: Throwable?): Boolean {
        var cur: Throwable? = err
        while (cur != null) {
            if (cur is java.net.ConnectException) return true
            val msg = cur.message.orEmpty()
            if (msg.contains("ECONNREFUSED")) return true
            cur = cur.cause
        }
        return false
    }

    private class NoServiceException : RuntimeException()
    private class UnpairedCertException(msg: String) : RuntimeException(msg)

    private fun isCertRejected(err: Throwable): Boolean {
        if (err is UnpairedCertException) return true
        val msg = err.message.orEmpty()
        return "CERTIFICATE_REQUIRED" in msg || "BAD_CERTIFICATE" in msg || "UNKNOWN_CA" in msg || "rejected certificate" in msg
    }

    private fun friendlyError(ctx: Context, err: Throwable, isPairing: Boolean, stage: String = ""): String {
        val msg = err.message.orEmpty()
        return when {
            err is NoServiceException -> str(ctx, riffet.shared.R.string.host_wireless_err_no_service)
            isCertRejected(err) -> str(ctx, riffet.shared.R.string.host_wireless_err_unpaired)
            isPairing && (err is javax.crypto.AEADBadTagException || "Tag mismatch" in msg || "BAD_DECRYPT" in msg || "EOF" in msg || "closed" in msg || "refused" in msg || "timed out" in msg) ->
                str(ctx, riffet.shared.R.string.host_wireless_err_bad_code)
            stage.startsWith("tcp-connect") && (err is java.net.ConnectException || err is java.net.SocketTimeoutException || "ECONNREFUSED" in msg) ->
                str(ctx, riffet.shared.R.string.host_wireless_err_unreachable)
            else -> str(ctx, riffet.shared.R.string.host_wireless_err_failed)
        }
    }

    private fun str(ctx: Context, resId: Int): String = AppLanguages.localize(ctx).getString(resId)

    /**
     * Stages APK-bundled `riffet-t2.dex` via the app's own external files directory (which `shell`
     * UID 2000 can read directly) and copies it read-only (`chmod 444`) into `/data/local/tmp/`,
     * avoiding PTY canonical-line buffering limits on ADB `shell:` v1 streams and satisfying
     * Android 14+ safer dynamic code loading (`DexClassLoader` rejects writable dex files).
     */
    private fun deployDexViaExternalFiles(
        ctx: Context,
        dexBytes: ByteArray,
        dexPath: String,
        send: (AdbPacket) -> Unit,
        recvFor: (Int) -> AdbPacket,
    ) {
        val extDir = ctx.getExternalFilesDir(null) ?: error("External files dir unavailable")
        val staged = File(extDir, ASSET_DEX_NAME)
        if (!staged.isFile || staged.length() != dexBytes.size.toLong()) {
            staged.writeBytes(dexBytes)
        }
        val srcPath = "/sdcard/Android/data/${ctx.packageName}/files/$ASSET_DEX_NAME"
        val out = runShortShell(
            localId = 1,
            dest = "shell:cp $srcPath $dexPath.tmp && chmod 444 $dexPath.tmp && mv -f $dexPath.tmp $dexPath && echo RIFFET_DEX_OK",
            send = send,
            recvFor = recvFor,
        )
        check("RIFFET_DEX_OK" in out) { "Failed to stage riffet-t2.dex from $srcPath: ${out.take(200)}" }
    }

    private fun runShortShell(
        localId: Int,
        dest: String,
        send: (AdbPacket) -> Unit,
        recvFor: (Int) -> AdbPacket,
    ): String {
        send(AdbPacket.open(localId, dest))
        val ok = recvFor(localId)
        if (ok.command != AdbCommand.A_OKAY) return ""
        val remoteId = ok.arg0
        val out = StringBuilder()
        for (i in 0 until 64) {
            val pkt = recvFor(localId)
            when (pkt.command) {
                AdbCommand.A_WRTE -> {
                    send(AdbPacket.okay(localId, remoteId))
                    out.append(pkt.payload.decodeToString())
                }
                AdbCommand.A_CLSE -> {
                    send(AdbPacket.clse(localId, remoteId))
                    return out.toString()
                }
            }
        }
        return out.toString()
    }

    private fun exportTlsKeyingMaterial(socket: SSLSocket, label: String, length: Int): ByteArray {
        val classes = listOf("android.net.ssl.SSLSockets", "com.android.org.conscrypt.Conscrypt")
        for (clsName in classes) {
            val result = runCatching {
                val cls = Class.forName(clsName)
                val method = cls.getMethod(
                    "exportKeyingMaterial",
                    SSLSocket::class.java,
                    String::class.java,
                    ByteArray::class.java,
                    Int::class.javaPrimitiveType,
                )
                method.invoke(null, socket, label, null, length) as? ByteArray
            }.getOrNull()
            if (result != null && result.size == length) return result
        }
        error("TLS exportKeyingMaterial is unavailable on this Android build")
    }

    /** Runs a bounded one-shot mDNS probe for `_adb-tls-connect._tcp` to pick up rotated ports. */
    private suspend fun discoverConnectPortOnce(context: Context, timeoutMs: Long = 3_000L): Int? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null
        val mgr = context.applicationContext.getSystemService(NsdManager::class.java) ?: return null
        val found = CompletableDeferred<Int>()
        val listener = makeListener(mgr, "connect") { ep ->
            saveConnectPort(context, ep.port)
            updateState { copy(connectEndpoint = ep) }
            found.complete(ep.port)
        }
        return try {
            runCatching {
                mgr.discoverServices(WirelessAdbMdns.CONNECT_SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
            }.onFailure { return null }
            withTimeoutOrNull(timeoutMs) { found.await() }
        } finally {
            runCatching { mgr.stopServiceDiscovery(listener) }
        }
    }

    @Suppress("DEPRECATION")
    private fun makeListener(
        mgr: NsdManager,
        kind: String,
        onFound: (WirelessAdbEndpoint) -> Unit,
    ): NsdManager.DiscoveryListener = object : NsdManager.DiscoveryListener {
        override fun onDiscoveryStarted(regType: String) = Unit
        override fun onDiscoveryStopped(serviceType: String) = Unit
        override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) = Unit
        override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) = Unit
        override fun onServiceLost(service: NsdServiceInfo) = Unit
        override fun onServiceFound(service: NsdServiceInfo) {
            mgr.resolveService(service, object : NsdManager.ResolveListener {
                override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) = Unit
                override fun onServiceResolved(info: NsdServiceInfo) {
                    val host = info.host?.hostAddress ?: return
                    val port = info.port
                    if (port in 1..65535) {
                        onFound(WirelessAdbEndpoint(host = host, port = port, serviceName = info.serviceName, kind = kind))
                    }
                }
            })
        }
    }
}

internal suspend fun ensureT2Client(
    context: Context,
    width: Int = 1080,
    height: Int = 2400,
    dpi: Int = 420,
): Result<T2LocalClient> {
    WirelessAdbBootstrap.activeClient()?.let { return Result.success(it) }
    val snap = WirelessAdbBootstrap.state.value
    if (!snap.paired && snap.connectEndpoint == null) {
        return Result.failure(IllegalStateException("Pair Wireless Debugging in Riffet Settings first"))
    }
    val started = WirelessAdbBootstrap.bootstrapLocalDaemon(
        context = context,
        port = snap.connectEndpoint?.port,
        width = width,
        height = height,
        dpi = dpi,
    )
    if (started.isFailure) return Result.failure(started.exceptionOrNull()!!)
    val client = WirelessAdbBootstrap.activeClient()
        ?: return Result.failure(IllegalStateException("T2 daemon did not open local client"))
    return Result.success(client)
}
