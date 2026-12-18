import SwiftUI
import RiffetKit

/// Small insets derived from the shared iPhone metrics so the sheet adds no raw spacing tokens.
private enum THMetrics {
    static let rowVertical = RiffetMetrics.floatingGap / 2
    static let badgeHorizontal = RiffetMetrics.floatingGap * 3 / 4
    static let badgeVertical = RiffetMetrics.floatingGap / 4
    static let badgeRadius = RiffetMetrics.selectionRadius
}

/// Standalone terminal history: full-scrollback server search with positions and line content,
/// plus the OSC 133 command-block timeline. `api` is already routed to the server that owns
/// `terminalID`, so this sheet never resolves servers itself.
struct TerminalHistorySheet: View {
    let api: RiffetApi
    let terminalID: String

    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette

    private enum Tab: Int { case search, commands }
    @State private var tab: Tab = .search

    @State private var query = ""
    @State private var searchFocused = false
    @State private var searching = false
    @State private var searchError: String?
    @State private var totalMatches = 0
    @State private var truncated = false
    @State private var matches: [HistoryMatch] = []

    @State private var blocks: [TerminalCommandBlock] = []
    @State private var commandsLoading = false
    @State private var commandsError: String?

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("", selection: $tab) {
                    Text(THL10n.text("搜索")).tag(Tab.search)
                    Text(THL10n.text("命令")).tag(Tab.commands)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, RiffetMetrics.pageInset)
                .padding(.top, RiffetMetrics.floatingGap)
                .padding(.bottom, RiffetMetrics.floatingGap / 2)

                if tab == .search {
                    searchPane
                } else {
                    commandsPane
                }
            }
            .navigationTitle(THL10n.text("搜索与命令历史"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(action: { dismiss() }) { Text(THL10n.text("关闭")) }
                }
                if tab == .commands {
                    ToolbarItem(placement: .primaryAction) {
                        Button(action: { Task { await loadCommands() } }) {
                            Image(systemName: "arrow.clockwise")
                        }
                        .disabled(commandsLoading)
                    }
                }
            }
            .task { await loadCommands() }
        }
    }

    // MARK: - Search

    private var searchPane: some View {
        VStack(spacing: 0) {
            RiffetSearchBar(
                prompt: THL10n.text("搜索终端输出"),
                text: $query,
                focused: $searchFocused
            )
            .padding(.horizontal, RiffetMetrics.groupInset - RiffetMetrics.floatingGap)
            .padding(.bottom, RiffetMetrics.floatingGap / 2)

            if let searchError {
                RiffetNotice(kind: .error, message: searchError)
                    .padding(.horizontal, RiffetMetrics.pageInset)
            }

            if searching && matches.isEmpty {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                RiffetList(inSheet: true) {
                    if searchError == nil && !query.trimmingCharacters(in: .whitespaces).isEmpty
                        && !searching && matches.isEmpty {
                        Section {
                            Text(THL10n.text("没有匹配"))
                                .riffetFont(.body).foregroundStyle(palette.fg3)
                        }
                    }
                    if !searching && totalMatches > 0 {
                        Section {
                            Text(THL10n.text("共 \(totalMatches) 个匹配"))
                                .riffetFont(.caption).foregroundStyle(palette.fg3)
                            if truncated {
                                Text(THL10n.text("仅显示前 \(matches.count) 个位置"))
                                    .riffetFont(.caption).foregroundStyle(palette.fg3)
                            }
                        }
                    }
                    Section {
                        ForEach(matches) { match in
                            SearchMatchRow(match: match, needle: query.trimmingCharacters(in: .whitespaces))
                        }
                    }
                }
            }
        }
        .task(id: query) { await runSearchDebounced() }
    }

    private func runSearchDebounced() async {
        let needle = query.trimmingCharacters(in: .whitespaces)
        guard !needle.isEmpty else {
            searching = false
            searchError = nil
            totalMatches = 0
            truncated = false
            matches = []
            return
        }
        try? await Task.sleep(for: .milliseconds(260))
        if Task.isCancelled { return }
        searching = true
        searchError = nil
        defer { if !Task.isCancelled { searching = false } }
        do {
            let result = try await api.searchTerminal(
                id: terminalID, query: needle, maxMatches: KotlinInt(int: 80)
            )
            try Task.checkCancellation()
            let resolved = await resolveLines(result.matches)
            try Task.checkCancellation()
            matches = result.matches.map { source in
                let row = Int(source.startRow)
                return HistoryMatch(
                    id: "\(row):\(Int(source.startCol))",
                    startRow: row,
                    startCol: Int(source.startCol),
                    line: resolved.lines[row],
                    onScreen: resolved.totalRows.map { row >= $0 } ?? false
                )
            }
            totalMatches = Int(result.totalMatches)
            truncated = result.truncated
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            searchError = error.riffetMessage
            matches = []
            totalMatches = 0
            truncated = false
        }
    }

    /// Fetches only the physical rows holding matches, merging nearby rows into one window.
    /// Windows are read sequentially so one search never fans out into dozens of requests.
    private func resolveLines(_ sources: [TerminalSearchMatch]) async -> (totalRows: Int?, lines: [Int: String]) {
        guard !sources.isEmpty else { return (0, [:]) }
        let probe = try? await api.readTerminalScrollback(
            id: terminalID, startRow: 0, rowCount: 0, mode: "plain", unwrap: false
        )
        guard let probe else { return (nil, [:]) }
        let totalRows = Int(probe.totalScrollbackRows)
        let wanted = Array(Set(sources.map { Int($0.startRow) }
            .filter { $0 >= 0 && $0 < totalRows })).sorted()
        guard !wanted.isEmpty else { return (totalRows, [:]) }

        var lines: [Int: String] = [:]
        for window in clusterWindows(wanted, totalRows: totalRows) {
            if Task.isCancelled { break }
            guard let range = try? await api.readTerminalScrollback(
                id: terminalID,
                startRow: Int32(window.start),
                rowCount: Int32(window.count),
                mode: "plain",
                unwrap: false
            ) else { continue }
            let text = range.data
                .replacingOccurrences(of: "\r\n", with: "\n")
                .replacingOccurrences(of: "\r", with: "\n")
            let returnedRows = Int(range.returnedRows)
            let lineCount = returnedRows > 0 ? returnedRows : window.count
            for (index, line) in text.components(separatedBy: "\n").enumerated() where index < lineCount {
                let row = window.start + index
                if row < totalRows { lines[row] = line }
            }
        }
        return (totalRows, lines)
    }

    // MARK: - Commands

    private var commandsPane: some View {
        VStack(spacing: 0) {
            if let commandsError {
                RiffetNotice(kind: .error, message: commandsError)
                    .padding(.horizontal, RiffetMetrics.pageInset)
            }
            if commandsLoading && blocks.isEmpty {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                RiffetList(inSheet: true) {
                    if blocks.isEmpty && commandsError == nil {
                        Section {
                            Text(THL10n.text("暂无命令记录"))
                                .riffetFont(.body).foregroundStyle(palette.fg3)
                        }
                    }
                    Section {
                        ForEach(blocks, id: \.id) { block in
                            CommandBlockRow(block: block)
                        }
                    }
                }
            }
        }
    }

    private func loadCommands() async {
        guard !commandsLoading else { return }
        commandsLoading = true
        commandsError = nil
        defer { commandsLoading = false }
        do {
            let fetched = try await api.listTerminalCommands(id: terminalID, limit: KotlinInt(int: 100))
            // The server returns the newest limit blocks oldest-first; drop the idle prompt block
            // (no command yet) and show executed commands newest first.
            blocks = fetched
                .filter { ($0.command ?? "").trimmingCharacters(in: .whitespaces).isEmpty == false }
                .reversed()
        } catch is CancellationError {
            return
        } catch {
            commandsError = error.riffetMessage
        }
    }
}

