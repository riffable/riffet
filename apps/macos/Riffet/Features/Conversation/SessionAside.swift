import SwiftUI
import RiffetKit

/// The open transcript's scroll state, handed up to the overview column (the transcript owns it).
@MainActor
@Observable
final class TranscriptScrollLink {
    var scroll: TranscriptScrollState?
}

/// Puts the overview column (`SessionAside`) beside the conversation, and decides from the width
/// alone whether it shows: never from what the conversation holds, so a plan or a file arriving
/// cannot add or remove it. The conversation keeps one place in the stack either way.
struct SessionAsideHost: ViewModifier {
    let workbench: Workbench
    let session: Session
    let link: TranscriptScrollLink
    /// Whether the style and the reader's setting allow the column at all.
    let allowed: Bool
    /// The conversation's width that leaves the reading column its room beside the column.
    let needed: CGFloat
    @Binding var fits: Bool

    func body(content: Content) -> some View {
        HStack(spacing: 0) {
            content
            if allowed && fits {
                SessionAside(workbench: workbench, session: session, link: link)
                    .id(session.id)
                    .frame(width: SessionAside.width)
            }
        }
        .onGeometryChange(for: Bool.self) { $0.size.width >= needed } action: { fits = $0 }
    }
}

/// The wide layout's side column (the web's `SessionAside`): what the agent set out to do, where the
/// conversation has been, what runs beside it and what it produced.
struct SessionAside: View {
    static let width: CGFloat = 248
    private static let limit = 6
    private static let outputLimit = 8

    let workbench: Workbench
    let session: Session
    let link: TranscriptScrollLink
    @Environment(\.palette) private var palette
    @State private var planExpanded = false
    @State private var outputsExpanded = false
    @State private var outputTarget: OutputTarget?
    @State private var selectedTurn: String?
    @State private var scoped: (turn: String, data: ScopedSessionOutputs)?
    @State private var loadError: String?
    @State private var revision = 0
    @State private var undoing = false
    @Environment(\.covered) private var covered

    private var turnsWithOutputs: [TurnTick] {
        guard let scroll = link.scroll, scroll.sessionId == session.id else { return [] }
        return scroll.turns.filter { $0.sourceTurn != nil }
    }

    private var outputKey: String {
        "\(session.id)|\(selectedTurn ?? "")|\(workbench.working)|\(covered)|\(revision)"
    }

    private func loadOutputs() async {
        guard !covered, let turn = selectedTurn, let api = workbench.host.api else { return }
        loadError = nil
        scoped = nil
        do {
            let result = try await api.sessionOutputsForTurn(id: session.id, lane: "main", turn: turn)
            guard !Task.isCancelled, selectedTurn == turn else { return }
            if let result { scoped = (turn, result) }
            else { loadError = String(localized: "无法读取此回合的产出") }
        } catch {
            if !Task.isCancelled, selectedTurn == turn { loadError = error.riffetMessage }
        }
    }

