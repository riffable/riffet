import AppKit
import SwiftUI
import RiffetKit

/// A page of the connected server's Web (`apps/web/src/app/state/page-url.ts`).
enum WebPage: Equatable {
    case home, stats, extensions, automations, marks, tasks, council
    case workflows(projectId: String)
    case task(id: String)
    case member(id: String), createMember
    case mainView(id: String)
    case plugins(id: String? = nil)
    /// A settings section by its Web id (`settingsSections.ts`); nil opens the dialog where it was.
    case settings(section: String? = nil)
    /// One provider of an Agent in the Web's provider editor.
    case provider(agent: String, profile: String)

    var path: String {
        switch self {
        case .home: "/"
        case .stats: "/stats"
        case .extensions: "/extensions"
        case .automations: "/automations"
        case .marks: "/marks"
        case .tasks, .task: "/tasks"
        case .member, .createMember: "/member"
        case .mainView: "/view"
        case .council: "/council"
        case .workflows: "/collaborations"
        case .plugins: "/plugins"
        case .settings(let section): section.map { "/settings/\($0)" } ?? "/settings"
        case .provider: "/settings/providers"
        }
    }

    var query: [URLQueryItem] {
        switch self {
        case .member(let id): return [URLQueryItem(name: "id", value: id), URLQueryItem(name: "dialog", value: "settings")]
        case .createMember: return [URLQueryItem(name: "dialog", value: "create")]
        case .mainView(let id): return [URLQueryItem(name: "id", value: id)]
        case .plugins(let id?): return [URLQueryItem(name: "id", value: id)]
        case .workflows(let projectId) where !projectId.isEmpty: return [URLQueryItem(name: "project", value: projectId)]
        case let .provider(agent, profile): return [URLQueryItem(name: "backend", value: agent), URLQueryItem(name: "profile", value: profile)]
        default: return []
        }
    }
}

extension WorkbenchPage {
    /// Where the Web shows what this page shows; nil for a page that is not a management page.
    var webPage: WebPage? {
        switch self {
        case .assistant: nil
        case .stats: .stats
        case .tasks: .automations
        case .extensions: .extensions
        case .plugins: .plugins()
        case .marks: .marks
        // The Web's service status is on the 服务管理 section.
        case .activity: .settings(section: "service")
        }
    }
}

extension SettingsSection {
    /// The Web section that shows this one, for the sections that are server-side management. nil for
    /// the Mac's own preferences and for sections the Web has no counterpart of.
    var webSection: String? {
        switch pane {
        case .connection: "devices"
        case .profile: "profile"
        case .assistant: "assistant"
        case .quickChat: "quickchat"
        case .agents: "backends"
        case .modelProviders: "providers"
        case .auxiliaryModels: "auxiliary"
        case .shares: "shares"
        case .channels: "channels"
        case .storage: "storage"
        case .backup: "backup"
        case .diagnostics: "diagnostics"
        default: nil
        }
    }
}

/// A settings section the Web has and the Mac does not: its row opens the Web section.
struct WebSettingsRow: Identifiable {
    let section: String
    let title: String
    let symbol: String
    let group: SettingsGroup
    var keywords = ""
    var id: String { section }

    @MainActor static var workItems: WebSettingsRow {
        WebSettingsRow(section: "workitems", title: String(localized: "任务看板"), symbol: "checklist", group: .features,
                       keywords: String(localized: "任务 看板 新会话 成员会话 默认 agent 模型 task board work item", comment: "Search terms, space-separated"))
    }

    /// Voice input is a part of the Web's 输入 page.
    @MainActor static var all: [WebSettingsRow] {
        [
            WebSettingsRow(section: "titles", title: String(localized: "标题规则"), symbol: "pencil.line", group: .behavior),
            WebSettingsRow(section: "rules", title: String(localized: "对话规则"), symbol: "list.bullet.rectangle", group: .behavior),
            WebSettingsRow(section: "interaction", title: String(localized: "语音输入"), symbol: "mic", group: .behavior),
            workItems,
        ]
    }
}

/// The one way the Mac sends the reader to the Web: the connected server's page in the system
/// browser, carrying a one-time pairing code in the fragment so a browser that is not signed in
/// signs in (the Web drops the code when it already is). The fragment never reaches the server.
@MainActor
enum WebHandoff {
    /// A server stands behind the workbench: without one there is no address to open.
    static func isAvailable(_ workbench: Workbench) -> Bool {
        workbench.connected && workbench.host.api != nil
    }

    /// How long a click waits for the pairing code before the browser opens without one.
    private static let codeWait: Duration = .seconds(2)

    static func url(for page: WebPage, base: URL, code: String?) -> URL? {
        guard var parts = URLComponents(url: base, resolvingAgainstBaseURL: false) else { return nil }
        // A server behind a path prefix keeps it.
        parts.path = (parts.path.hasSuffix("/") ? String(parts.path.dropLast()) : parts.path) + page.path
        if case .task(let id) = page {
            guard !id.isEmpty, id != ".", id != ".." else { return nil }
            parts.percentEncodedPath += "/" + ServerJSON.segment(id)
        }
        parts.queryItems = page.query.isEmpty ? nil : page.query
        parts.fragment = code.map { "handoff=\($0)" }
        return parts.url
    }

    /// A peer opens at its own address. Never forward a pairing code or fall back to the entry.
    static func open(_ page: WebPage, for session: Session, in workbench: Workbench) {
        let owner = workbench.serverOf(session.id)
        guard !owner.isEmpty else {
            if workbench.listedSession(session.id) != nil { open(page, in: workbench) }
            return
        }
        open(page, on: owner, in: workbench)
    }

    static func open(_ page: WebPage, on owner: String, in workbench: Workbench) {
        guard !owner.isEmpty, let api = workbench.host.api else { return }
        Task {
            do {
                let address = try await api.linkedServerWebAddress(serverId: owner, entryIsLocal: workbench.local)
                guard workbench.host.api === api, workbench.sidebar.peerServers.contains(where: { $0.id == owner }) else { return }
                guard let address, let base = URL(string: address), let target = url(for: page, base: base, code: nil),
                      NSWorkspace.shared.open(target) else {
                    workbench.sessionMenuToast = .error(String(localized: "无法打开互联服务器的网页"))
                    return
                }
            } catch {
                if workbench.host.api === api { workbench.sessionMenuToast = .error(error.riffetMessage) }
            }
        }
    }

    static func open(_ page: WebPage, in workbench: Workbench) {
        guard isAvailable(workbench) else { return }
        let base = workbench.baseURL
        let api = workbench.host.api
        Task {
            // Offline, refused or slow: the plain address still lands on the page, where a browser
            // that is not signed in shows the sign-in page.
            let request = Task { try? await api?.pairingCode(name: nil).code }
            let limit = Task { try? await Task.sleep(for: codeWait); request.cancel() }
            let code = await request.value
            limit.cancel()
            guard let url = url(for: page, base: base, code: code) ?? url(for: page, base: base, code: nil) else { return }
            NSWorkspace.shared.open(url)
        }
    }
}

/// 在 Web 中打开: an icon-only action for a page's toolbar, hidden while no server is connected.
struct WebHandoffButton: View {
    let page: WebPage
    let workbench: Workbench

    var body: some View {
        if WebHandoff.isAvailable(workbench) {
            let title = String(localized: "在 Web 中打开")
            Button { WebHandoff.open(page, in: workbench) } label: { Image(icon: "arrow.up.right.square") }
                .buttonStyle(IconButtonStyle())
                .tip(title)
                .accessibilityLabel(title)
        }
    }
}