// MARK: - Rows

private struct HistoryMatch: Identifiable {
    let id: String
    let startRow: Int
    let startCol: Int
    let line: String?
    let onScreen: Bool
}

private struct SearchMatchRow: View {
    let match: HistoryMatch
    let needle: String
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .center, spacing: 8) {
                Text(THL10n.text("第 \(match.startRow + 1) 行 · 第 \(match.startCol + 1) 列"))
                    .riffetFont(.caption).foregroundStyle(palette.fg3)
                    .lineLimit(1)
                Spacer(minLength: 8)
                if match.onScreen {
                    Text(THL10n.text("当前屏幕"))
                        .riffetFont(.caption).foregroundStyle(palette.fg3)
                        .lineLimit(1)
                }
            }
            if let line = match.line, !line.isEmpty {
                Text(TerminalHistoryHighlight.snippet(line, needle: needle, mark: palette.warningSoft))
                    .riffetFont(.monoSmall).foregroundStyle(palette.fg2)
                    .lineLimit(3).truncationMode(.tail)
                    .textSelection(.enabled)
            }
        }
        .padding(.vertical, THMetrics.rowVertical)
    }
}

private struct CommandBlockRow: View {
    let block: TerminalCommandBlock
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .top, spacing: 8) {
                Text(block.command ?? block.cwd)
                    .riffetFont(.monoSmall).foregroundStyle(palette.fg)
                    .lineLimit(3).truncationMode(.tail)
                    .textSelection(.enabled)
                Spacer(minLength: 4)
                StatusBadge(status: block.status)
            }
            if let command = block.command, !command.isEmpty, !block.cwd.isEmpty {
                Text(block.cwd)
                    .riffetFont(.caption).foregroundStyle(palette.fg3)
                    .lineLimit(1).truncationMode(.middle)
            }
            Text(meta)
                .riffetFont(.caption).foregroundStyle(palette.fg3)
                .lineLimit(1)
        }
        .padding(.vertical, THMetrics.rowVertical)
    }

    private var meta: String {
        var parts: [String] = []
        let date = Date(timeIntervalSince1970: Double(block.startedAtMs) / 1000)
        parts.append(date.formatted(.dateTime.month(.abbreviated).day().hour().minute()
            .locale(AppLocalization.shared.locale)))
        if let duration = TerminalHistoryFormat.duration(block.durationMs?.int64Value) {
            parts.append(duration)
        }
        if let exitCode = block.exitCode?.int64Value {
            parts.append(THL10n.text("退出码 \(Int(exitCode))"))
        }
        return parts.joined(separator: " · ")
    }

    private func statusStyle(_ status: String) -> (label: String, color: Color) {
        switch status {
        case "completed": return (THL10n.text("已完成"), palette.success)
        case "failed": return (THL10n.text("失败"), palette.danger)
        case "running": return (THL10n.text("运行中"), palette.accent)
        default: return (status, palette.fg3)
        }
    }

    @ViewBuilder
    private func StatusBadge(status: String) -> some View {
        let style = statusStyle(status)
        Text(style.label)
            .riffetFont(.caption).foregroundStyle(style.color)
            .padding(.horizontal, THMetrics.badgeHorizontal)
            .padding(.vertical, THMetrics.badgeVertical)
            .background(style.color.opacity(0.14), in: RoundedRectangle(cornerRadius: THMetrics.badgeRadius, style: .continuous))
    }
}