    var body: some View {
        let goal = workbench.goal
        let todos = workbench.todos
        let scroll = link.scroll.flatMap { $0.sessionId == session.id ? $0 : nil }
        let outputs = selectedTurn == nil ? workbench.outputs : (scoped?.turn == selectedTurn ? scoped?.data.items ?? [] : [])
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                if goal != nil || !todos.isEmpty { plan(goal: goal, todos: todos) }
                if let scroll, !scroll.turns.isEmpty { turns(scroll) }
                if let member = workbench.foregroundMember(session) {
                    MemberRunsSection(workbench: workbench, member: member)
                        .id(member.id)
                }
                SessionWorkActions(workbench: workbench)
                if !outputs.isEmpty || selectedTurn != nil || turnsWithOutputs.count > 1 { self.outputs(outputs) }
            }
            // The first section's hairline is pulled out of the scroll view's top edge.
            .padding(.top, -1)
            .padding(.leading, Space.xs)
            .padding(.trailing, Space.md)
            .padding(.bottom, Space.lg)
        }
        .scrollIndicators(.hidden)
        .padding(.top, Space.sm)
        .task(id: outputKey) { await loadOutputs() }
        .sheet(isPresented: $undoing) {
            if let turn = selectedTurn, let api = workbench.host.api {
                let target = session
                GroupUndoSheet(title: Text("撤销本回合的文件改动"), isCurrent: {
                    workbench.host.api === api && selectedTurn == turn && workbench.selected?.id == target.id &&
                    workbench.selected?.projectId == target.projectId && workbench.isObjectServerAvailable(target.id) && !workbench.working
                }, prepare: {
                    try await api.prepareTurnUndo(projectId: target.projectId, sessionId: target.id, lane: "main", turn: turn)
                }) { result in
                    revision += 1
                    workbench.sessionMenuToast = .success(String(localized: "已撤销 \(result.count) 个文件的改动"))
                }
                .id([target.id, target.projectId, turn])
            }
        }
        .sheet(item: $outputTarget) { target in
            SessionOutputSheet(workbench: workbench, sessionId: session.id, path: target.path, turn: selectedTurn) {
                FileOpener.activate(path: target.route.openPath, line: nil, projectId: target.route.projectId, workbench: workbench)
            }
        }
    }

    // MARK: Plan

    private func plan(goal: SessionGoal?, todos: [TodoEntry]) -> some View {
        let settled: (TodoEntry) -> Bool = { $0.status == .completed }
        let folds = todos.count > Self.limit && !planExpanded
        let shown = folds ? Array(todos.filter { !settled($0) }.prefix(Self.limit)) : todos
        let hidden = folds ? todos.filter { !settled($0) }.count - shown.count : 0
        return InfoSection(title: String(localized: "计划"), meta: todos.isEmpty ? goal.map { goalStatusLabel(goal: $0) } : todoProgress(entries: todos)) {
            if let goal {
                let blocked = goal.status == "blocked"
                VStack(alignment: .leading, spacing: Space.xs) {
                    Text(goal.objective).font(RiffetFont.label).foregroundStyle(blocked ? palette.warning : palette.fg2).lineLimit(4)
                    if blocked, let reason = goal.reason, !reason.isEmpty {
                        Text(reason).font(RiffetFont.caption).foregroundStyle(palette.warning).lineLimit(3)
                    }
                }
                .padding(.horizontal, Space.sm)
                .padding(.vertical, Space.xs)
            }
            VStack(alignment: .leading, spacing: 5) {
                ForEach(shown.indices, id: \.self) { TodoRow(entry: shown[$0]) }
            }
            .padding(.horizontal, Space.sm)
            .padding(.vertical, Space.xs)
            if hidden > 0 {
                foldButton(String(localized: "还有 \(hidden) 项")) { planExpanded = true }
            } else if planExpanded, todos.count > Self.limit {
                foldButton(String(localized: "收起")) { planExpanded = false }
            }
        }
    }

    // MARK: Turns

    private func turns(_ scroll: TranscriptScrollState) -> some View {
        let turns = scroll.turns
        let active = scroll.activeTurn
        return InfoSection(title: String(localized: "本会话"), count: turns.count) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(turns.indices, id: \.self) { index in
                            Button {
                                scroll.controller?.scroll(to: nativeString(turns[index].rowKey), center: false, animated: true)
                            } label: {
                                HStack(alignment: .firstTextBaseline, spacing: Space.sm) {
                                    Text("\(index + 1)").font(.riffet(size: S(11)).monospacedDigit())
                                        .foregroundStyle(index == active ? palette.accent : palette.fg4)
                                        .frame(width: 16, alignment: .leading)
                                    Text(turns[index].preview).font(.riffet(size: S(13), weight: index == active ? .medium : .regular))
                                        .foregroundStyle(index == active ? palette.fg : palette.fg3).lineLimit(1)
                                    Spacer(minLength: 0)
                                }
                                .padding(.horizontal, Space.sm)
                                .frame(height: 26)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(HoverRowStyle(radius: 8))
                            .id(index)
                        }
                    }
                }
                .scrollIndicators(.hidden)
                .frame(maxHeight: 240)
                .fixedSize(horizontal: false, vertical: true)
                .onChange(of: active) { _, active in proxy.scrollTo(active) }
            }
        }
    }

    // MARK: Outputs

    private func outputs(_ outputs: [SessionOutput]) -> some View {
        let routes = outputs.map { route($0) }
        let paths = routes.map(\.labelPath)
        let labels = shortOutputLabels(paths)
        let shown = outputsExpanded ? outputs : Array(outputs.prefix(Self.outputLimit))
        return InfoSection(
            title: String(localized: "产出"),
            count: selectedTurn == nil ? outputs.count : Int(scoped?.data.total ?? 0),
            hint: String(localized: "按本会话编辑工具与命令观测统计净改动；同工作区并行改动可能影响准确度，完整变更请看工作区 Git。")
        ) {
            if !turnsWithOutputs.isEmpty || selectedTurn != nil {
                HStack(spacing: Space.xs) {
                    Menu {
                        Button("全部回合") { selectTurn(nil) }
                        ForEach(turnsWithOutputs, id: \.rowKey) { turn in
                            Button(turn.preview) { selectTurn(turn.sourceTurn) }
                        }
                    } label: {
                        Text(turnsWithOutputs.first { $0.sourceTurn == selectedTurn }?.preview ??
                             (selectedTurn == nil ? String(localized: "全部回合") : String(localized: "所选回合")))
                            .lineLimit(1)
                    }
                    .menuStyle(.borderlessButton)
                    if selectedTurn != nil, !outputs.isEmpty, !workbench.working {
                        Button("预览撤销") { undoing = true }
                            .buttonStyle(ChipButtonStyle())
                            .disabled(!workbench.isObjectServerAvailable(session.id))
                    }
                }
                .padding(.horizontal, Space.sm)
                if selectedTurn != nil {
                    if let loadError {
                        SettingsErrorText(message: loadError, retry: { revision += 1 })
                    } else if scoped?.turn != selectedTurn { Spinner(size: .mini) }
                    else if outputs.isEmpty { Text("此回合没有文件改动").font(RiffetFont.caption).foregroundStyle(palette.fg3) }
                }
            }
            ForEach(Array(shown.enumerated()), id: \.element.path) { index, output in
                let route = routes[index]
                let path = paths[index]
                let name = (path as NSString).lastPathComponent
                let label = labels[index]
                let status = output.status ?? (output.created ? "created" : "modified")
                Button {
                    if output.hasSnapshotDiff { outputTarget = OutputTarget(path: output.path, route: route) }
                    else { FileOpener.activate(path: route.openPath, line: nil, projectId: route.projectId, workbench: workbench) }
                } label: {
                    HStack(spacing: Space.sm) {
                        Image(icon: FileSymbols.symbol(name))
                            .font(RiffetFont.caption)
                            .foregroundStyle(palette.fg4)
                            .frame(width: 16)
                            .accessibilityHidden(true)
                        Text(label).font(.riffet(size: S(12), design: .monospaced))
                            .foregroundStyle(status == "deleted" ? palette.fg4 : palette.fg2)
                            .strikethrough(status == "deleted")
                            .lineLimit(1).truncationMode(.middle)
                        Spacer(minLength: Space.xs)
                        HStack(spacing: 6) {
                            if status == "created" { Text("新建").foregroundStyle(palette.fg4) }
                            if status == "deleted" { Text("已删除").foregroundStyle(palette.fg4) }
                            if output.binary { Text("二进制").foregroundStyle(palette.fg4) }
                            if !output.binary && output.added > 0 { Text(verbatim: "+\(output.added)").foregroundStyle(palette.success) }
                            if !output.binary && output.removed > 0 { Text(verbatim: "−\(output.removed)").foregroundStyle(palette.danger) }
                        }
                        .font(.riffet(size: S(11)).monospacedDigit())
                        .fixedSize()
                    }
                    .padding(.horizontal, Space.sm)
                    .frame(height: 28)
                    .contentShape(Rectangle())
                }
                .buttonStyle(HoverRowStyle(radius: 8))
                .tip(path)
            }
            if outputs.count > Self.outputLimit {
                foldButton(outputsExpanded ? String(localized: "收起") : String(localized: "还有 \(outputs.count - Self.outputLimit) 个文件")) { outputsExpanded.toggle() }
            }
        }
    }

    /// Where an output's path is displayed and which checkout opens it. `SessionOutput` carries no
    /// source-project field, so an absolute path is matched to the registered project (including a
    /// called Agent's worktree) that owns it; a relative path stays on the session's project.
    private func selectTurn(_ turn: String?) {
        guard turn != selectedTurn else { return }
        selectedTurn = turn
        loadError = nil
        scoped = nil
        outputTarget = nil
        outputsExpanded = false
    }

    private struct OutputRoute {
        let labelPath: String
        let openPath: String
        let projectId: String
    }

    private struct OutputTarget: Identifiable {
        let path: String
        let route: OutputRoute
        var id: String { path }
    }

    private func route(_ output: SessionOutput) -> OutputRoute {
        let raw = output.path
        if raw.hasPrefix("/"), let owner = workbench.project(owningPath: raw, inProject: session.projectId) {
            let relative = stripRoot(text: raw, root: owner.cwd)
            return OutputRoute(labelPath: relative, openPath: relative, projectId: owner.id)
        }
        let root = workbench.project(session.projectId)?.cwd
        let relative = stripRoot(text: raw, root: root)
        return OutputRoute(labelPath: relative, openPath: relative, projectId: session.projectId)
    }

    /// Shows the file name when unique, or adds parent segments when multiple outputs share a basename.
    private func shortOutputLabels(_ paths: [String]) -> [String] {
        let split = paths.map { $0.split(separator: "/").map(String.init) }
        var counts: [String: Int] = [:]
        for parts in split {
            if let base = parts.last { counts[base, default: 0] += 1 }
        }
        return zip(paths, split).map { path, parts in
            guard let base = parts.last else { return path }
            if (counts[base] ?? 0) <= 1 || parts.count <= 1 { return base }
            return parts.suffix(2).joined(separator: "/")
        }
    }

    private func foldButton(_ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                Text(title).font(RiffetFont.caption).foregroundStyle(palette.fg3)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, Space.sm)
            .frame(height: 26)
            .contentShape(Rectangle())
        }
        .buttonStyle(HoverRowStyle(radius: 8))
    }
}

