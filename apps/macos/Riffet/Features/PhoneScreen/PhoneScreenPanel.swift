import SwiftUI
import RiffetKit

// Native macOS side panel for `riffet.mobile-virtual-screen/panel` (Web reference:
// `plugins/riffet/mobile-virtual-screen/web/VirtualScreenPanel.tsx`). Renders the paired Android
// phone's main screen or background virtual display with normalized 0...999 touch control.

struct PhoneScreenPanel: View {
    let workbench: Workbench
    let project: Project
    @Environment(\.palette) private var palette

    var body: some View {
        if let session = workbench.selected, session.projectId == project.id {
            PhoneScreenContent(workbench: workbench, session: session).id(session.id)
        } else {
            VStack(spacing: Space.sm) {
                Image(icon: "iphone")
                    .font(RiffetFont.pageTitle)
                    .foregroundStyle(palette.fg4)
                    .accessibilityHidden(true)
                Text("选择会话以查看手机屏幕")
                    .font(RiffetFont.label)
                    .foregroundStyle(palette.fg3)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding(Space.xl)
        }
    }
}

private enum PhoneScreenPopover: Equatable {
    case text
    case app
}

private struct PhoneScreenContent: View {
    let workbench: Workbench
    let session: Session

    @State private var live: PhoneScreenLive
    @State private var devices: [PublicDevice] = []
    @State private var devicesLoaded = false
    @State private var bindingDevice = false
    @State private var popover: PhoneScreenPopover?

    @Environment(\.inspectorPanelVisible) private var visible
    @Environment(\.palette) private var palette

    init(workbench: Workbench, session: Session) {
        self.workbench = workbench
        self.session = session
        _live = State(initialValue: PhoneScreenLive(sessionId: session.id))
    }

    private static let devicePrefix = "device:"

    private var boundDeviceIds: [String] {
        (session.toolGroups ?? [])
            .filter { $0.hasPrefix(Self.devicePrefix) }
            .map { String($0.dropFirst(Self.devicePrefix.count)) }
    }

    private var androidDevices: [PublicDevice] {
        devices.filter {
            $0.platform == "android" && (($0.online && $0.allowControl) || boundDeviceIds.contains($0.id))
        }
    }

    private var onlineAndroidDevices: [PublicDevice] {
        devices.filter { $0.platform == "android" && $0.online && $0.allowControl }
    }

    private var activeDevice: PublicDevice? {
        if let statusId = live.status?.deviceId, !statusId.isEmpty,
           let matched = devices.first(where: { $0.id == statusId }) {
            return matched
        }
        return devices.first { $0.platform == "android" && boundDeviceIds.contains($0.id) }
    }

    private var hasBoundAndroid: Bool {
        if let statusId = live.status?.deviceId, !statusId.isEmpty { return true }
        return devices.contains { $0.platform == "android" && boundDeviceIds.contains($0.id) }
            || !boundDeviceIds.isEmpty
    }

    private var modeBinding: Binding<PhoneScreenTarget> {
        Binding(
            get: { live.target },
            set: { next in
                popover = nil
                live.switchMode(next)
            }
        )
    }

