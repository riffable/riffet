import SwiftUI
import RiffetKit

struct LinkSavedServerSheet: View {
    let peer: SavedServer
    let onLinked: () -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var localInbound = false
    @State private var peerInbound = true
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        SheetScaffold(
            Text("与 \(peer.title) 互联"),
            detail: peer.detail.map { Text(verbatim: $0) },
            width: .confirm,
            surface: .grouped,
            primary: SheetAction("建立互联") { Task { await link() } },
            busy: busy,
            content: {
                Form {
                    Section {
                        SettingsRow(String(localized: "允许本机操作 \(peer.title)")) {
                            Toggle("允许本机操作 \(peer.title)", isOn: $peerInbound)
                                .labelsHidden()
                                .toggleStyle(.riffetSwitch)
                        }
                        SettingsRow(String(localized: "允许 \(peer.title) 操作本机")) {
                            Toggle("允许 \(peer.title) 操作本机", isOn: $localInbound)
                                .labelsHidden()
                                .toggleStyle(.riffetSwitch)
                        }
                    }
                    .disabled(busy)
                    SettingsErrorText(message: error)
                }
                .riffetForm()
            },
            leading: {
                if busy { Spinner(size: .small) }
            }
        )
        .interactiveDismissDisabled(busy)
    }

    private func link() async {
        guard !busy else { return }
        busy = true
        error = nil
        defer { busy = false }
        await model.server.refresh()
        guard let local = model.server.state.running else {
            error = String(localized: "请先启动本机服务器")
            return
        }
        do {
            func join() async throws -> LinkSavedServerResult {
                try await model.host.linkSavedServer(localUrl: SavedServer.base(of: local.baseURL), peerUrl: peer.base,
                                                     localInbound: localInbound, peerInbound: peerInbound)
            }
            var result = try await join()
            if result == .localPairingRequired {
                try await LocalPairing.pair(baseURL: local.baseURL, stateDirectory: model.server.stateDirectory,
                                            deviceName: model.deviceName, host: model.host)
                result = try await join()
            }
            switch result {
            case .localPairingRequired:
                error = String(localized: "本机设备配对未生效")
                return
            case .peerUnverified:
                error = String(localized: "无法验证对端身份，请检查连接和配对。")
                return
            case .linked:
                break
            }
            if let workbench = model.workbench, workbench.local, workbench.baseURL == local.baseURL {
                workbench.listStore.refreshServers()
            }
            dismiss()
            onLinked()
        } catch {
            self.error = error.riffetMessage
        }
    }
}
