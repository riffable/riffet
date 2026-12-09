import SwiftUI
import RiffetKit

/// The devices this server has authorised, and whether the assistant may change this phone's look.
struct DevicesView: View {
    let workbench: Workbench
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var devices: [PublicDevice] = []
    @State private var currentID: String?
    @State private var loaded = false
    @State private var target: PublicDevice?
    @State private var removingOlder = false
    @State private var showOlder = false
    @State private var busy = false
    @State private var error: String?
    @State private var appearanceAllowed = false
    @State private var savingAppearance = false

    /// Unseen this long, a record is folded away: usually one left behind by re-pairing.
    private static let idleInterval: TimeInterval = 7 * 24 * 60 * 60

    var body: some View {
        let now = Date()
        let recent = devices.filter { !isIdle($0, now) }
        let older = devices.filter { isIdle($0, now) }
        // Two records under one name are told apart by when each was paired.
        let names = Dictionary(grouping: devices, by: \.name).filter { $0.value.count > 1 }.keys
        RiffetList {
            Section {
                Toggle(isOn: Binding(get: { appearanceAllowed }, set: { enabled in
                    Task { await setAppearanceAllowed(enabled) }
                })) {
                    Text(String(localized: "允许助理修改本机 Riffet 外观", bundle: .riffet))
                }.tint(palette.primary)
                .disabled(savingAppearance || currentID == nil)
            } footer: {
                Text(String(localized: "仅在 Riffet 连接此服务器并在前台时生效。", bundle: .riffet))
            }
            RiffetNotice.section(.error, error, actionTitle: String(localized: "重新读取", bundle: .riffet)) { Task { await load() } }
            if !recent.isEmpty {
                Section { ForEach(recent, id: \.id) { row($0, pairedDate: names.contains($0.name)) } }
            }
            if !older.isEmpty {
                Section {
                    Button { withAnimation(RiffetMotion.unlessReduced(RiffetMotion.spatial, reduceMotion)) { showOlder.toggle() } } label: {
                        HStack {
                            Text("较早的设备 · \(older.count)").riffetFont(.body).foregroundStyle(palette.fg)
                            Spacer(minLength: 8)
                            Image(systemName: "chevron.right").riffetFont(.caption, weight: .semibold).foregroundStyle(palette.fg3)
                                .rotationEffect(.degrees(showOlder ? 90 : 0))
                        }.contentShape(Rectangle())
                    }.buttonStyle(.plain)
                    if showOlder { ForEach(older, id: \.id) { row($0, pairedDate: names.contains($0.name)) } }
                }
            }
        }
        .overlay {
            if loaded && devices.isEmpty && error == nil { ContentUnavailableView("没有已配对的设备", systemImage: "iphone.slash") }
        }
        .navigationTitle(String(localized: "已授权设备", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if !older.isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { removingOlder = true } label: { Image(systemName: "trash") }
                        .disabled(busy).accessibilityLabel("移除较早的设备")
                }
            }
        }
        .task { await load(); await readAppearancePermission() }
        .refreshable { await load() }
        .confirmationDialog(target.map { String(localized: "撤销「\($0.name)」的授权？", bundle: .riffet) } ?? "", isPresented: Binding(get: { target != nil }, set: { if !$0 { target = nil } }), titleVisibility: .visible) {
            Button("撤销授权", role: .destructive) {
                if let target { Task { await revoke([target.id]) } }
                target = nil
            }
        } message: {
            if target?.id == currentID { Text("这台设备会退出登录，需要重新配对") }
        }
        .confirmationDialog("移除 \(older.count) 台设备？", isPresented: $removingOlder, titleVisibility: .visible) {
            Button("移除", role: .destructive) { Task { await revoke(older.map(\.id)) } }
        } message: { Text("移除后需要重新配对") }
    }

    private func row(_ device: PublicDevice, pairedDate: Bool) -> some View {
        HStack(spacing: 12) {
            Image(systemName: icon(device)).riffetFont(.barTitle, weight: .regular).foregroundStyle(palette.fg2).frame(width: 22)
            VStack(alignment: .leading, spacing: 2) {
                Text(device.name).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
                HStack(spacing: 6) {
                    if device.online { Circle().fill(palette.success).frame(width: 7, height: 7) }
                    Text(subtitle(device, pairedDate: pairedDate)).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(2)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, RiffetMetrics.floatingGap / 2)
        .swipeActions(edge: .trailing) { Button("撤销", role: .destructive) { target = device }.disabled(busy) }
        .contextMenu { Button("撤销", role: .destructive) { target = device } }
    }

    private func icon(_ device: PublicDevice) -> String {
        switch device.platform {
        case "ios", "android": "iphone"
        case "mac": "laptopcomputer"
        default: "globe"
        }
    }

    private func readAppearancePermission() async {
        guard let api = workbench.api else { return }
        appearanceAllowed = (try? await workbench.host.appearanceAllowed(api: api))?.boolValue ?? false
    }

    private func setAppearanceAllowed(_ enabled: Bool) async {
        guard !savingAppearance, AppModel.shared.workbench === workbench, let api = workbench.api else { return }
        savingAppearance = true
        defer { savingAppearance = false }
        do { appearanceAllowed = try await workbench.host.setAppearanceAllowed(api: api, enabled: enabled).boolValue }
        catch { self.error = error.riffetMessage }
    }

    private func subtitle(_ device: PublicDevice, pairedDate: Bool) -> String {
        var parts: [String] = []
        if device.id == currentID { parts.append(String(localized: "本机", bundle: .riffet)) }
        if device.online { parts.append(String(localized: "在线", bundle: .riffet)) }
        else if let seen = device.lastSeenAt.flatMap(Self.date) {
            parts.append(String(localized: "最后在线 \(Self.relativeText(seen))", bundle: .riffet))
        }
        let platform = switch device.platform {
        case "ios": "iOS"
        case "android": "Android"
        case "mac": "Mac"
        default: ""
        }
        let app = [platform, device.appVersion ?? ""].filter { !$0.isEmpty }.joined(separator: " ")
        if !app.isEmpty { parts.append(app) }
        if pairedDate, let created = Self.date(device.createdAt) {
            parts.append(String(localized: "配对于 \(created.formatted(.dateTime.month(.defaultDigits).day().locale(AppLocalization.shared.locale)))", bundle: .riffet))
        }
        return parts.joined(separator: " · ")
    }

    private func isIdle(_ device: PublicDevice, _ now: Date) -> Bool {
        guard device.id != currentID, !device.online,
              let seen = Self.date(device.lastSeenAt ?? device.createdAt) else { return false }
        return now.timeIntervalSince(seen) > Self.idleInterval
    }

    private static let relative: RelativeDateTimeFormatter = {
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .full
        formatter.dateTimeStyle = .named
        return formatter
    }()

    private static func relativeText(_ date: Date) -> String {
        relative.locale = AppLocalization.shared.locale
        let now = Date()
        // A server clock a moment ahead still reads as "now", not "in 0 seconds".
        return relative.localizedString(for: min(date, now), relativeTo: now)
    }

    private static func date(_ value: String) -> Date? { ServerTime.date(value) }

    /// Online first, then the most recently seen.
    private static func presence(_ a: PublicDevice, _ b: PublicDevice) -> Bool {
        if a.online != b.online { return a.online }
        return (a.lastSeenAt ?? "") > (b.lastSeenAt ?? "")
    }

    private func load() async {
        do {
            devices = (try await workbench.api?.devices() ?? []).sorted(by: Self.presence)
            // The device token is `wkn_<id>_<secret>`; only the id is read, and nothing is kept of the rest.
            let header = try? await workbench.host.authorizationFor(url: workbench.baseURL.absoluteString)
            currentID = header?.split(separator: "_", maxSplits: 2).dropFirst().first.map(String.init)
            error = nil
        } catch is CancellationError {} catch { self.error = error.riffetMessage }
        loaded = true
    }

    private func revoke(_ ids: [String]) async {
        busy = true
        defer { busy = false }
        do {
            for id in ids { try await workbench.api?.revokeDevice(id: id) }
            error = nil
        } catch is CancellationError {} catch { self.error = error.riffetMessage }
        await load()
        workbench.refresh()
    }
}
