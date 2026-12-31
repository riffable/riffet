import Network
import SwiftUI
import RiffetKit

@MainActor @Observable
final class AppModel {
    static let shared = AppModel()
    let host: IOSHost = {
        // Before any connection: the device certificate answers the server's request for one (docs/TRANSPORT-SECURITY.md §2).
        DeviceCredentials.shared.provider = DeviceIdentity.shared
        return IOSHost()
    }()
    let themeStore = ThemeStore()
    var workbench: Workbench?
    var starting = true
    var pairing = false
    var pairedServers: [PairedServer] = []
    var switchingOrigin: String?
    var forgetting = false
    var renamingOrigin: String?
    var serverFailures: [String: String] = [:]
    var connectionBusy: Bool { pairing || switchingOrigin != nil || forgetting || renamingOrigin != nil }
    var error: String?
    var needsNetworkSettings = false
    var address = UserDefaults.standard.string(forKey: "riffet.ios.server") ?? ""
    var pendingSessionID: String?
    @ObservationIgnored private var linkedNotificationTask: Task<Void, Never>?
    /// A plugin approval to open, from its push: the server it is on (`""` the entry server) and its `pluginId/id`.
    var pendingApproval: PendingApproval?
    var pendingPrompt: String?
    /// The task list, from the summary Live Activity.
    var pendingHome = false
    /// The first-launch pages (OnboardingView.swift) are showing: decided once at start, never for a device that has a pairing.
    var onboarding = false
    /// Leaving the first-launch pages lands on 新会话, whatever tab the last launch left selected.
    var landOnNewTask = false
    static let onboardingKey = "riffet.ios.onboarding.completed"
    private var started = false
    /// Network reachability: a path that becomes usable again redials and re-reads at once instead
    /// of waiting out the stream's or the list poll's backoff.
    @ObservationIgnored private let pathMonitor = NWPathMonitor()
    @ObservationIgnored private var networkLost = false

