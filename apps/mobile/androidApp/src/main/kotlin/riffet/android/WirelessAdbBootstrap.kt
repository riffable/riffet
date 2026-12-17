package riffet.android

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import riffet.mobile.t2.wireless.AdbCommand
import riffet.mobile.t2.wireless.AdbPacket
import riffet.mobile.t2.wireless.T2BootstrapCommands
import riffet.mobile.t2.wireless.T2DaemonReady
import riffet.mobile.t2.wireless.WirelessAdbEndpoint
import riffet.mobile.t2.wireless.WirelessAdbMdns
import riffet.mobile.t2.wireless.WirelessT2Phase
import riffet.shared.AppLog
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.DataInputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.security.SecureRandom
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager
import java.security.cert.X509Certificate

internal data class WirelessAdbSnapshot(
    val phase: WirelessT2Phase = WirelessT2Phase.IDLE,
    val pairingEndpoint: WirelessAdbEndpoint? = null,
    val connectEndpoint: WirelessAdbEndpoint? = null,
    val daemon: T2DaemonReady? = null,
    val detail: String? = null,
)

/**
 * Untethered on-device Wireless Debugging discovery & T2 VirtualDisplay daemon bootstrapper
 * (docs/DEVICES.md §4). Discovers the device's own `_adb-tls-pairing._tcp` and
 * `_adb-tls-connect._tcp` mDNS services via [NsdManager] and opens a loopback ADB TLS shell
 * stream to start `riffet.t2.T2Daemon` without a USB cable.
 */
internal object WirelessAdbBootstrap {
    private const val TAG = "t2-wireless"
    private val _state = MutableStateFlow(WirelessAdbSnapshot())
    val state: StateFlow<WirelessAdbSnapshot> = _state.asStateFlow()

    private var nsdManager: NsdManager? = null
    private var pairingListener: NsdManager.DiscoveryListener? = null
    private var connectListener: NsdManager.DiscoveryListener? = null
    @Volatile
    private var daemonSocket: Socket? = null

    fun stopDaemon() {
        runCatching { daemonSocket?.close() }
        daemonSocket = null
        _state.value = _state.value.copy(phase = WirelessT2Phase.IDLE, daemon = null)
    }

    fun startDiscovery(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            _state.value = _state.value.copy(phase = WirelessT2Phase.FAILED, detail = "Wireless Debugging requires Android 11+")
            return
        }
        stopDiscovery()
        val mgr = context.applicationContext.getSystemService(NsdManager::class.java) ?: return
        nsdManager = mgr
        _state.value = _state.value.copy(phase = WirelessT2Phase.DISCOVERING, detail = null)

