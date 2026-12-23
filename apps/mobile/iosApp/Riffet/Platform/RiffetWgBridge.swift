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

/// Thin Swift wrapper over the neutral `RiffetWgC` C ABI (`crates/riffet-wg`).
///
/// This is the Apple data-plane seam for pluggable network channels: a provider builds the same
/// JSON config as the Android `WgTunnelConfig` and calls `start(json:)`. The engine is linked only
/// when `bin/wg/RiffetWg.xcframework` is staged and `RIFFET_WG_LDFLAGS=-lriffet_wg` is passed;
/// without it the whole type compiles out and the app behaves as before.
public final class RiffetWgProxy {
    public static var version: String {
        String(cString: riffet_wg_version())
    }

    private var handle: UInt64 = 0
    private var downHandler: ((UInt64, String) -> Void)?

    public init() {}

    deinit {
        stop()
    }

    /// Starts a session from a JSON config. Returns a non-zero handle and the loopback port.
    public func start(json: String, onDown: ((UInt64, String) -> Void)? = nil) -> RiffetWgStartResult {
        stop()
        downHandler = onDown
        // The C callback is process-wide; route it to this instance's handler.
        RiffetWgProxy.active = self
        riffet_wg_set_down_callback({ handle, reason, _ in
            let text = reason.map { String(cString: $0) } ?? "unknown"
            RiffetWgProxy.active?.downHandler?(handle, text)
        }, nil)

        let nativeHandle = json.withCString { riffet_wg_start($0) }
        guard nativeHandle != 0 else {
            return .failed(reason: "native_start_rejected")
        }
        let port = Int(riffet_wg_port(nativeHandle))
        guard port > 0 else {
            riffet_wg_stop(nativeHandle)
            return .failed(reason: "native_proxy_port_invalid")
        }
        handle = nativeHandle
        return .started(handle: nativeHandle, port: port)
    }

    public func stop() {
        let current = handle
        handle = 0
        guard current != 0 else { return }
        riffet_wg_stop(current)
        if RiffetWgProxy.active === self {
            riffet_wg_set_down_callback(nil, nil)
            RiffetWgProxy.active = nil
        }
        downHandler = nil
    }

    private static weak var active: RiffetWgProxy?
}
#endif // canImport(RiffetWgC)
#endif // RIFFET_WG_ENABLED
