import SwiftUI
import RiffetKit

/// Paired servers, pairing another one, and the devices this server has authorised.
struct ConnectionSettingsView: View {
    let workbench: Workbench?
    @Environment(AppModel.self) private var model
    @State private var pairing = false
    @State private var pairingTarget: PairedServer?
    var body: some View {
        Group {
            if let workbench {
                DevicesView(workbench: workbench, connectionSections: AnyView(serverSections))
                    .id(ObjectIdentifier(workbench))
            } else {
                RiffetList { serverSections }
            }
        }
        .navigationTitle(String(localized: "服务器与设备", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
        .task { await model.refreshPairedServers() }
        .sheet(isPresented: $pairing) {
            NavigationStack {
                PairingView(model: model, initialServer: pairingTarget, initialAddress: pairingTarget == nil ? "" : nil).toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("取消") { pairing = false }.disabled(model.connectionBusy)
                    }
                }
            }.interactiveDismissDisabled(model.connectionBusy)
        }
    }

    private var serverSections: some View {
        Group {
            // Vendor-neutral network channels (e.g. private Feilian). Empty in default builds.
            NetworkChannelsSection()
            PairedServersSection(model: model, onAdd: { pairingTarget = nil; pairing = true }) { server in
                pairingTarget = server
                pairing = true
            }
            if let workbench {
                LinkedServersSection(workbench: workbench)
            }
            if let error = model.error { RiffetNotice.section(.error, error) }
        }
    }
}

private extension View {
    /// Forgetting a paired server: named in the question, confirmed before anything is deleted.
    func forgetServerDialog(_ model: AppModel, target: Binding<PairedServer?>) -> some View {
        confirmationDialog(target.wrappedValue.map { String(localized: "忘记「\($0.displayName)」？", bundle: .riffet) } ?? "",
                           isPresented: Binding(get: { target.wrappedValue != nil }, set: { if !$0 { target.wrappedValue = nil } }),
                           titleVisibility: .visible) {
            Button("忘记", role: .destructive) {
                if let server = target.wrappedValue { Task { await model.forgetServer(server) } }
                target.wrappedValue = nil
            }
        } message: { Text("仅删除本机配对凭据，再次连接需重新配对。") }
    }

    func renameServerSheet(_ model: AppModel, target: Binding<PairedServer?>) -> some View {
        modifier(RenameServerAlert(model: model, target: target))
    }
}

/// One text field for a paired server's name; empty shows its address.
private struct RenameServerAlert: ViewModifier {
    let model: AppModel
    @Binding var target: PairedServer?
    @State private var draft = ""

    private var trimmed: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var isValid: Bool { model.host.isValidServerName(name: trimmed) }

    func body(content: Content) -> some View {
        content
            .onChange(of: target?.origin, initial: true) { _, _ in draft = target?.name ?? "" }
            .alert(String(localized: "重命名服务器", bundle: .riffet),
                   isPresented: Binding(get: { target != nil }, set: { if !$0 { target = nil } })) {
                TextField(String(localized: "名称", bundle: .riffet), text: $draft)
                Button("取消", role: .cancel) {}
                Button("保存") {
                    guard let server = target, trimmed != (server.name ?? "") else { return }
                    Task { _ = await model.renameServer(server, name: trimmed) }
                }.disabled(!isValid)
            } message: {
                Text(isValid ? String(localized: "仅保存在这台设备，留空显示地址", bundle: .riffet) : String(localized: "名称需为单行，最多 64 个字符", bundle: .riffet))
            }
    }
}

/// Shared by settings and the signed-out entry so a saved server stays reachable without an active one.
/// A directory of servers: a row opens the server's page; the same actions sit in its menu and swipe.
/// On the connection page (`connects`) the reader came to connect, so a row connects at once instead.
struct PairedServersSection: View {
    let model: AppModel
    var connects = false
    var onAdd: (() -> Void)? = nil
    let onPair: (PairedServer) -> Void
    @Environment(\.palette) private var palette
    @State private var forgetting: PairedServer?
    @State private var renaming: PairedServer?

    private var servers: [PairedServer] {
        model.pairedServers.sorted {
            if model.isCurrent($0) != model.isCurrent($1) { return model.isCurrent($0) }
            return $0.lastUsedAt > $1.lastUsedAt
        }
    }