        pairingListener = makeListener(mgr, "pairing") { ep ->
            _state.value = _state.value.copy(pairingEndpoint = ep, phase = WirelessT2Phase.NEEDS_PAIRING)
        }
        connectListener = makeListener(mgr, "connect") { ep ->
            _state.value = _state.value.copy(connectEndpoint = ep)
        }
        runCatching { mgr.discoverServices(WirelessAdbMdns.PAIRING_SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, pairingListener) }
        runCatching { mgr.discoverServices(WirelessAdbMdns.CONNECT_SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, connectListener) }
    }

    fun stopDiscovery() {
        val mgr = nsdManager ?: return
        pairingListener?.let { runCatching { mgr.stopServiceDiscovery(it) } }
        connectListener?.let { runCatching { mgr.stopServiceDiscovery(it) } }
        pairingListener = null
        connectListener = null
    }

    /**
     * Connects to a locally discovered or user-specified Wireless Debugging connect port on
     * `127.0.0.1`, upgrades via `STLS` (TLS 1.3), opens a `shell:` stream launching `riffet-t2.dex`,
     * and returns the parsed [T2DaemonReady] + ephemeral auth token.
     */
    suspend fun bootstrapLocalDaemon(
        port: Int,
        dexPath: String = T2BootstrapCommands.REMOTE_DEX_PATH,
        width: Int = 1080,
        height: Int = 2340,
        dpi: Int = 420,
    ): Result<Pair<T2DaemonReady, String>> = withContext(Dispatchers.IO) {
        runCatching {
            _state.value = _state.value.copy(phase = WirelessT2Phase.CONNECTING, detail = null)
            val tokenBytes = ByteArray(16).also { SecureRandom().nextBytes(it) }
            val token = tokenBytes.joinToString("") { "%02x".format(it) }
            val shellDest = T2BootstrapCommands.launchShellCommand(dexPath, token, width, height, dpi)

            val rawSocket = Socket()
            rawSocket.connect(InetSocketAddress("127.0.0.1", port), 5_000)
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

                // 1. Send CNXN and handle Android 11+ STLS upgrade to TLS 1.3 if requested.
                send(AdbPacket.cnxn())
                var reply = recv()
                if (reply.command == AdbCommand.A_STLS) {
                    send(AdbPacket.stls())
                    val sslCtx = SSLContext.getInstance("TLSv1.3").apply {
                        // Localhost loopback adbd uses an ephemeral self-signed pairing certificate.
                        val trustLocal = arrayOf<TrustManager>(object : X509TrustManager {
                            override fun checkClientTrusted(c: Array<X509Certificate>, a: String) = Unit
                            override fun checkServerTrusted(c: Array<X509Certificate>, a: String) = Unit
                            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
                        })
                        init(null, trustLocal, SecureRandom())
                    }
                    val tls = sslCtx.socketFactory.createSocket(rawSocket, "127.0.0.1", port, true) as SSLSocket
                    tls.startHandshake()
                    activeSocket = tls
                    input = DataInputStream(BufferedInputStream(tls.getInputStream()))
                    output = BufferedOutputStream(tls.getOutputStream())
                    reply = recv()
                }
                check(reply.command == AdbCommand.A_CNXN) {
                    "Wireless ADB requires pairing first (received command=0x${reply.command.toString(16)})"
                }

                // 2. Open `shell:CLASSPATH=... app_process / riffet.t2.T2Daemon ...`
                _state.value = _state.value.copy(phase = WirelessT2Phase.BOOTSTRAPPING_DAEMON)
                val localId = 1
                send(AdbPacket.open(localId, shellDest))
                val opened = recv()
                check(opened.command == AdbCommand.A_OKAY) { "ADB shell stream refused" }
                val remoteId = opened.arg0

                // 3. Read stream output until RIFFET_T2_READY arrives.
                val sb = StringBuilder()
                repeat(64) {
                    val pkt = recv()
                    if (pkt.command == AdbCommand.A_WRTE) {
                        send(AdbPacket.okay(localId, remoteId))
                        sb.append(pkt.payload.decodeToString())
                        for (line in sb.toString().lineSequence()) {
                            val ready = T2BootstrapCommands.parseReadyLine(line)
                            if (ready != null) {
                                runCatching { daemonSocket?.close() }
                                daemonSocket = activeSocket
                                _state.value = _state.value.copy(phase = WirelessT2Phase.READY, daemon = ready, detail = null)
                                AppLog.log(TAG, "T2 daemon ready on virtual displayId=${ready.displayId} port=${ready.port}")
                                return@runCatching ready to token
                            }
                        }
                    } else if (pkt.command == AdbCommand.A_CLSE) {
                        error("T2 daemon exited before ready: ${sb.toString().take(300)}")
                    }
                }
                error("Timed out waiting for RIFFET_T2_READY")
            } catch (e: Throwable) {
                runCatching { activeSocket.close() }
                throw e
            }
        }.onFailure { err ->
            _state.value = _state.value.copy(phase = WirelessT2Phase.FAILED, detail = err.message)
            AppLog.log(TAG, "wireless T2 bootstrap failed: ${err.message}")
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
