import SwiftUI
import WebKit
import RiffetKit

/// Session sharing on iPhone, matching the web `ShareDialog` and Android `SessionShareSheet`:
/// scope choice, a frozen reader preview, an explicit confirmation before publishing, copy link
/// and revocation. All calls go through the API routed to the session's owning server.
struct SessionShareSheet: View {
    let workbench: Workbench
    let sessionID: String
    let sessionTitle: String

    @State private var model: SessionShareModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette

    init(workbench: Workbench, sessionID: String, sessionTitle: String) {
        self.workbench = workbench
        self.sessionID = sessionID
        self.sessionTitle = sessionTitle
        _model = State(wrappedValue: SessionShareModel(workbench: workbench, sessionID: sessionID))
    }

    var body: some View {
        NavigationStack {
            Group {
                if model.loading && model.status == nil {
                    loadingView
                } else if model.draft != nil {
                    draftView
                } else {
                    formView
                }
            }
            .navigationTitle(String(localized: "分享会话", bundle: .riffet))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "关闭", bundle: .riffet), role: .cancel) { dismiss() }
                }
            }
            .confirmationDialog(
                String(localized: "发布分享链接？", bundle: .riffet),
                isPresented: $model.confirmPublish,
                titleVisibility: .visible
            ) {
                Button(String(localized: "确认发布", bundle: .riffet)) { Task { await model.publish() } }
                Button(String(localized: "取消", bundle: .riffet), role: .cancel) {}
            } message: {
                Text(model.share?.state == "published"
                     ? String(localized: "更新后，原链接展示的内容会替换为本次预览，链接地址不变。", bundle: .riffet)
                     : String(localized: "任何拿到链接的人都能查看所选范围的内容，包括对话、附件与模型信息。请确认范围无误。", bundle: .riffet))
            }
            .confirmationDialog(
                String(localized: "取消分享？", bundle: .riffet),
                isPresented: $model.confirmRevoke,
                titleVisibility: .visible
            ) {
                Button(String(localized: "取消分享", bundle: .riffet), role: .destructive) { Task { await model.revoke() } }
                Button(String(localized: "保留", bundle: .riffet), role: .cancel) {}
            } message: {
                Text(String(localized: "平台确认取消后，链接才会失效。", bundle: .riffet))
            }
        }
        .interactiveDismissDisabled(model.draft != nil)
        .task { await model.load() }
        .task(id: model.operation) {
            while model.pending {
                try? await Task.sleep(for: .seconds(2))
                guard !Task.isCancelled, model.pending else { return }
                await model.refresh()
            }
        }
    }

    private var loadingView: some View {
        VStack(spacing: RiffetMetrics.groupGap) {
            ProgressView()
            Text(String(localized: "正在读取分享状态…", bundle: .riffet))
                .riffetFont(.body)
                .foregroundStyle(palette.fg3)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: Form

    private var formView: some View {
        RiffetForm {
            if let error = model.errorText {
                Section { RiffetNotice(kind: .error, message: error) }
            }
            if let blocker = model.blockerText {
                Section { RiffetNotice(kind: .info, message: blocker) }
            }
            if let capability = model.capability, !capability.available {
                Section { RiffetNotice(kind: .info, message: SessionShareModel.capabilityMessage(capability)) }
            }

            if let share = model.publishedShare, let url = share.url, !url.isEmpty {
                Section {
                    Text(url)
                        .riffetFont(.caption)
                        .foregroundStyle(palette.accent)
                        .textSelection(.enabled)
                    RiffetActionRow(verbatim: String(localized: "复制链接", bundle: .riffet),
                                     symbol: "doc.on.doc", action: { copy(url) })
                    RiffetActionRow(verbatim: String(localized: "在浏览器打开", bundle: .riffet),
                                     symbol: "safari", action: { open(url) })
                    RiffetActionRow(verbatim: String(localized: "取消分享", bundle: .riffet),
                                     symbol: "trash", destructive: true, busy: model.busy,
                                     enabled: model.canRevoke && !model.busy,
                                     action: { model.confirmRevoke = true })
                }
            }

            if model.pending {
                Section {
                    ProgressView(model.operation == "removing"
                        ? String(localized: "正在取消分享…", bundle: .riffet)
                        : String(localized: "正在发布…", bundle: .riffet))
                }
            } else if model.operation == "uncertain" {
                Section {
                    RiffetActionRow(verbatim: String(localized: "核对状态", bundle: .riffet),
                                     symbol: "arrow.triangle.2.circlepath",
                                     enabled: model.actions?.reconcile == true && !model.busy,
                                     action: { Task { await model.reconcile() } })
                    RiffetActionRow(verbatim: String(localized: "重试", bundle: .riffet),
                                     symbol: "arrow.clockwise",
                                     enabled: model.actions?.retry == true && !model.busy,
                                     action: { Task { await model.retry() } })
                }
            }

            Section {
                Picker(selection: $model.selectionMode) {
                    Text(String(localized: "全部", bundle: .riffet)).tag("all")
                    Text(String(localized: "最近几轮", bundle: .riffet)).tag("recent")
                    Text(String(localized: "手动选择", bundle: .riffet)).tag("selected")
                } label: {
                    EmptyView()
                }
                .pickerStyle(.inline)
                .labelsHidden()
                .onChange(of: model.selectionMode) { _, mode in
                    if mode == "selected" { Task { await model.loadTurns() } }
                }
            } header: {
                RiffetSectionTitle(String(localized: "分享范围", bundle: .riffet))
            }

            if model.selectionMode == "recent" {
                Section {
                    RiffetChipBar(items: countItems, inset: RiffetMetrics.groupInset,
                                  selection: $model.recentCount)
                        .listRowInsets(EdgeInsets())
                }
            }

            if model.selectionMode == "selected" {
                Section {
                    if model.turnsLoading {
                        HStack(spacing: RiffetMetrics.groupGap) {
                            ProgressView()
                            Text(String(localized: "正在读取会话列表…", bundle: .riffet))
                                .riffetFont(.caption).foregroundStyle(palette.fg3)
                        }
                    } else if let error = model.turnsErrorText {
                        RiffetNotice(kind: .error, message: error,
                                     actionTitle: String(localized: "重试", bundle: .riffet),
                                     action: { Task { await model.loadTurns() } })
                    } else if model.turns.isEmpty {
                        Text(String(localized: "没有可分享的会话记录", bundle: .riffet))
                            .riffetFont(.caption).foregroundStyle(palette.fg3)
                    } else {
                        RiffetActionRow(
                            verbatim: model.allTurnsSelected
                                ? String(localized: "清空", bundle: .riffet)
                                : String(localized: "全选", bundle: .riffet),
                            symbol: "checkmark",
                            enabled: !model.turnsLoading,
                            action: { model.allTurnsSelected ? model.clearTurns() : model.selectAllTurns() }
                        )
                        ForEach(model.turns, id: \.id) { turn in
                            let checked = model.selectedTurns.contains(turn.id)
                            RiffetPaneRow(
                                title: turn.text.isEmpty ? String(localized: "无文字提问", bundle: .riffet) : turn.text,
                                titleLines: 2,
                                subtitle: SessionShareModel.formatDate(turn.createdAt),
                                action: { model.toggleTurn(turn.id, selected: !checked) },
                                leading: {
                                    Image(systemName: checked ? "checkmark.square.fill" : "square")
                                        .riffetFont(.body)
                                        .foregroundStyle(checked ? palette.accent : palette.fg4)
                                }
                            )
                        }
                    }
                } header: {
                    RiffetSectionTitle(String(localized: "已选 \(model.selectedTurns.count) 轮", bundle: .riffet))
                }
            }

            Section {
                RiffetChipBar(items: expiryItems, inset: RiffetMetrics.groupInset,
                              selection: $model.expiryDays)
                    .listRowInsets(EdgeInsets())
            } header: {
                RiffetSectionTitle(String(localized: "有效期", bundle: .riffet))
            }

            if model.hasOwner {
                Section {
                    Toggle(String(localized: "显示分享者", bundle: .riffet), isOn: $model.author)
                        .tint(palette.accent)
                }
            }

            Section {
                RiffetNotice(kind: .info,
                             message: String(localized: "拿到链接即可查看，无需密码。", bundle: .riffet))
            }

            Section {
                Button {
                    Task { await model.generateDraft() }
                } label: {
                    Text(generateLabel)
                        .riffetFont(.label)
                        .frame(maxWidth: .infinity)
                }
                .frame(maxWidth: .infinity)
                .buttonStyle(.borderedProminent)
                .tint(palette.accent)
                .disabled(!model.canGenerate || model.draftBusy || model.busy)
            }
        }
    }

    private var countItems: [RiffetChipBar<Int>.Item] {
        [5, 10, 20, 50].map {
            RiffetChipBar<Int>.Item(value: $0, title: String(localized: "\($0) 轮", bundle: .riffet))
        }
    }

    private var expiryItems: [RiffetChipBar<Int>.Item] {
        [7, 30, 90, 365].map {
            RiffetChipBar<Int>.Item(value: $0, title: String(localized: "\($0) 天", bundle: .riffet))
        }
    }

    private var generateLabel: String {
        if model.draftBusy {
            return model.stageLabel ?? String(localized: "正在生成预览…", bundle: .riffet)
        }
        return model.publishedShare != nil
            ? String(localized: "更新分享", bundle: .riffet)
            : String(localized: "生成预览", bundle: .riffet)
    }

    // MARK: Preview

    private var draftView: some View {
        VStack(spacing: RiffetMetrics.groupGap) {
            VStack(alignment: .leading, spacing: RiffetMetrics.footnoteGap) {
                if let captured = SessionShareModel.formatDate(model.draft?.capturedAt) {
                    Text(String(localized: "内容截至 \(captured)", bundle: .riffet))
                        .riffetFont(.caption).foregroundStyle(palette.fg3)
                }
                ForEach(model.warnings, id: \.self) { warning in
                    Text(warning).riffetFont(.caption).foregroundStyle(palette.warning)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, RiffetMetrics.pageInset)

            ZStack {
                if let previewURL = model.previewURL {
                    SessionSharePreviewView(workbench: workbench, url: previewURL,
                                            reloadToken: model.previewRetry,
                                            onLoaded: { model.previewLoading = false },
                                            onError: {
                        model.previewLoading = false
                        model.previewFailed = true
                    })
                }
                if model.previewLoading {
                    VStack(spacing: RiffetMetrics.groupGap) {
                        ProgressView()
                        Text(String(localized: "正在加载预览…", bundle: .riffet))
                            .riffetFont(.caption).foregroundStyle(palette.fg3)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(palette.bg)
                }
                if model.previewFailed {
                    VStack(spacing: RiffetMetrics.groupGap) {
                        Text(String(localized: "无法加载预览", bundle: .riffet))
                            .riffetFont(.body).foregroundStyle(palette.fg3)
                        Button(String(localized: "重试", bundle: .riffet)) {
                            model.previewFailed = false
                            model.previewLoading = true
                            model.previewRetry += 1
                        }
                        .foregroundStyle(palette.accent)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .clipShape(RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous))
            .padding(.horizontal, RiffetMetrics.pageInset)

            HStack(spacing: RiffetMetrics.groupGap) {
                Button(String(localized: "返回", bundle: .riffet)) { model.backToForm() }
                    .foregroundStyle(palette.accent)
                Spacer()
                if model.canPublish {
                    Button { model.confirmPublish = true } label: {
                        Text(model.busy
                             ? String(localized: "发布中…", bundle: .riffet)
                             : (model.publishedShare?.state == "published"
                                ? String(localized: "更新链接", bundle: .riffet)
                                : String(localized: "创建链接", bundle: .riffet)))
                            .riffetFont(.label)
                            .padding(.horizontal, RiffetMetrics.groupInset)
                            .padding(.vertical, RiffetMetrics.footnoteGap)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(palette.accent)
                    .disabled(model.busy)
                } else {
                    Button(String(localized: "刷新", bundle: .riffet)) { Task { await model.refresh(fresh: true) } }
                        .foregroundStyle(palette.accent)
                }
            }
            .padding(.horizontal, RiffetMetrics.pageInset)
            .padding(.vertical, RiffetMetrics.groupGap)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func copy(_ url: String) {
        UIPasteboard.general.string = url
        RiffetToastCenter.shared.show(String(localized: "链接已复制", bundle: .riffet), kind: .success)
    }

    private func open(_ url: String) {
        guard let target = URL(string: url), ["https", "http"].contains(target.scheme?.lowercased() ?? "") else { return }
        UIApplication.shared.open(target)
    }
}

// MARK: - Model

@MainActor
@Observable
final class SessionShareModel {
    var loading = true
    var status: ShareStatus?
    var share: SessionShare?
    var capability: ShareCapability?
    var actions: ShareActions?
    var blockerText: String?

    var author = false
    var hasOwner = false
    var selectionMode = "all"
    var recentCount = 20
    var expiryDays = 30

    var turnsLoading = false
    var turnsError: String?
    var turns: [ShareTurn] = []
    var nativeChatID: String?
    var selectedTurns: Set<String> = []

    var draft: ShareDraft?
    var previewURL: String?
    var stage: String?
    var draftBusy = false
    private var writing = false
    var pending: Bool { operation == "publishing" || operation == "removing" }
    var busy: Bool { writing || pending }
    private var statusGeneration = 0
    private var pendingNotice: (id: String, state: String, message: String)?

    private func confirmReceipt() {
        guard let notice = pendingNotice, !pending else { return }
        pendingNotice = nil
        if let share, share.id == notice.id, share.operation == nil, share.error == nil, share.state == notice.state {
            RiffetToastCenter.shared.show(notice.message, kind: .success)
        }
    }
    var error: String?

    var previewLoading = true
    var previewFailed = false
    var previewRetry = 0

    var confirmPublish = false
    var confirmRevoke = false

    private let workbench: Workbench
    private let sessionID: String
    private var api: RiffetApi?

    init(workbench: Workbench, sessionID: String) {
        self.workbench = workbench
        self.sessionID = sessionID
        self.api = workbench.apiForServer(workbench.serverOf(sessionID))
    }

    var publishedShare: SessionShare? {
        guard let share, share.state == "published", let url = share.url, !url.isEmpty else { return nil }
        return share
    }

    var errorText: String? {
        guard let error, !error.isEmpty else { return nil }
        return error
    }

    var turnsErrorText: String? {
        guard let turnsError else { return nil }
        return turnsError.isEmpty ? String(localized: "分享操作失败，请重试", bundle: .riffet) : turnsError
    }

    var allTurnsSelected: Bool { !turns.isEmpty && selectedTurns.count == turns.count }

    var canGenerate: Bool {
        guard actions?.preview == true, !draftBusy, !busy else { return false }
        return selectionMode != "selected" || (!turnsLoading && turnsError == nil && !selectedTurns.isEmpty)
    }

    var canPublish: Bool { actions?.publish == true }
    var canRevoke: Bool { actions?.remove == true && publishedShare != nil }
    var operation: String? { share?.operation }

    var warnings: [String] { draft?.localizedWarnings() ?? [] }

    var stageLabel: String? {
        switch stage {
        case "auth": return String(localized: "正在检查登录…", bundle: .riffet)
        case "history": return String(localized: "正在读取会话…", bundle: .riffet)
        case "assets": return String(localized: "正在准备预览…", bundle: .riffet)
        case "resources": return String(localized: "正在整理附件…", bundle: .riffet)
        case "finalizing": return String(localized: "正在完成预览…", bundle: .riffet)
        default: return nil
        }
    }

    func load() async {
        await refresh(fresh: true)
        // The author switch only appears when the owner has a name or avatar.
        if let owner = try? await api?.owner() {
            hasOwner = !(owner.name?.isEmpty ?? true) || owner.avatar != nil
        }
    }

    func refresh(fresh: Bool = false) async {
        guard let api else {
            error = String(localized: "未连接服务器", bundle: .riffet)
            loading = false
            return
        }
        statusGeneration += 1
        let generation = statusGeneration
        do {
            let firstRead = status == nil
            let value = try await api.shareStatus(sessionId: sessionID, fresh: fresh, publisher: nil)
            guard generation == statusGeneration, !Task.isCancelled else { return }
            status = value
            share = value.share
            confirmReceipt()
            capability = value.capability
            actions = value.actions
            blockerText = value.blocker?.localizedMessage()
            // Only the first read adopts the saved author choice; later refreshes must not
            // overwrite a toggle the user just moved while a publish is in flight.
            if firstRead { author = value.share?.author?.boolValue == true }
            loading = false
            error = nil
        } catch {
            guard generation == statusGeneration, !Task.isCancelled else { return }
            loading = false
            self.error = error.riffetMessage
        }
    }

    func loadTurns() async {
        guard let api else { return }
        turnsLoading = true
        turnsError = nil
        do {
            let catalog = try await api.shareTurns(sessionId: sessionID)
            turns = catalog.turns
            nativeChatID = catalog.nativeChatId
            let available = Set(catalog.turns.map(\.id))
            selectedTurns.formIntersection(available)
        } catch {
            turnsError = error.riffetMessage
        }
        turnsLoading = false
    }

    func toggleTurn(_ id: String, selected: Bool) {
        if selected { selectedTurns.insert(id) } else { selectedTurns.remove(id) }
    }

    func selectAllTurns() { selectedTurns = Set(turns.map(\.id)) }
    func clearTurns() { selectedTurns = [] }

    func generateDraft() async {
        guard let api, !draftBusy, !busy else { return }
        if selectionMode == "selected" && selectedTurns.isEmpty { return }
        draftBusy = true
        stage = "auth"
        error = nil
        draft = nil
        previewFailed = false
        do {
            let selection: ShareSelection
            switch selectionMode {
            case "recent":
                selection = ShareSelection(mode: "recent", count: KotlinInt(int: Int32(recentCount)),
                                          turnIds: nil, nativeChatId: nil)
            case "selected":
                selection = ShareSelection(mode: "selected", count: nil,
                                          turnIds: Array(selectedTurns), nativeChatId: nativeChatID)
            default:
                selection = ShareSelection(mode: "all", count: nil, turnIds: nil, nativeChatId: nil)
            }
            let body = ShareDraftRequest(selection: selection, appearance: nil, author: author ? KotlinBoolean(bool: true) : nil, publisher: nil)
            let value = try await api.shareDraft(sessionId: sessionID, body: body, onProgress: nil)
            draft = value
            previewURL = api.resolveUrl(path: value.previewUrl, query: [])
            previewLoading = true
            previewFailed = false
        } catch {
            self.error = error.riffetMessage
        }
        draftBusy = false
        stage = nil
    }

    func backToForm() {
        draft = nil
        previewURL = nil
        stage = nil
        draftBusy = false
    }

    func publish() async {
        guard let api, let draft, !busy else { return }
        let wasUpdate = share?.state == "published"
        statusGeneration += 1
        writing = true
        error = nil
        do {
            let result = try await api.publishShare(sessionId: sessionID, draftId: draft.id, expiryDays: Int32(expiryDays), publisher: nil)
            share = result
            self.draft = nil
            previewURL = nil
            pendingNotice = (result.id, "published", wasUpdate
                ? String(localized: "分享链接已更新", bundle: .riffet)
                : String(localized: "分享链接已创建", bundle: .riffet))
            confirmReceipt()
            await refresh(fresh: false)
        } catch {
            self.error = error.riffetMessage
        }
        writing = false
    }

    func revoke() async {
        guard let api, let id = share?.id, !busy else { return }
        statusGeneration += 1
        writing = true
        error = nil
        do {
            let result = try await api.removeShare(id: id)
            share = result
            pendingNotice = (result.id, "removed", String(localized: "分享已取消，链接已失效", bundle: .riffet))
            confirmReceipt()
            await refresh(fresh: false)
        } catch {
            self.error = error.riffetMessage
        }
        writing = false
    }

    func reconcile() async { await runOperation { try await api?.reconcileShare(id: share?.id ?? "") } }
    func retry() async { await runOperation { try await api?.retryShare(id: share?.id ?? "") } }

    private func runOperation(_ call: () async throws -> SessionShare?) async {
        guard !busy else { return }
        statusGeneration += 1
        writing = true
        do {
            if let result = try await call() {
                share = result
            }
            await refresh(fresh: false)
        } catch {
            self.error = error.riffetMessage
        }
        writing = false
    }

    static func capabilityMessage(_ capability: ShareCapability) -> String {
        switch capability.reason {
        case "missing_cli": return String(localized: "未安装发布所需的命令行工具", bundle: .riffet)
        case "unsupported_cli": return String(localized: "请更新发布所需的命令行工具", bundle: .riffet)
        case "login_required": return String(localized: "请先登录发布账号", bundle: .riffet)
        case "permission_denied": return String(localized: "当前账号没有发布权限", bundle: .riffet)
        default: return capability.message?.isEmpty == false ? capability.message! : String(localized: "分享服务暂不可用", bundle: .riffet)
        }
    }

    private static let isoFractional: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private static let isoPlain: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    private static let displayFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = .current
        formatter.dateFormat = "M/d HH:mm"
        return formatter
    }()

    static func formatDate(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let date = isoFractional.date(from: raw) ?? isoPlain.date(from: raw)
        guard let date else { return nil }
        return displayFormatter.string(from: date)
    }
}

// MARK: - Web preview

/// WKWebView whose share-draft requests are proxied through the authenticated, routed transport,
/// matching the Android intercept proxy: the device bearer reaches the owning server directly or via
/// a server-link prefix, with no preview cookie.
struct SessionSharePreviewView: UIViewRepresentable {
    let workbench: Workbench
    let url: String
    let reloadToken: Int
    var onLoaded: () -> Void = {}
    var onError: () -> Void = {}

    func makeCoordinator() -> Coordinator { Coordinator(onLoaded: onLoaded, onError: onError) }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.allowsInlineMediaPlayback = true
        // The proxy may only fetch files inside THIS draft's directory; the prefix is derived from
        // the resolved preview URL so a linked-server prefix is included automatically.
        let prefix = Self.draftPrefix(from: url) ?? ""
        let handler = SessionShareSchemeHandler(baseURL: workbench.baseURL, allowedPathPrefix: prefix) { real in
            try await workbench.resources.request(for: real)
        }
        context.coordinator.handler = handler
        configuration.setURLSchemeHandler(handler, forURLScheme: SessionShareSchemeHandler.scheme)
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.allowsLinkPreview = false
        webView.isOpaque = false
        webView.backgroundColor = .clear
        context.coordinator.webView = webView
        load(webView, handler: handler)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.onLoaded = onLoaded
        context.coordinator.onError = onError
        if context.coordinator.reloadToken != reloadToken {
            context.coordinator.reloadToken = reloadToken
            if let handler = context.coordinator.handler { load(webView, handler: handler) }
        }
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        webView.stopLoading()
        coordinator.handler?.cancelAll()
    }

    private func load(_ webView: WKWebView, handler: SessionShareSchemeHandler) {
        guard let custom = handler.customURL(for: url) else { return }
        webView.load(URLRequest(url: custom))
    }

    /// The directory prefix of one draft's file tree, e.g.
    /// `/api/shares/drafts/<id>/files/` or `/api/servers/<id>/shares/drafts/<id>/files/`.
    static func draftPrefix(from resolvedPreviewURL: String) -> String? {
        guard let components = URLComponents(string: resolvedPreviewURL),
              components.path.contains("/shares/drafts/"),
              let range = components.path.range(of: "/files/") else { return nil }
        return String(components.path[..<range.upperBound])
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        var handler: SessionShareSchemeHandler?
        weak var webView: WKWebView?
        var reloadToken = 0
        var onLoaded: () -> Void
        var onError: () -> Void

        init(onLoaded: @escaping () -> Void, onError: @escaping () -> Void) {
            self.onLoaded = onLoaded
            self.onError = onError
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            onLoaded()
        }

        func webView(_ webView: WKWebView,
                     decidePolicyFor navigationAction: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            // The reader stays inside its isolated custom scheme; any external link is not loaded
            // by this preview (the published page opens in Safari from the share card instead).
            let scheme = navigationAction.request.url?.scheme
            decisionHandler(scheme == SessionShareSchemeHandler.scheme || scheme == "about" ? .allow : .cancel)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            let nsError = error as NSError
            if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
            onError()
        }
    }
}

@MainActor
final class SessionShareSchemeHandler: NSObject, WKURLSchemeHandler {
    static let scheme = "riffetsharepreview"

    private let baseURL: URL
    /// Only paths under this exact draft file directory may be fetched with credentials.
    private let allowedPathPrefix: String
    private let buildRequest: (URL) async throws -> URLRequest
    private let session: URLSession
    private let trustDelegate: SessionShareTrustDelegate
    private var tasks: [ObjectIdentifier: Task<Void, Never>] = [:]

    init(baseURL: URL, allowedPathPrefix: String,
         buildRequest: @escaping (URL) async throws -> URLRequest) {
        self.baseURL = baseURL
        self.allowedPathPrefix = allowedPathPrefix
        self.buildRequest = buildRequest
        let delegate = SessionShareTrustDelegate()
        self.trustDelegate = delegate
        let config = URLSessionConfiguration.ephemeral
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 60
        session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        super.init()
    }

    func customURL(for real: String) -> URL? {
        guard let source = URL(string: real),
              let components = URLComponents(url: source, resolvingAgainstBaseURL: false) else { return nil }
        var custom = URLComponents()
        custom.scheme = Self.scheme
        custom.host = "share"
        custom.path = components.path
        custom.query = components.query
        return custom.url
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let custom = task.request.url, let real = realURL(for: custom) else {
            task.didFailWithError(URLError(.badURL))
            return
        }
        let method = (task.request.httpMethod ?? "GET").uppercased()
        guard method == "GET" || method == "HEAD" else {
            task.didFailWithError(URLError(.noPermissionsToReadFile))
            return
        }
        let key = ObjectIdentifier(task)
        tasks[key] = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.tasks[key] = nil }
            do {
                var request = try await self.buildRequest(real)
                request.httpMethod = method
                try Task.checkCancellation()
                let (data, response) = try await self.session.data(for: request)
                try Task.checkCancellation()
                guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
                self.finish(task, customURL: custom, data: data, http: http)
            } catch {
                if !Task.isCancelled { task.didFailWithError(error) }
            }
        }
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
        tasks.removeValue(forKey: ObjectIdentifier(task))?.cancel()
    }

    func cancelAll() {
        tasks.values.forEach { $0.cancel() }
        tasks.removeAll()
        session.invalidateAndCancel()
    }

    private func finish(_ task: WKURLSchemeTask, customURL: URL, data: Data, http: HTTPURLResponse) {
        let headers = Self.safeHeaders(http)
        if let synthesized = HTTPURLResponse(url: customURL, statusCode: http.statusCode,
                                             httpVersion: "HTTP/1.1", headerFields: headers) {
            task.didReceive(synthesized)
        } else {
            task.didReceive(http)
        }
        task.didReceive(data)
        task.didFinish()
    }

    private func realURL(for custom: URL) -> URL? {
        guard let components = URLComponents(url: custom, resolvingAgainstBaseURL: false),
              !components.path.isEmpty else { return nil }
        // Reject path traversal and any path outside this draft's file directory before attaching
        // the device credential. The share reader only ever references files under that prefix.
        let segments = components.path.split(separator: "/", omittingEmptySubsequences: false)
        if segments.contains("..") || components.path.contains("%") || components.path.contains("\\") { return nil }
        guard !allowedPathPrefix.isEmpty, components.path.hasPrefix(allowedPathPrefix) else { return nil }
        var real = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
        real?.path = components.path
        real?.query = components.query
        return real?.url
    }

    /// Drop framing/encoding headers URLSession already handled and present the response under the
    /// custom scheme origin so the share page's CSP sees one self origin.
    private static func safeHeaders(_ http: HTTPURLResponse) -> [String: String] {
        let dropped: Set<String> = ["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie"]
        var result: [String: String] = [:]
        for (key, value) in http.allHeaderFields {
            guard let name = key as? String else { continue }
            if dropped.contains(name.lowercased()) { continue }
            result[name] = String(describing: value)
        }
        return result
    }
}

private final class SessionShareTrustDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? { nil }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    didReceive challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        pairedServerTrust(challenge)
    }
}