// MARK: - Helpers

private enum TerminalHistoryFormat {
    static func duration(_ millis: Int64?) -> String? {
        guard let millis, millis > 0 else { return nil }
        let seconds = millis / 1000
        if seconds >= 60 { return "\(seconds / 60)m \(seconds % 60)s" }
        return "\(seconds)s"
    }
}

private enum TerminalHistoryHighlight {
    static func snippet(_ line: String, needle: String, mark: Color) -> AttributedString {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard !needle.isEmpty else { return AttributedString(trimmed) }
        let window: String
        if trimmed.count <= 140 {
            window = trimmed
        } else {
            let focusOffset = trimmed.range(of: needle, options: .caseInsensitive).map {
                trimmed.distance(from: trimmed.startIndex, to: $0.lowerBound)
            } ?? 0
            let half = 70
            var startOffset = max(0, focusOffset - half)
            var endOffset = min(trimmed.count, startOffset + 140)
            startOffset = max(0, endOffset - 140)
            let start = trimmed.index(trimmed.startIndex, offsetBy: startOffset)
            let end = trimmed.index(trimmed.startIndex, offsetBy: endOffset)
            window = (startOffset > 0 ? "…" : "") + String(trimmed[start..<end])
                + (endOffset < trimmed.count ? "…" : "")
        }
        var result = AttributedString(window)
        for range in allRanges(in: window, needle: needle) {
            guard let lower = AttributedString.Index(range.lowerBound, within: result),
                  let upper = AttributedString.Index(range.upperBound, within: result) else { continue }
            result[lower..<upper].backgroundColor = mark
        }
        return result
    }

    private static func allRanges(in text: String, needle: String) -> [Range<String.Index>] {
        guard !needle.isEmpty else { return [] }
        var result: [Range<String.Index>] = []
        var from = text.startIndex
        while from < text.endIndex,
              let found = text.range(of: needle, options: .caseInsensitive, range: from..<text.endIndex) {
            result.append(found)
            from = found.upperBound
        }
        return result
    }
}

/// Taking `String.LocalizationValue` keeps interpolated keys as `%lld` format strings.
private enum THL10n {
    static func text(_ key: String.LocalizationValue) -> String {
        String(localized: key, bundle: .riffet)
    }
}

/// Row clustering shared with the Android implementation: merge match rows within `gap` and add a
/// two-row context radius so nearby hits share one scrollback request.
private struct RowWindow { let start: Int; let count: Int }

private func clusterWindows(_ rows: [Int], totalRows: Int) -> [RowWindow] {
    guard !rows.isEmpty else { return [] }
    let gap = 24
    let radius = 2
    var windows: [RowWindow] = []
    var clusterStart = rows[0]
    var clusterEnd = rows[0]
    func flush() {
        let start = max(0, clusterStart - radius)
        let endExclusive = min(totalRows, clusterEnd + radius + 1)
        let count = endExclusive - start
        if count > 0 { windows.append(RowWindow(start: start, count: count)) }
    }
    for row in rows.dropFirst() {
        if row - clusterEnd <= gap {
            clusterEnd = row
        } else {
            flush()
            clusterStart = row
            clusterEnd = row
        }
    }
    flush()
    return windows
}
