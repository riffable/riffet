import SwiftUI
import RiffetKit

/// The panel's new tab, an overview page: find a file, open a view or a shell, or go back to a file
/// seen lately. What it opens takes its place, as a browser's new tab does.
struct PanelStart: View {
    let workbench: Workbench
    let project: Project
    let views: [InspectorViewEntry]
    /// Shells are offered where the project has them (not the assistant's).
    let offersShell: Bool
    @Environment(\.palette) private var palette
    @FocusState private var focused: Bool
    @State private var query = ""
    @State private var found: [String] = []
    @State private var searching = false
    @State private var recent: [String] = []

    private static let resultLimit = 8
    private static let recentLimit = 5

    private var needle: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var dock: TerminalDock { workbench.terminalDock }
    /// Running shells that have no tab here: started on another device, or left running.
    private var untabbed: [TerminalInfo] {
        let open = Set(workbench.inspector.tabs.compactMap(\.terminalId))
        return dock.shells(of: project.id).filter { !open.contains($0.id) }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Space.lg) {
                searchField
                if needle.isEmpty {
                    cards
                    runningShells
                    recentFiles
                } else {
                    results
                }
            }
            .frame(maxWidth: 560, alignment: .leading)
            .padding(Space.lg)
            .frame(maxWidth: .infinity)
        }
        .scrollTopFade()
        .task(id: project.id) {
            recent = RecentFiles.byRecency(project.id)
            await GitStatusModel.model(for: project.id).load(workbench.host.api)
            await dock.refresh(projectId: project.id)
        }
        .task(id: needle) { await search() }
    }

    // MARK: Search

    private var searchField: some View {
        HStack(spacing: Space.sm) {
            Image(icon: "magnifyingglass").font(RiffetFont.text(RiffetTextSize.xs)).foregroundStyle(palette.fg4)
            TextField("搜索文件", text: $query)
                .textFieldStyle(.plain)
                .font(RiffetFont.text(RiffetTextSize.sm))
                .focused($focused)
                .onSubmit { if let first = found.first { open(first) } }
            if searching { Spinner(size: .mini) }
        }
        .padding(.horizontal, Space.sm + 2)
        .frame(height: 32)
        .background(palette.bgSubtle, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Radius.control, style: .continuous).strokeBorder(palette.lineSoft))
    }

    private func search() async {
        guard !needle.isEmpty else { found = []; searching = false; return }
        // Names follow the typing, as in quick open.
        try? await Task.sleep(for: .milliseconds(120))
        guard !Task.isCancelled, let api = workbench.host.api else { return }
        searching = true
        defer { if !Task.isCancelled { searching = false } }
        if let result = try? await api.find(projectId: project.id, query: needle), !Task.isCancelled {
            found = result.filter { $0.kind != .directory }.prefix(Self.resultLimit).map(\.path)
        }
    }

    private func open(_ path: String) { workbench.preview(path: path) }

    @ViewBuilder
    private var results: some View {
        VStack(spacing: 0) {
            ForEach(found, id: \.self) { path in StartFileRow(path: path) { open(path) } }
            if found.isEmpty, !searching {
                Text("没有找到匹配的文件").font(RiffetFont.text(RiffetTextSize.xs)).foregroundStyle(palette.fg3).padding(.horizontal, Space.sm).padding(.vertical, Space.md)
            }
        }
    }

    // MARK: Cards

    private var cards: some View {
        // Two columns from 136 each, as the web's (`minmax(8.5rem, 1fr)`): three in a docked panel.
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 136), spacing: Space.sm, alignment: .top)], alignment: .leading, spacing: Space.sm) {
            ForEach(views) { view in
                StartCard(symbol: view.symbol, title: view.title) {
                    if view.tab == .changes { changeCounts }
                } action: { workbench.showInspector(view.tab) }
            }
            if offersShell {
                StartCard(symbol: "terminal", title: String(localized: "终端")) {
                    EmptyView()
                } action: { Task { await dock.openShell(projectId: project.id, createNew: true) } }
                .disabled(dock.openingShell)
            }
        }
    }

    @ViewBuilder
    private var changeCounts: some View {
        if let git = GitStatusModel.model(for: project.id).status, !git.entries.isEmpty {
            let added = git.added?.int64Value ?? 0, removed = git.removed?.int64Value ?? 0
            if added > 0 || removed > 0 {
                HStack(spacing: Space.xs) {
                    Text(verbatim: "+\(Self.compact(added))").foregroundStyle(palette.success)
                    Text(verbatim: "−\(Self.compact(removed))").foregroundStyle(palette.danger)
                }
            } else {
                Text("\(git.entries.count) 个文件").foregroundStyle(palette.fg3)
            }
        }
    }

    // MARK: Lists

    @ViewBuilder
    private var runningShells: some View {
        let shells = untabbed
        if !shells.isEmpty {
            section("运行中的终端") {
                ForEach(shells, id: \.id) { shell in
                    StartShellRow(name: dock.name(of: shell), directory: shell.cwd.map { abbreviateHome($0) }) {
                        workbench.openInspectorTab(.terminal(shell.id))
                    } end: {
                        dock.requestEnd(shell.id, projectId: project.id)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var recentFiles: some View {
        let files = Array(recent.prefix(Self.recentLimit))
        if !files.isEmpty {
            section("最近") {
                ForEach(files, id: \.self) { path in StartFileRow(path: path) { open(path) } }
            }
        }
    }

    private func section<Content: View>(_ title: LocalizedStringKey, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: Space.xs) {
            Text(title).font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium)).foregroundStyle(palette.fg4).padding(.horizontal, Space.sm)
            VStack(spacing: 0) { content() }
        }
    }

    /// A count short enough for a card's corner: 4.5k past a thousand, as the web's `compactChanges`.
    private static func compact(_ value: Int64) -> String {
        guard value >= 1000 else { return value.formatted() }
        return (Double(value) / 1000).formatted(.number.precision(.fractionLength(0...1))) + "k"
    }
}

/// A view (or the terminal) as an overview card, the web's `QuickAction` `stacked`: on a filled card,
/// the icon above with no plate, the name at the foot and a short reading at the end of its line.
private struct StartCard<Meta: View>: View {
    let symbol: String
    let title: String
    @ViewBuilder let meta: Meta
    let action: () -> Void
    @Environment(\.palette) private var palette
    @State private var hovering = false

    var body: some View {
        let style = DisplayPreferences.shared.style
        Button(action: action) {
            // Icon at the top, name at the foot of a 76 card (the web's `justify-between`).
            VStack(alignment: .leading, spacing: Space.lg) {
                Image(icon: symbol).font(RiffetFont.text(RiffetTextSize.lg)).foregroundStyle(palette.fg2).frame(height: 18)
                HStack(alignment: .firstTextBaseline, spacing: Space.sm) {
                    Text(verbatim: title).font(.riffet(size: S(style.text.body))).foregroundStyle(palette.fg).lineLimit(1)
                    Spacer(minLength: 0)
                    meta.font(RiffetFont.text(RiffetTextSize.x2xs).monospacedDigit()).foregroundStyle(palette.fg3).lineLimit(1)
                }
            }
            .padding(Space.md)
            .frame(maxWidth: .infinity, minHeight: 76, alignment: .topLeading)
            .background(hovering ? palette.bgMuted : palette.bgSubtle, in: RoundedRectangle(cornerRadius: Radius.card, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: Radius.card, style: .continuous))
        }
        .buttonStyle(StartCardPress())
        .onHover { hovering = $0 }
    }
}

/// A card gives a little under the press (the web's `active:scale-[0.97]`).
private struct StartCardPress: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.97 : 1)
            .opacity(enabled ? 1 : 0.5)
            .animation(Motion.fast, value: configuration.isPressed) // perf-lint: allow only this card's press scale, not the panel
    }
}