    var body: some View {
        Section {
            ForEach(servers, id: \.origin) { server in
                Group {
                    if connects {
                        // A server whose pairing has expired cannot be switched to; its row pairs it again.
                        Button {
                            if model.serverFailures[server.origin] == String(localized: "需重新配对", bundle: .riffet) { onPair(server) }
                            else { Task { await model.switchServer(server) } }
                        } label: { row(server).contentShape(Rectangle()) }
                            .buttonStyle(.plain)
                    } else {
                        NavigationLink { ServerDetailView(model: model, origin: server.origin, onPair: onPair) } label: { row(server) }
                    }
                }
                    .disabled(model.connectionBusy)
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        Button("忘记服务器", systemImage: "trash", role: .destructive) { forgetting = server }
                        Button("重命名", systemImage: "pencil") { renaming = server }.tint(palette.fg3)
                    }
                    .swipeActions(edge: .leading) {
                        if !model.isCurrent(server) {
                            Button("切换", systemImage: "arrow.left.arrow.right") { Task { await model.switchServer(server) } }.tint(palette.accent)
                        }
                    }
                    .contextMenu {
                        if !model.isCurrent(server) {
                            Button("切换到此服务器", systemImage: "arrow.left.arrow.right") { Task { await model.switchServer(server) } }
                        }
                        Button("重命名", systemImage: "pencil") { renaming = server }
                        Button("重新配对", systemImage: "qrcode.viewfinder") { onPair(server) }
                        Button("忘记服务器", systemImage: "trash", role: .destructive) { forgetting = server }
                    }
            }
            if let onAdd {
                RiffetActionRow(verbatim: String(localized: "配对新服务器", bundle: .riffet), enabled: !model.connectionBusy, action: onAdd)
            }
        } header: { RiffetSectionTitle(String(localized: "已配对服务器", bundle: .riffet)) } footer: { Text("仅保存在这台设备") }
        .forgetServerDialog(model, target: $forgetting)
        .renameServerSheet(model, target: $renaming)
    }

    private func row(_ server: PairedServer) -> some View {
        HStack(spacing: RiffetMetrics.groupGap) {
            SettingsIcon(symbol: "server.rack")
            VStack(alignment: .leading, spacing: 4) {
                Text(model.pairedServerName(server)).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
                Text(server.baseUrl).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
            }
            Spacer(minLength: 0)
            if model.switchingOrigin == server.origin { ProgressView() }
            else if model.isCurrent(server) { Text("当前", bundle: .riffet).riffetFont(.body).foregroundStyle(palette.fg3) }
            else if let failure = model.serverFailures[server.origin] { Text(failure).riffetFont(.caption).foregroundStyle(palette.fg3) }
        }
        .frame(minHeight: RiffetMetrics.rowMinHeight)
        .accessibilityElement(children: .combine)
    }
}

/// One paired server: its address and every action on it.
private struct ServerDetailView: View {
    let model: AppModel
    let origin: String
    let onPair: (PairedServer) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var forgetting: PairedServer?
    @State private var renaming: PairedServer?

    private var server: PairedServer? { model.pairedServers.first { $0.origin == origin } }

    var body: some View {
        RiffetForm {
            if let server {
                Section { RiffetValueRow(label: String(localized: "地址", bundle: .riffet), value: server.baseUrl) }
                Section {
                    if !model.isCurrent(server) {
                        RiffetActionRow(verbatim: String(localized: "切换到此服务器", bundle: .riffet)) { Task { await model.switchServer(server) } }
                    }
                    RiffetActionRow(verbatim: String(localized: "重命名", bundle: .riffet)) { renaming = server }
                    RiffetActionRow(verbatim: String(localized: "重新配对", bundle: .riffet)) { onPair(server); dismiss() }
                }
                Section {
                    RiffetActionRow(verbatim: String(localized: "忘记服务器", bundle: .riffet), destructive: true) { forgetting = server }
                }
                RiffetNotice.section(.error, model.error)
            }
        }
        .disabled(model.connectionBusy)
        .navigationTitle(server.map { model.pairedServerName($0) } ?? "").navigationBarTitleDisplayMode(.inline)
        .onChange(of: server == nil) { _, gone in if gone { dismiss() } }
        .forgetServerDialog(model, target: $forgetting)
        .renameServerSheet(model, target: $renaming)
    }
}

extension AppModel {
    func pairedServerName(_ server: PairedServer) -> String {
        if isCurrent(server), let workbench, let name = HomeServersKt.selfServerName(list: workbench.list) { return name }
        return server.displayName
    }
}

extension Workbench {
    var linkedServers: [ServerInfo] { list.servers.filter { !$0.isSelf } }

    func linkedServerOnline(_ server: ServerInfo) -> Bool {
        ToolGroups.shared.isServerOnline(server: server, linkedStatus: list.linkedStatus)
    }

    func linkedServerStatus(_ server: ServerInfo) -> String {
        if !linkedServerOnline(server) { return String(localized: "离线", bundle: .riffet) }
        if !server.compatible { return String(localized: "版本不兼容", bundle: .riffet) }
        if list.linkedStatusOf(serverId: server.id) == .loading { return String(localized: "同步中", bundle: .riffet) }
        if !server.outbound { return String(localized: "未允许本机操作", bundle: .riffet) }
        return String(localized: "在线", bundle: .riffet)
    }
}

private struct LinkedServersSection: View {
    let workbench: Workbench
    @Environment(\.palette) private var palette

    var body: some View {
        let servers = workbench.linkedServers
        if !servers.isEmpty {
            Section {
                ForEach(servers, id: \.id) { server in
                    HStack(spacing: RiffetMetrics.groupGap) {
                        SettingsIcon(symbol: "link")
                        VStack(alignment: .leading, spacing: RiffetMetrics.terminalInset / 2) {
                            Text(server.name).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
                            if let note = server.note ?? server.alias, !note.isEmpty, note != server.name {
                                Text(note).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
                            }
                        }
                        Spacer(minLength: 0)
                        Text(workbench.linkedServerStatus(server))
                            .riffetFont(.caption).foregroundStyle(palette.fg3)
                    }
                    .accessibilityElement(children: .combine)
                }
            } header: { RiffetSectionTitle(String(localized: "互联服务器", bundle: .riffet)) }
        }
    }
}
