import Foundation
import RiffetKit

/// Routes the app's own requests through a local proxy.
///
/// The seam an in-app network channel uses to hand its loopback proxy to the app: every HTTP
/// client the app creates afterwards sends its requests there, until the proxy is cleared. Clients
/// only read the setting when they are made, so the installed server's connection is rebuilt on a
/// change, which closes the clients that still use the previous route.
enum RiffetAppProxyBridge {
    /// Routes every request of the app through `host:port`.
    static func install(host: String, port: Int32) {
        AppleNetworkProxy.shared.install(descriptor: AppleNetworkProxy.Descriptor(host: host, port: port))
    }

    /// Connects directly again.
    static func clear() {
        AppleNetworkProxy.shared.install(descriptor: nil)
    }

    /// The address of the server the app is connected to, or nil before one is installed. It is
    /// read by an in-app network channel to check that its tunnel carries the app's requests.
    static func serverAddress() -> String? {
        AppModel.shared.host.connection?.baseUrl
    }

    /// Call once at launch: keeps the installed server's clients on the current route.
    static func observeChanges() {
        AppleNetworkProxy.shared.onChange {
            DispatchQueue.main.async { AppModel.shared.host.rebuildConnectionForProxyChange() }
        }
    }
}