private struct SessionOutputSheet: View {
    let workbench: Workbench
    let sessionId: String
    let path: String
    let turn: String?
    let openFile: () -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var index = 0
    @State private var diff: SessionOutputDiff?
    @State private var error: String?

    var body: some View {
        let segments = diff?.displaySegments ?? []
        let segment = segments.indices.contains(index) ? segments[index] : nil
        SheetScaffold(
            Text(verbatim: (path as NSString).lastPathComponent),
            detail: Text(verbatim: (path as NSString).deletingLastPathComponent),
            width: .content,
            surface: .flush,
            primary: SheetAction("完成") { dismiss() },
            cancelTitle: nil,
            content: {
                VStack(spacing: Space.sm) {
                    if let segment {
                        if segment.binary {
                            ContentUnavailableView(GitCopy.binaryFile, icon: "doc")
                        } else if let before = segment.before, let after = segment.after {
                            FullDiffView(before: before, after: after).id(index)
                        } else {
                            ContentUnavailableView(String(localized: "无法预览"), icon: "doc")
                        }
                    } else if let error {
                        GitInlineError(message: error)
                    } else { Spinner(size: .regular) }
                    if diff?.incomplete == true {
                        Text("部分改动缺少快照").font(RiffetFont.caption).foregroundStyle(palette.fg3)
                    }
                }
                // Same content height as the read-only visualization preview.
                .frame(maxWidth: .infinity, minHeight: 300, idealHeight: 560, maxHeight: .infinity)
                .background(palette.bg)
            },
            leading: {
                if segments.count > 1 {
                    Button { index -= 1 } label: { Image(icon: "chevron.left") }
                        .buttonStyle(IconButtonStyle()).tip("上一个").accessibilityLabel("上一个").disabled(index == 0)
                    Text(verbatim: "\(index + 1) / \(segments.count)").font(RiffetFont.caption.monospacedDigit())
                    Button { index += 1 } label: { Image(icon: "chevron.right") }
                        .buttonStyle(IconButtonStyle()).tip("下一个").accessibilityLabel("下一个").disabled(index + 1 >= segments.count)
                }
                Button("查看文件") { dismiss(); openFile() }.buttonStyle(ChipButtonStyle())
            }
        )
        .task(id: path) {
            guard let api = workbench.host.api else {
                error = String(localized: "无法预览")
                return
            }
            do {
                let loaded = try await api.sessionOutputDiff(id: sessionId, path: path, lane: turn == nil ? nil : "main", turn: turn)
                guard !Task.isCancelled else { return }
                diff = loaded
                if loaded == nil { error = String(localized: "无法预览") }
            } catch {
                guard !Task.isCancelled else { return }
                self.error = gitMessage(error)
            }
        }
    }
}
