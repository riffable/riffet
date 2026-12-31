import Foundation

// Enabled only when the RiffetWg XCFramework is staged and the build passes
// RIFFET_WG_SWIFT_FLAGS=-DRIFFET_WG_ENABLED together with RIFFET_WG_LDFLAGS=-lriffet_wg
// (see project.yml). The explicit flag — rather than canImport alone — keeps a build with the
// headers present but the library unlinked from failing at link time.
#if RIFFET_WG_ENABLED
#if canImport(RiffetWgC)
import RiffetWgC

/// Outcome of starting the userspace WireGuard + smoltcp loopback proxy.
public enum RiffetWgStartResult {
    case started(handle: UInt64, port: Int)
    case failed(reason: String)
}

/// The tunnel settings a provider builds for the engine. Field names match the engine's JSON
/// config (`crates/riffet-wg/src/config.rs`), which the Android `WgTunnelConfig` also produces.
public struct RiffetWgTunnelConfig: Encodable {
    public var privateKey: String
    public var peerPublicKey: String
    public var presharedKey: String?
    public var endpointHost: String
    public var endpointPort: Int
    /// `"udp"` or `"tcp"` (4-byte little-endian length framing).
    public var `protocol`: String?
    /// Server protocol mode: 1 = TCP-framed, 2 = UDP. Takes precedence when set.
    public var protocolMode: Int32?
    public var mtu: Int32?
    public var dns: [String]
    public var allowedCidrs: [String]
    public var addresses: [String]
    /// Vendor Noise handshake identifier; nil for standard WireGuard.
    public var handshakeIdentifier: String?
    public var persistentKeepalive: Int?

    enum CodingKeys: String, CodingKey {
        case privateKey, peerPublicKey, presharedKey, endpointHost, endpointPort
        case `protocol`
        case protocolMode, mtu, dns, allowedCidrs, addresses, handshakeIdentifier, persistentKeepalive
    }

    /// The JSON the engine's `riffet_wg_start` takes.
    public func jsonString() throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        return String(decoding: try encoder.encode(self), as: UTF8.self)
    }
}

/// Events the engine reports for one running session.
public struct RiffetWgEvents {
    /// The session's transport ended unexpectedly (not by `stop()`). The loopback port is closed.
    public var onDown: (UInt64, String) -> Void = { _, _ in }
    /// The session completed its first handshake, so the tunnel can first carry traffic. The
    /// loopback port accepts connections before this.
    public var onUp: (UInt64) -> Void = { _ in }
    /// One line of the engine's own log: what it sent and received, and what it refused. The
    /// engine's log otherwise goes to stderr, which a device cannot show; a channel that keeps a
    /// record of its own takes the lines through this.
    public var onLog: (String) -> Void = { _ in }

    public init(onDown: @escaping (UInt64, String) -> Void = { _, _ in },
                onUp: @escaping (UInt64) -> Void = { _ in },
                onLog: @escaping (String) -> Void = { _ in }) {
        self.onDown = onDown
        self.onUp = onUp
        self.onLog = onLog
    }
}

/// Thin Swift wrapper over the neutral `RiffetWgC` C ABI (`crates/riffet-wg`).
///
/// This is the Apple data-plane seam for pluggable network channels: a provider builds the same
/// JSON config as the Android `WgTunnelConfig` and calls `start(json:)`. The engine is linked only
/// when `bin/wg/RiffetWg.xcframework` is staged and `RIFFET_WG_LDFLAGS=-lriffet_wg` is passed;
/// without it the whole type compiles out and the app behaves as before.
///
/// Riffet runs at most one session per process, and the engine's callbacks are process-wide: an
/// event goes to the session whose handle it names.
public final class RiffetWgProxy {
    public static var version: String {
        String(cString: riffet_wg_version())
    }

    /// Session handle; 0 while stopped.
    public private(set) var handle: UInt64 = 0
    private var events = RiffetWgEvents()

    /// Strong: the callbacks must reach the owner even when only the C side still refers to it.
    private static var active: RiffetWgProxy?

    public init() {}

    deinit {
        // Only the native session is stopped while the object is being released. Writing a
        // stored property from here ended the app with an overlapping-access fault whenever a
        // session was released as the next one started, so nothing else is touched. The callbacks
        // may stay registered: each asks `active` for its owner, and the owner stopped here has
        // either withdrawn them already or is no longer `active`.
        stopNativeSession()
    }

    /// Starts a session from its JSON config. Returns its handle and the loopback proxy port.
    public func start(json: String, events: RiffetWgEvents = RiffetWgEvents()) -> RiffetWgStartResult {
        stop()
        self.events = events
        RiffetWgProxy.active = self
        Self.registerLogRelay()
        let context = UnsafeMutableRawPointer(Unmanaged.passUnretained(self).toOpaque())
        riffet_wg_set_down_callback({ handle, reason, _ in
            let text = reason.map { String(cString: $0) } ?? "unknown"
            RiffetWgProxy.active?.events.onDown(handle, text)
        }, context)
        riffet_wg_set_up_callback({ handle, _ in
            RiffetWgProxy.active?.events.onUp(handle)
        }, context)

        let nativeHandle = json.withCString { riffet_wg_start($0) }
        guard nativeHandle != 0 else {
            withdrawCallbacks()
            return .failed(reason: "native_start_rejected")
        }
        let port = Int(riffet_wg_port(nativeHandle))
        guard port > 0 else {
            riffet_wg_stop(nativeHandle)
            withdrawCallbacks()
            return .failed(reason: "native_proxy_port_invalid")
        }
        handle = nativeHandle
        return .started(handle: nativeHandle, port: port)
    }

    /// Stops the session. The owner calls this; while the object is being released only the native
    /// part is stopped, see `deinit`.
    public func stop() {
        withdrawCallbacks()
        stopNativeSession()
    }

    /// Hands the engine's log lines to the session that is running, when a channel asked for them.
    ///
    /// Registered once: the engine's callback is process-wide, and a line is passed on through
    /// `active`, so it reaches whichever session is current. Nothing is kept and nothing is
    /// printed: the line is the engine's own, and it names no credential.
    private static let logRelay: riffet_wg_log_callback = { severity, text, _ in
        guard let text else { return }
        let line = String(cString: text)
        guard !line.isEmpty else { return }
        let marked = severity == 0 ? line : (severity == 1 ? "警告 " : "错误 ") + line
        RiffetWgProxy.active?.events.onLog(marked)
    }

    private static func registerLogRelay() {
        // Registered on every start, not once: `stop` withdraws the engine's callbacks, and the
        // session that follows has to put the relay back.
        riffet_wg_set_log_callback(logRelay, nil)
    }

    /// Withdraws the callbacks when this session is the one they report for.
    private func withdrawCallbacks() {
        let current = RiffetWgProxy.active
        guard let current, current === self else { return }
        RiffetWgProxy.active = nil
        riffet_wg_set_down_callback(nil, nil)
        riffet_wg_set_up_callback(nil, nil)
        riffet_wg_set_log_callback(nil, nil)
    }

    /// Stops the native session. Writes no stored property other than the handle it clears.
    private func stopNativeSession() {
        let current = handle
        handle = 0
        if current != 0 {
            riffet_wg_stop(current)
        }
    }
}
#endif // canImport(RiffetWgC)
#endif // RIFFET_WG_ENABLED