    var body: some View {
        VStack(spacing: 0) {
            topBar
            PanelRule()
            stage
            if let popover {
                PanelRule()
                popoverSlot(popover)
            }
            PanelRule()
            bottomBar
            if let notice = activeNotice {
                PanelRule()
                noticeBar(notice, isError: live.errorMessage != nil || live.revoked)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(palette.bg)
        // Stream only while the panel tab is on screen.
        .task(id: visible) {
            guard visible else { return }
            await loadDevices()
            await live.run()
        }
        .onChange(of: popover) { _, next in
            if next == .app { live.requestApps() }
        }
        .onChange(of: live.target) { _, next in
            if next == .virtual && !live.isLive { live.requestApps() }
        }
        .onChange(of: live.isLive) { _, isLive in
            if live.target == .virtual && !isLive { live.requestApps() }
        }
    }

    // MARK: Top bar

    private var topBar: some View {
        HStack(spacing: Space.xs) {
            SegmentedTrack(selection: modeBinding, fontSize: RiffetTextSize.xs.size, inset: Space.sm) {
                Text("主屏").tag(PhoneScreenTarget.main)
                Text("副屏").tag(PhoneScreenTarget.virtual)
            }
            .accessibilityLabel("屏幕模式")

            statusDot

            if !androidDevices.isEmpty {
                NativeMenuButton(entries: deviceMenuEntries) {
                    ChipLabel(
                        text: activeDevice?.name ?? String(localized: "选择设备"),
                        symbol: "iphone",
                        essential: true
                    )
                }
                .buttonStyle(ChipButtonStyle(active: activeDevice != nil))
                .disabled(bindingDevice)
            }

            transportBadge

            Spacer(minLength: 0)

            if live.isLive && live.frameReady && !live.linkDown, let latency = live.latency {
                Text(verbatim: "\(latency.totalMs) ms")
                    .font(RiffetFont.mono(RiffetTextSize.x2xs.size))
                    .monospacedDigit()
                    .foregroundStyle(latencyColor(latency.totalMs))
                    .tip(latencyTooltip(latency))
            }

            if live.target == .virtual && live.virtualRunning {
                Button { live.stopDisplay() } label: {
                    Image(icon: "stop.circle")
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.danger)
                }
                .buttonStyle(IconButtonStyle())
                .tip("停止副屏")
                .accessibilityLabel("停止副屏")
            }

            Button {
                Task {
                    await loadDevices()
                    live.reconnect()
                }
            } label: {
                Image(icon: "arrow.clockwise").font(RiffetFont.caption)
            }
            .buttonStyle(IconButtonStyle())
            .tip("重新连接")
            .accessibilityLabel("重新连接")
        }
        .padding(.horizontal, Space.sm)
        .frame(height: InspectorMetrics.headerHeight)
    }

    private var statusDot: some View {
        Circle()
            .fill(activeNotice != nil ? palette.warning : (live.isLive && live.frameReady ? palette.success : palette.fg4))
            .frame(width: Space.xs + Space.xxs, height: Space.xs + Space.xxs)
            .accessibilityHidden(true)
    }

    @ViewBuilder
    private var transportBadge: some View {
        if live.target == .main && live.mainTransport == .accessibility {
            badgeLabel(String(localized: "无障碍"), mono: false)
        } else if live.target == .virtual, let displayId = live.status?.displayId {
            badgeLabel("#\(displayId)", mono: true)
        }
    }

    private func badgeLabel(_ text: String, mono: Bool) -> some View {
        Text(verbatim: text)
            .font(mono ? RiffetFont.mono(RiffetTextSize.x2xs.size) : RiffetFont.footnote)
            .foregroundStyle(palette.fg3)
            .padding(.horizontal, Space.xs)
            .padding(.vertical, Space.xxs)
            .background(palette.bgHover, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
    }

    // MARK: Stage

    private var stage: some View {
        ZStack {
            palette.bgSubtle
            if devicesLoaded && !hasBoundAndroid && !live.isLive {
                unboundEmptyState
            } else if live.status == nil {
                if activeNotice == nil { Spinner(size: .regular) }
            } else if live.isLive {
                liveStage
            } else if live.target == .virtual {
                virtualStandbyStage
            } else {
                mainUnavailableStage
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var liveStage: some View {
        ZStack {
            PhoneScreenCanvas(
                image: live.frame,
                frameSize: live.frameSize,
                borderColor: palette.nsColor(\.line),
                backdropColor: palette.nsColor(\.bg),
                onTap: { live.tap(at: $0) },
                onDrag: { points, durationMs in live.drag(points: points, durationMs: durationMs) },
                onKey: { live.key($0) },
                onViewport: { size, scale in live.reportViewport(size: size, scale: scale) }
            )
            .padding(Space.md)
            .allowsHitTesting(live.frameReady && !live.linkDown)

            if !live.frameReady && activeNotice == nil {
                Spinner(size: .regular)
            } else if live.frameSecure {
                secureOverlay
            }
        }
    }

    private var secureOverlay: some View {
        VStack(spacing: Space.sm) {
            Text("当前画面为空或受保护")
                .font(RiffetFont.caption)
                .foregroundStyle(palette.fg)
            if live.target == .virtual {
                Button("打开应用") { popover = .app }
                    .buttonStyle(SolidButtonStyle(kind: .secondary))
            }
        }
        .padding(.horizontal, Space.md)
        .padding(.vertical, Space.sm)
        .background(palette.bgPopover, in: RoundedRectangle(cornerRadius: Radius.container, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Radius.container, style: .continuous)
                .strokeBorder(palette.lineStrong, lineWidth: 0.5)
        )
        .elevation(.pop)
    }

    private var virtualStandbyStage: some View {
        VStack(spacing: Space.md) {
            PhoneAppLauncherView(
                apps: live.apps,
                loading: live.appsLoading,
                embedded: true,
                onLaunch: { packageName in
                    live.launch(packageName: packageName)
                },
                onSettings: {
                    live.launch(packageName: PhoneScreenProtocol.settingsPackage)
                }
            )
            if let status = live.status {
                HStack(spacing: Space.xs) {
                    Circle()
                        .fill(adbColor(status.adbState))
                        .frame(width: Space.xs + Space.xxs, height: Space.xs + Space.xxs)
                        .accessibilityHidden(true)
                    Text(verbatim: adbSummary(status))
                        .font(RiffetFont.footnote)
                        .foregroundStyle(palette.fg3)
                }
            }
        }
        .frame(maxWidth: 280)
        .padding(Space.lg)
    }

    private var mainUnavailableStage: some View {
        ContentUnavailableView {
            Label("暂无主屏控制通道", icon: "iphone")
        } actions: {
            Button("切换到副屏") { live.switchMode(.virtual) }
                .buttonStyle(SolidButtonStyle(kind: .secondary))
        }
    }

    private var unboundEmptyState: some View {
        ContentUnavailableView {
            Label(
                onlineAndroidDevices.isEmpty ? LocalizedStringKey("无可用 Android 设备") : LocalizedStringKey("尚未连接手机设备"),
                icon: "iphone"
            )
        } description: {
            if onlineAndroidDevices.isEmpty {
                Text("在手机端配对并允许控制后显示")
            }
        } actions: {
            if onlineAndroidDevices.count == 1, let device = onlineAndroidDevices.first {
                Button("连接 \(device.name)") {
                    Task { await bindDevice(device) }
                }
                .buttonStyle(SolidButtonStyle(kind: .primary))
                .disabled(bindingDevice)
            } else if onlineAndroidDevices.count > 1 {
                NativeMenuButton(entries: deviceMenuEntries) {
                    Text("选择设备")
                }
                .buttonStyle(SolidButtonStyle(kind: .primary))
                .disabled(bindingDevice)
            } else {
                Button("刷新设备") {
                    Task { await loadDevices() }
                }
                .buttonStyle(SolidButtonStyle(kind: .secondary))
            }
        }
    }

    // MARK: Popover slot & Bottom control bar

    @ViewBuilder
    private func popoverSlot(_ active: PhoneScreenPopover) -> some View {
        switch active {
        case .text:
            PhoneTextInputBar(
                onSend: { live.sendText($0) },
                onClose: { popover = nil }
            )
        case .app:
            PhoneAppLauncherView(
                apps: live.apps,
                loading: live.appsLoading,
                embedded: false,
                onLaunch: { packageName in
                    live.launch(packageName: packageName)
                    popover = nil
                },
                onSettings: {
                    live.launch(packageName: PhoneScreenProtocol.settingsPackage)
                    popover = nil
                },
                onClose: { popover = nil }
            )
            .padding(.horizontal, Space.sm)
            .padding(.vertical, Space.sm)
            .background(palette.bg)
        }
    }

    private var bottomBar: some View {
        HStack(spacing: Space.xs) {
            navButton("chevron.left", label: "返回", disabled: !live.isLive) {
                live.key(PhoneScreenKeyCode.back)
            }
            navButton("circle", label: "桌面", disabled: !live.isLive) {
                live.key(PhoneScreenKeyCode.home)
            }
            navButton("square", label: "最近任务", disabled: !live.isLive) {
                live.key(PhoneScreenKeyCode.recents)
            }

            Rectangle()
                .fill(palette.line)
                .frame(width: 1, height: Space.lg)
                .padding(.horizontal, Space.xs)
                .accessibilityHidden(true)

            navButton("arrow.triangle.2.circlepath", label: "旋转", disabled: !live.isLive) {
                live.rotate()
            }

            Button {
                popover = popover == .text ? nil : .text
            } label: {
                Image(icon: "character.cursor.ibeam")
                    .font(RiffetFont.caption)
                    .environment(\.locale, .iconGlyphs)
            }
            .buttonStyle(IconButtonStyle(active: popover == .text))
            .disabled(!live.isLive)
            .tip("发送文字")
            .accessibilityLabel("发送文字")

            Button {
                popover = popover == .app ? nil : .app
            } label: {
                Image(icon: "rectangle.3.group").font(RiffetFont.caption)
            }
            .buttonStyle(IconButtonStyle(active: popover == .app))
            .disabled(!hasBoundAndroid && !live.isLive)
            .tip("打开应用")
            .accessibilityLabel("打开应用")

            NativeMenuButton(entries: hardwareMenuEntries) {
                Image(icon: "ellipsis").font(RiffetFont.caption)
            }
            .buttonStyle(IconButtonStyle())
            .tip("更多控制")
            .accessibilityLabel("更多控制")
        }
        .padding(.horizontal, Space.sm)
        .frame(maxWidth: .infinity)
        .frame(height: InspectorMetrics.headerHeight)
    }

    private func navButton(_ icon: String, label: LocalizedStringResource, disabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(icon: icon).font(RiffetFont.caption)
        }
        .buttonStyle(IconButtonStyle())
        .disabled(disabled)
        .tip(label)
        .accessibilityLabel(Text(label))
    }

    // MARK: Notice bar

    private var activeNotice: String? {
        if live.revoked { return String(localized: "手机端已撤销控制权限") }
        if let error = live.errorMessage { return error }
        if live.linkDown { return String(localized: "连接中断，正在重连") }
        return nil
    }

    private func noticeBar(_ message: String, isError: Bool) -> some View {
        HStack(spacing: Space.sm) {
            Image(icon: "xmark.octagon")
                .font(RiffetFont.caption)
                .foregroundStyle(isError ? palette.danger : palette.fg3)
            Text(verbatim: message)
                .font(RiffetFont.footnote)
                .foregroundStyle(isError ? palette.danger : palette.fg3)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
                .textSelection(.enabled)
            if live.errorMessage != nil {
                Button { live.dismissError() } label: {
                    Image(icon: "xmark").font(RiffetFont.footnote)
                }
                .buttonStyle(IconButtonStyle())
                .tip("关闭")
                .accessibilityLabel("关闭")
            }
        }
        .padding(.horizontal, Space.md)
        .padding(.vertical, Space.xs)
        .background(isError ? palette.danger.opacity(0.08) : palette.bg)
    }

    // MARK: Menus & Device binding

    private func deviceMenuEntries() -> [NativeMenuEntry] {
        var entries: [NativeMenuEntry] = androidDevices.map { device in
            let selected = activeDevice?.id == device.id
            let subtitle: String? = !device.online
                ? String(localized: "离线")
                : (!device.allowControl ? String(localized: "未开启控制") : nil)
            return .item(
                device.name,
                subtitle: subtitle,
                symbol: "iphone",
                checked: selected,
                enabled: device.online && device.allowControl
            ) {
                Task { await bindDevice(device) }
            }
        }
        if !entries.isEmpty { entries.append(.separator) }
        entries.append(.item(String(localized: "刷新设备"), symbol: "arrow.clockwise") {
            Task { await loadDevices() }
        })
        return entries
    }

    private func hardwareMenuEntries() -> [NativeMenuEntry] {
        var entries: [NativeMenuEntry] = [
            .item(String(localized: "电源"), symbol: "power", enabled: live.isLive) {
                live.key(PhoneScreenKeyCode.power)
            },
            .item(String(localized: "音量加"), enabled: live.isLive) {
                live.key(PhoneScreenKeyCode.volumeUp)
            },
            .item(String(localized: "音量减"), enabled: live.isLive) {
                live.key(PhoneScreenKeyCode.volumeDown)
            },
            .item(String(localized: "通知栏"), symbol: "bell", enabled: live.isLive) {
                live.action(.notifications)
            },
            .separator,
            .item(String(localized: "保存截图"), symbol: "square.and.arrow.down", enabled: live.frameReady) {
                live.saveCurrentFrame()
            },
        ]
        if live.target == .virtual && live.virtualRunning {
            entries.append(.separator)
            entries.append(.item(String(localized: "停止副屏"), symbol: "stop.circle") {
                live.stopDisplay()
            })
        }
        return entries
    }

    private func loadDevices() async {
        guard let api = workbench.host.api else {
            devicesLoaded = true
            return
        }
        if let loaded = try? await api.devices() {
            devices = loaded
        }
        devicesLoaded = true
    }

    private func bindDevice(_ device: PublicDevice) async {
        guard !bindingDevice else { return }
        bindingDevice = true
        defer { bindingDevice = false }
        let androidIds = Set(devices.filter { $0.platform == "android" }.map(\.id))
        var groups = (session.toolGroups ?? []).filter { group in
            guard group.hasPrefix(Self.devicePrefix) else { return true }
            let id = String(group.dropFirst(Self.devicePrefix.count))
            return !androidIds.contains(id)
        }
        groups.append("\(Self.devicePrefix)\(device.id)")
        await workbench.update(session, toolGroups: groups)
        live.reconnect()
    }

    // MARK: Formatting helpers

    private func latencyColor(_ totalMs: Int) -> Color {
        if totalMs < 150 { return palette.success }
        if totalMs < 350 { return palette.fg3 }
        return palette.warning
    }

    private func latencyTooltip(_ sample: PhoneLatencySample) -> String {
        var parts: [String] = []
        if let captureMs = sample.captureMs {
            parts.append("\(String(localized: "抓帧")) \(captureMs) ms")
        }
        parts.append("\(String(localized: "链路")) \(sample.linkMs) ms")
        if let fps = sample.fps, fps > 0 {
            parts.append("\(fps) fps")
        }
        return parts.joined(separator: " · ")
    }

    private func adbColor(_ state: PhoneAdbState) -> Color {
        switch state {
        case .ready: palette.success
        case .unauthorized: palette.warning
        case .noAdb, .absent: palette.danger
        }
    }

    private func adbSummary(_ status: PhoneScreenStatus) -> String {
        let base: String = switch status.adbState {
        case .ready: String(localized: "ADB 就绪")
        case .noAdb: String(localized: "ADB 不可用")
        case .absent: String(localized: "设备未连接")
        case .unauthorized: String(localized: "调试未授权")
        }
        if status.adbState == .ready && !status.dexReady {
            return "\(base) · \(String(localized: "接管组件未就绪"))"
        }
        return base
    }
}