    func start() async {
        guard !started else { return }
        started = true
        host.onConnectionRebuilt = { [weak self] store, baseUrl in
            Task { @MainActor in
                guard let self, let url = URL(string: baseUrl) else { return }
                let selected = self.workbench?.selected?.id ?? self.workbench?.visibleSessionID
                self.install(store: store, url: url)
                if let selected {
                    // The first list read and the tunnel's first successful route check can both still
                    // be in flight here. Retry the session fetch briefly instead of losing the page.
                    for attempt in 0..<8 {
                        try? await Task.sleep(nanoseconds: attempt == 0 ? 300_000_000 : 700_000_000)
                        guard self.workbench?.store === store else { return }
                        if self.workbench?.selected?.id == selected { return }
                        if let current = self.workbench?.selected?.id, current != selected { return }
                        let opened = await self.workbench?.open(sessionID: selected)
                        if opened == true { return }
                    }
                }
            }
        }
        host.configureAppearance(appVersion: RiffetPush.appVersion, installationId: RiffetPush.installationId) { [weak self] theme, mode in
            MainActor.assumeIsolated {
                guard let self, UIApplication.shared.applicationState == .active,
                      let api = self.host.api, self.workbench?.api === api else { return nil }
                return self.themeStore.applyAppearance(theme: theme, mode: mode)
            }
        }
        RiffetNotifications.shared.install()
        pathMonitor.pathUpdateHandler = { [weak self] path in
            let usable = path.status == .satisfied
            Task { @MainActor in self?.networkChanged(usable: usable) }
        }
        pathMonitor.start(queue: DispatchQueue(label: "riffet.network"))
        defer { starting = false }
        do {
            #if DEBUG && targetEnvironment(simulator)
            if ProcessInfo.processInfo.arguments.contains("-ui-testing-reset") {
                for server in try await host.pairedServers() { _ = try await host.forgetServer(origin: server.origin) }
                for key in UserDefaults.standard.dictionaryRepresentation().keys where key.hasPrefix("riffet.ios.") {
                    UserDefaults.standard.removeObject(forKey: key)
                }
                for key in AppStateDefaults.store.dictionaryRepresentation().keys where key.hasPrefix("riffet.ios.") {
                    AppStateDefaults.store.removeObject(forKey: key)
                }
                let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
                let sharedCache = support.appendingPathComponent("Riffet", isDirectory: true)
                if FileManager.default.fileExists(atPath: sharedCache.path) { try FileManager.default.removeItem(at: sharedCache) }
                address = ""
            }
            #endif
            #if DEBUG || RIFFET_BENCHMARK
            LaunchClock.markRestoreStart()
            #endif
            if let store = try await host.restore(), let raw = host.api?.baseUrl, let url = URL(string: raw) {
                install(store: store, url: url)
            }
            #if DEBUG || RIFFET_BENCHMARK
            LaunchClock.markRestoreEnd()
            #endif
            if workbench != nil {
                // Do not block `starting = false` (TTID) on a second Keychain read when a workbench is already restored.
                IOSTempo.shared.afterContentDrawn("paired-servers") { [weak self] in
                    guard let self else { return }
                    Task { await self.refreshPairedServers() }
                }
            } else {
                await refreshPairedServers()
            }
            if !UserDefaults.standard.bool(forKey: Self.onboardingKey) {
                if workbench == nil && pairedServers.isEmpty { onboarding = true } else { UserDefaults.standard.set(true, forKey: Self.onboardingKey) }
            }
            #if DEBUG || RIFFET_BENCHMARK
            PerfProbe.install(model: self)
            #endif
        } catch { self.error = error.riffetMessage }
    }
    func finishOnboarding() {
        UserDefaults.standard.set(true, forKey: Self.onboardingKey)
        landOnNewTask = true
        onboarding = false
    }
    func pair(address: String, code: String, name: String?) async -> Bool {
        await connectForPairing {
            let url = try ServerAddress.normalized(address)
            guard !code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw ClientFailure(String(localized: "请输入 Mac 上显示的配对码", bundle: .riffet)) }
            _ = try await host.pair(baseUrl: url.absoluteString, code: code, deviceName: UIDevice.current.name, name: name)
            return try host.install(baseUrl: url.absoluteString)
        }
    }
    func pair(payload: PairingPayload) async -> Bool {
        await connectForPairing { try await host.pairAndInstall(payload: payload) }
    }
    private func connectForPairing(_ connect: () async throws -> SessionStore) async -> Bool {
        guard !connectionBusy else { return false }
        pairing = true; error = nil; needsNetworkSettings = false
        defer { pairing = false }
        do {
            let store = try await connect()
            let url = try ServerAddress.normalized(host.api?.baseUrl ?? "")
            install(store: store, url: url)
            await refreshPairedServers()
            if let server = pairedServers.first(where: { ServerAddress.sameOrigin(URL(string: $0.baseUrl) ?? url, url) }) {
                serverFailures.removeValue(forKey: server.origin)
                RiffetPush.shared.forget(origin: server.origin)
            }
            RiffetPush.shared.report()
            return true
        } catch {
            let message = error.riffetMessage
            needsNetworkSettings = Self.isNetworkSettingsError(message)
            self.error = Self.connectionMessage(message)
            return false
        }
    }
    static func isNetworkSettingsError(_ message: String) -> Bool {
        message.contains("Local network prohibited")
            || message.contains("Denied over Wi-Fi")
            || message.contains("Denied over cellular")
    }
    static func connectionMessage(_ message: String) -> String {
        if message.contains("Local network prohibited") {
            return String(localized: "未允许 Riffet 访问本地网络。请在系统设置中打开「本地网络」，再重试连接。", bundle: .riffet)
        }
        if message.contains("Denied over Wi-Fi") {
            return String(localized: "无法通过无线局域网连接。请检查网络连接，或确认系统设置中已允许 Riffet 使用无线数据。", bundle: .riffet)
        }
        if message.contains("Denied over cellular") {
            return String(localized: "无法连接网络。请连接无线局域网，或在系统设置中允许 Riffet 使用蜂窝数据后再试。", bundle: .riffet)
        }
        if message.contains("NSURLErrorDomain") {
            if message.contains("Code=-1009") { return String(localized: "iPhone 当前没有可用的网络。请检查网络连接，再重试。", bundle: .riffet) }
            if message.contains("Code=-1001") { return String(localized: "连接 Mac 超时。请确认服务器正在运行，且两台设备的网络可以互通。", bundle: .riffet) }
            if message.contains("Code=-1003") || message.contains("Code=-1004") { return String(localized: "无法连接这台 Mac。请核对服务器地址和端口，并确认 Riffet 服务器正在运行。", bundle: .riffet) }
            if message.contains("Code=-1022") { return String(localized: "系统要求这个地址使用加密连接。请使用 HTTPS，或使用 Mac 的局域网地址。", bundle: .riffet) }
            return String(localized: "网络连接未能完成。请检查服务器地址与网络后重试。", bundle: .riffet)
        }
        return message
    }
    private func install(store: SessionStore, url: URL) {
        if let previous = workbench, !ServerAddress.sameOrigin(previous.baseURL, url) {
            pendingSessionID = nil
            pendingPrompt = nil
        }
        workbench?.close()
        address = url.absoluteString
        UserDefaults.standard.set(address, forKey: "riffet.ios.server")
        workbench = Workbench(store: store, host: host, baseURL: url) { [weak self] in
            // Defer teardown until the StateFlow observer has yielded.
            Task { @MainActor in
                guard self?.workbench?.store === store else { return }
                self?.authorizationExpired()
            }
        }
        error = nil
        consumeNotification()
        // The Live Activity's tokens follow the open server; defer off the cold-start critical path.
        IOSTempo.shared.afterContentDrawn("push.report") {
            RiffetPush.shared.report()
        }
    }
    func authorizationExpired() {
        error = String(localized: "这台 iPhone 的连接授权已失效，请在 Mac 上生成新的配对码", bundle: .riffet)
        if let server = pairedServers.first(where: isCurrent) { serverFailures[server.origin] = String(localized: "需重新配对", bundle: .riffet) }
        workbench?.close(); workbench = nil; host.uninstall()
    }
    func refreshPairedServers() async {
        do { pairedServers = try await host.pairedServers() }
        catch { self.error = error.riffetMessage }
    }
    @discardableResult
    func renameServer(_ server: PairedServer, name: String) async -> Bool {
        guard !connectionBusy else { return false }
        renamingOrigin = server.origin
        error = nil
        defer { renamingOrigin = nil }
        do {
            let renamed = try await host.renameServer(origin: server.origin, name: name)
            if let index = pairedServers.firstIndex(where: { $0.origin == server.origin }) {
                pairedServers[index] = renamed
            } else {
                await refreshPairedServers()
            }
            return true
        } catch {
            self.error = error.riffetMessage
            return false
        }
    }
    func isCurrent(_ server: PairedServer) -> Bool {
        guard let current = workbench?.baseURL, let target = URL(string: server.baseUrl) else { return false }
        return ServerAddress.sameOrigin(current, target)
    }
    @discardableResult
    func switchServer(_ server: PairedServer) async -> Bool {
        guard !connectionBusy, !isCurrent(server), let url = URL(string: server.baseUrl) else { return false }
        switchingOrigin = server.origin
        error = nil
        defer { switchingOrigin = nil }
        do {
            let store = try await host.switchServer(origin: server.origin)
            install(store: store, url: url)
            serverFailures.removeValue(forKey: server.origin)
            await refreshPairedServers()
            return true
        } catch {
            let exception = (error as NSError).userInfo["KotlinException"]
            let expired = exception is RiffetUnauthenticatedException
            serverFailures[server.origin] = expired ? String(localized: "需重新配对", bundle: .riffet) : String(localized: "无法连接", bundle: .riffet)
            self.error = expired ? String(localized: "连接授权已失效，请重新配对", bundle: .riffet) : Self.connectionMessage(error.riffetMessage)
            return false
        }
    }
    func forgetServer(_ server: PairedServer) async {
        guard !connectionBusy else { return }
        forgetting = true
        defer { forgetting = false }
        do {
            let current = try await host.forgetServer(origin: server.origin)
            if current.boolValue {
                workbench?.close(); workbench = nil
                pendingSessionID = nil; pendingPrompt = nil
                address = ""
                UserDefaults.standard.removeObject(forKey: "riffet.ios.server")
            }
            serverFailures.removeValue(forKey: server.origin)
            RiffetPush.shared.forget(origin: server.origin)
            error = nil
            await refreshPairedServers()
        } catch { self.error = error.riffetMessage }
    }
    func disconnect() async {
        guard let server = pairedServers.first(where: isCurrent) else { return }
        await forgetServer(server)
    }
    private func networkChanged(usable: Bool) {
        if !usable { networkLost = true; host.networkLost(); return }
        let wasLost = networkLost
        networkLost = false
        if wasLost { host.networkRestored() }
        // The first backend read may have failed in the local-network permission race; the path
        // becoming usable is the signal to clear that stale setup-card error.
        if let workbench, workbench.backendError != nil {
            Task { await workbench.retryBackendsIfNeeded() }
        }
    }
    func scene(_ phase: ScenePhase) {
        if phase == .background { workbench?.drafts.flush() }
        // Back from the background of a server that pushes directly: it already sent the alerts for
        // what moved meanwhile, so the next list read does not post them again.
        if phase != .background, !host.foreground, let workbench, RiffetPush.shared.route(for: workbench.baseURL)?.route == "direct" {
            workbench.store.forgetSessionStates()
        }
        host.foreground = phase != .background
        host.appearanceForeground(active: phase == .active)
        MetricsReporter.shared.foreground(phase == .active)
        if phase == .active {
            consumeNotification()
            Task {
                // Notification permission may have changed in Settings while away.
                await RiffetNotifications.shared.refreshAuthorization()
                RiffetPush.shared.report()
            }
            workbench?.withdrawSettledNotifications()
            // Returning from the local-network permission prompt or Settings can make a failed
            // first backend read reachable again; clear the stale error without a manual tap.
            Task { await workbench?.retryBackendsIfNeeded() }
        }
    }
    func consumeNotification() {
        if let workbench, let approval = RiffetNotifications.shared.consumeOpenedApproval() {
            // A linked server's approval opens on that server; the open server's own, on the entry server.
            let linked = approval.server.flatMap { id in workbench.homeServerOptions.first { !$0.isSelf && $0.id == id }?.id }
            let fromOpen = approval.origin.flatMap(URL.init(string:)).map { ServerAddress.sameOrigin($0, workbench.baseURL) } ?? false
            if let serverID = linked ?? (fromOpen ? "" : nil) {
                workbench.plugins.watchApprovals(serverID)
                workbench.plugins.refreshApprovals(serverID: serverID)
                pendingApproval = PendingApproval(serverID: serverID, key: approval.key)
            } else {
                workbench.error = String(localized: "这条提醒来自其他 Mac，请连接对应设备后查看", bundle: .riffet)
            }
        }
        guard let workbench, let notification = RiffetNotifications.shared.consumeOpenedSession() else { return }
        linkedNotificationTask?.cancel()
        if let target = notification.target, let origin = notification.origin, let url = URL(string: origin) {
            linkedNotificationTask = Task { await openLinkedNotification(id: notification.id, server: target, origin: origin, url: url) }
            return
        }
        guard let origin = notification.origin, let url = URL(string: origin), ServerAddress.sameOrigin(url, workbench.baseURL) else {
            workbench.error = String(localized: "这条提醒来自其他 Mac，请连接对应设备后查看", bundle: .riffet)
            return
        }
        pendingSessionID = notification.id
    }

    private func openLinkedNotification(id: String, server: String, origin: String, url: URL) async {
        if let current = workbench, !ServerAddress.sameOrigin(url, current.baseURL) {
            if pairedServers.isEmpty { await refreshPairedServers() }
            guard let entry = pairedServers.first(where: { $0.origin == origin }) else {
                current.error = String(localized: "这条提醒来自其他 Mac，请连接对应设备后查看", bundle: .riffet)
                return
            }
            guard !Task.isCancelled, await switchServer(entry) else { return }
        }
        guard !Task.isCancelled, let current = workbench, ServerAddress.sameOrigin(url, current.baseURL) else { return }
        do {
            guard let session = try await RiffetPush.shared.client.linkedSession(origin: origin, targetServer: server, sessionId: id) else {
                throw ClientFailure(String(localized: "会话不存在或已移除", bundle: .riffet))
            }
            guard !Task.isCancelled, workbench === current else { return }
            current.open(session)
            pendingSessionID = id
        } catch {
            if !Task.isCancelled, workbench === current { current.error = error.riffetMessage }
        }
    }

    func open(_ url: URL) {
        guard url.scheme == "riffet" else { return }
        #if DEBUG || RIFFET_BENCHMARK
        if url.host == "perf" { PerfSuite.handleURL(url); return }
        #endif
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        if url.host == "session" { pendingSessionID = query.first { $0.name == "id" }?.value }
        if url.host == "new" { pendingPrompt = query.first { $0.name == "prompt" }?.value ?? "" }
        if url.host == "home" { pendingHome = true }
    }
}

/// An approval a push asked to open.
struct PendingApproval: Equatable {
    let serverID: String
    let key: String
}