private struct StartFileRow: View {
    let path: String
    let action: () -> Void
    @Environment(\.palette) private var palette
    @State private var hovering = false

    var body: some View {
        let name = (path as NSString).lastPathComponent
        let directory = (path as NSString).deletingLastPathComponent
        let style = DisplayPreferences.shared.style
        Button(action: action) {
            HStack(spacing: Space.xs + 2) {
                Image(icon: FileSymbols.symbol(name)).font(RiffetFont.text(RiffetTextSize.sm)).foregroundStyle(palette.fg3).frame(width: 18)
                Text(verbatim: name).font(.riffet(size: S(style.text.body))).foregroundStyle(palette.fg).lineLimit(1).layoutPriority(1)
                if !directory.isEmpty {
                    Text(verbatim: directory).font(.riffet(size: S(style.text.secondary))).foregroundStyle(palette.fg4).lineLimit(1).truncationMode(.head)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, Space.sm)
            .frame(height: 30)
            .background(hovering ? palette.bgHover : .clear, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
    }
}

private struct StartShellRow: View {
    let name: String
    let directory: String?
    let action: () -> Void
    let end: () -> Void
    @Environment(\.palette) private var palette
    @State private var hovering = false

    var body: some View {
        let style = DisplayPreferences.shared.style
        HStack(spacing: Space.xs) {
            Button(action: action) {
                HStack(spacing: Space.xs + 2) {
                    Image(icon: "terminal").font(RiffetFont.text(RiffetTextSize.sm)).foregroundStyle(palette.fg3).frame(width: 18)
                    Text(verbatim: name).font(.riffet(size: S(style.text.body))).foregroundStyle(palette.fg).lineLimit(1).layoutPriority(1)
                    if let directory {
                        Text(verbatim: directory).font(.riffet(size: S(style.text.secondary))).foregroundStyle(palette.fg4).lineLimit(1).truncationMode(.head)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if hovering {
                Button(action: end) { Image(icon: "xmark").font(RiffetFont.text(RiffetTextSize.x2xs)) }
                    .buttonStyle(IconButtonStyle(size: 22))
                    .tip("结束终端")
            }
        }
        .padding(.horizontal, Space.sm)
        .frame(height: 30)
        .background(hovering ? palette.bgHover : .clear, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
        .onHover { hovering = $0 }
    }
}
