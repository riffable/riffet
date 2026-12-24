import AppKit
import SwiftUI
import RiffetKit

/// Native Processes & Ports sheet mirroring Web `TerminalProcessesDialog.tsx` on `SheetScaffold`
/// (`macos.md` §4.2): live process tree with indentation, RSS / cgroup memory, listening ports, and
/// `SIGINT` / `SIGTERM` / `SIGKILL` delivery with instance verification and confirmation for `SIGKILL`.
struct TerminalProcessesSheet: View {
    enum SignalTarget: String, CaseIterable, Hashable {
        case foreground
        case tree
    }

    private struct ProcessRow: Identifiable {
        let process: TerminalProcessNode
        let depth: Int
        var id: String { "\(process.pid):\(process.start)" }
    }

    private struct Feedback: Equatable {
        let tone: NoticeBar<EmptyView>.Tone
        let symbol: String
        let text: String
    }

    let workbench: Workbench
    let terminalId: String
    let title: String

    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @Environment(\.displayScale) private var scale
    @State private var summary: TerminalProcessSummary?
    @State private var errorMessage: String?
    @State private var feedback: Feedback?
    @State private var loading = true
    @State private var target: SignalTarget = .foreground
    @State private var sending: String?
    @State private var confirmKill = false
    @State private var refreshNonce = 0
    @State private var loadGeneration = 0

    private static let signals = ["SIGINT", "SIGTERM", "SIGKILL"]

    private var rows: [ProcessRow] {
        Self.orderedRows(from: summary?.processes ?? [])
    }

    private var canSignal: Bool {
        summary?.alive == true && summary?.terminalId == terminalId
    }

    var body: some View {
        SheetScaffold(
            Text("进程与端口"),
            detail: title.isEmpty ? nil : Text(verbatim: title),
            width: .content,
            primary: SheetAction("关闭") { dismiss() },
            cancelTitle: nil,
            busy: sending != nil
        ) {
            VStack(alignment: .leading, spacing: Space.md) {
                if let errorMessage {
                    NoticeBar(tone: .warning, symbol: "exclamationmark.triangle", text: errorMessage) { EmptyView() }
                }
                if let feedback {
                    NoticeBar(tone: feedback.tone, symbol: feedback.symbol, text: feedback.text) { EmptyView() }
                }
                if loading, summary == nil {
                    HStack {
                        Spacer()
                        Spinner(size: .small)
                        Spacer()
                    }
                    .padding(.vertical, Space.xl)
                    .accessibilityLabel("正在读取进程")
                }
                if let summary {
                    summaryBar(summary)
                    if let oom = summary.cgroupOomKills?.int64Value, oom > 0 {
                        NoticeBar(
                            tone: .warning,
                            symbol: "exclamationmark.triangle",
                            text: String(localized: "因内存不足终止进程 \(oom) 次")
                        ) { EmptyView() }
                    }
                    if !summary.listeningPorts.isEmpty {
                        portsSection(summary.listeningPorts)
                    }
                    processTreeSection(summary)
                }
            }
        } leading: {
            if canSignal {
                signalControls
            }
        }
        .task(id: "\(terminalId)|\(refreshNonce)") {
            await loadProcesses()
        }
        .confirmSheet(
            "强制结束进程？",
            isPresented: $confirmKill,
            message: target == .foreground
                ? Text("前台进程会立即退出，未保存的数据可能丢失。")
                : Text("所有子进程会立即退出，未保存的数据可能丢失。"),
            action: SheetAction("强制结束", kind: .danger) {
                Task { await sendSignal("SIGKILL") }
            }
        )
    }

    // MARK: - Sections

    private func summaryBar(_ summary: TerminalProcessSummary) -> some View {
        HStack(spacing: Space.md) {
            Text("\(summary.processCount) 个进程")
                .font(RiffetFont.caption.monospacedDigit())
                .foregroundStyle(palette.fg2)
            Text("常驻内存 \(Self.formatMemory(summary.totalRssBytes))")
                .font(RiffetFont.caption.monospacedDigit())
                .foregroundStyle(palette.fg2)
            if let cgroup = summary.cgroupMemoryBytes?.int64Value {
                Text("控制组内存 \(Self.formatMemory(cgroup))")
                    .font(RiffetFont.caption.monospacedDigit())
                    .foregroundStyle(palette.fg2)
            }
            Spacer(minLength: Space.sm)
            Button {
                feedback = nil
                refreshNonce += 1
            } label: {
                if loading {
                    Spinner(size: .mini)
                } else {
                    Image(icon: "arrow.clockwise").font(RiffetFont.caption)
                }
            }
            .buttonStyle(IconButtonStyle())
            .disabled(loading || sending != nil)
            .tip("刷新进程")
            .accessibilityLabel("刷新进程")
        }
    }

    private func portsSection(_ ports: [TerminalListeningPort]) -> some View {
        FlowLayout(spacing: Space.xs) {
            ForEach(Array(ports.enumerated()), id: \.offset) { _, entry in
                portBadge(entry)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("监听端口")
    }

    @ViewBuilder
    private func portBadge(_ entry: TerminalListeningPort) -> some View {
        let content = HStack(spacing: Space.xs) {
            Text(verbatim: ":\(entry.port)")
                .font(RiffetFont.codeSmall.monospacedDigit())
                .foregroundStyle(palette.fg)
            if !entry.processName.isEmpty {
                Text(verbatim: entry.processName)
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg3)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, Space.sm)
        .padding(.vertical, Space.xs)
        .background(palette.bgSubtle, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                .strokeBorder(palette.line, lineWidth: 1 / scale)
        )

        if workbench.isOnThisMac(workbench.currentProjectId), workbench.host.api?.serverOf(objectId: terminalId) == nil, let url = URL(string: "http://127.0.0.1:\(entry.port)") {
            Button { NSWorkspace.shared.open(url) } label: { content }
                .buttonStyle(.plain)
                .tip(String(localized: "打开端口 \(entry.port)"))
                .accessibilityLabel(String(localized: "打开端口 \(entry.port)"))
        } else {
            content
                .tip(entry.processName.isEmpty ? ":\(entry.port)" : ":\(entry.port) · \(entry.processName)")
        }
    }

    @ViewBuilder
    private func processTreeSection(_ summary: TerminalProcessSummary) -> some View {
        if rows.isEmpty {
            ContentUnavailableView {
                Label(
                    summary.alive ? String(localized: "未读取到终端进程") : String(localized: "终端已退出"),
                    icon: "waveform.path.ecg"
                )
            }
            .padding(.vertical, Space.lg)
        } else {
            VStack(spacing: 0) {
                ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                    if index > 0 {
                        Rectangle()
                            .fill(palette.line)
                            .frame(height: 1 / scale)
                            .padding(.horizontal, Space.md)
                    }
                    processRowView(row)
                }
            }
            .background(palette.bgElevated, in: RoundedRectangle(cornerRadius: Radius.card, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: Radius.card, style: .continuous)
                    .strokeBorder(palette.line, lineWidth: 1 / scale)
            )
            .accessibilityElement(children: .contain)
            .accessibilityLabel("进程树")
        }
    }

    private func processRowView(_ row: ProcessRow) -> some View {
        let process = row.process
        let isForeground = process.isForeground?.boolValue == true
        let indent = CGFloat(min(row.depth, 4)) * Space.md
        return HStack(spacing: Space.sm) {
            if row.depth > 0 {
                Image(icon: "arrow.turn.down.right")
                    .font(RiffetFont.footnote)
                    .foregroundStyle(palette.fg4)
                    .accessibilityHidden(true)
            }
            Text(verbatim: "\(process.pid)")
                .font(RiffetFont.codeSmall.monospacedDigit())
                .foregroundStyle(palette.fg3)
                .fixedSize()
            VStack(alignment: .leading, spacing: Space.xxs) {
                HStack(spacing: Space.xs) {
                    Text(verbatim: process.name)
                        .font(isForeground ? RiffetFont.barTitle : RiffetFont.label)
                        .foregroundStyle(palette.fg)
                        .lineLimit(1)
                    if isForeground {
                        Text("前台")
                            .font(RiffetFont.footnote)
                            .foregroundStyle(palette.accent)
                            .padding(.horizontal, Space.xs)
                            .padding(.vertical, Space.xxs)
                            .background(
                                palette.accentSoft,
                                in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                            )
                    }
                }
                if let command = process.command, !command.isEmpty {
                    Text(verbatim: command)
                        .font(RiffetFont.codeSmall)
                        .foregroundStyle(palette.fg3)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .tip(command)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Text(verbatim: Self.formatMemory(process.rssBytes))
                .font(RiffetFont.caption.monospacedDigit())
                .foregroundStyle(palette.fg3)
                .fixedSize()
        }
        .padding(.leading, Space.md + indent)
        .padding(.trailing, Space.md)
        .padding(.vertical, Space.sm)
    }

    private var signalControls: some View {
        HStack(spacing: Space.sm) {
            SegmentedTrack(selection: $target) {
                Text("前台进程").tag(SignalTarget.foreground)
                Text("子进程树").tag(SignalTarget.tree)
            }
            .disabled(sending != nil)
            .accessibilityLabel("信号目标")

            ForEach(Self.signals, id: \.self) { signal in
                Button {
                    if signal == "SIGKILL" {
                        confirmKill = true
                    } else {
                        Task { await sendSignal(signal) }
                    }
                } label: {
                    HStack(spacing: Space.xs) {
                        if sending == signal { Spinner(size: .mini) }
                        Text(verbatim: signal)
                    }
                }
                .buttonStyle(SolidButtonStyle(kind: signal == "SIGKILL" ? .danger : .secondary))
                .disabled(sending != signal && (loading || sending != nil || errorMessage != nil))
            }
        }
    }

    // MARK: - Data & Actions

    private func loadProcesses() async {
        loadGeneration += 1
        let generation = loadGeneration
        let targetId = terminalId
        loading = true
        errorMessage = nil
        defer {
            if generation == loadGeneration { loading = false }
        }
        guard let api = workbench.host.api else {
            errorMessage = String(localized: "服务器未连接，请稍后重试")
            return
        }
        do {
            let loaded = try await api.terminalProcesses(id: targetId)
            guard !Task.isCancelled, generation == loadGeneration, targetId == terminalId else { return }
            summary = loaded
        } catch is CancellationError {
            return
        } catch {
            guard generation == loadGeneration, targetId == terminalId else { return }
            errorMessage = error.riffetStatus == 404
                ? String(localized: "此服务器没有提供终端进程信息")
                : error.riffetMessage
        }
    }

    private func sendSignal(_ signal: String) async {
        // Verify we are signaling the exact live terminal instance shown in the sheet.
        guard sending == nil, let current = summary, current.alive, current.terminalId == terminalId else { return }
        guard let api = workbench.host.api else {
            feedback = Feedback(tone: .warning, symbol: "exclamationmark.triangle", text: String(localized: "服务器未连接，请稍后重试"))
            return
        }
        let targetId = terminalId
        let signalTarget = target.rawValue
        sending = signal
        feedback = nil
        defer { sending = nil }
        do {
            let result = try await api.signalTerminal(id: targetId, signal: signal, target: signalTarget)
            guard targetId == terminalId else { return }
            if result.signaled == 0 && result.failed == 0 {
                feedback = Feedback(tone: .neutral, symbol: "info.circle", text: String(localized: "没有可发送信号的进程"))
            } else if result.failed > 0 {
                feedback = Feedback(
                    tone: .warning,
                    symbol: "exclamationmark.triangle",
                    text: String(localized: "未能向 \(result.failed) 个进程发送信号")
                )
            }
            refreshNonce += 1
        } catch {
            guard targetId == terminalId else { return }
            feedback = Feedback(tone: .warning, symbol: "exclamationmark.triangle", text: error.riffetMessage)
            refreshNonce += 1
        }
    }

    /// DFS tree traversal matching Web `TerminalProcessesDialog.tsx#processRows`.
    private static func orderedRows(from processes: [TerminalProcessNode]) -> [ProcessRow] {
        var children: [Int64: [TerminalProcessNode]] = [:]
        var byPid: Set<Int64> = []
        byPid.reserveCapacity(processes.count)
        for process in processes {
            byPid.insert(process.pid)
            children[process.ppid, default: []].append(process)
        }
        var ordered: [ProcessRow] = []
        ordered.reserveCapacity(processes.count)
        var seen: Set<Int64> = []
        seen.reserveCapacity(processes.count)

        func walk(_ root: TerminalProcessNode) {
            var stack: [ProcessRow] = [ProcessRow(process: root, depth: 0)]
            while let row = stack.popLast() {
                guard seen.insert(row.process.pid).inserted else { continue }
                ordered.append(row)
                if let descendants = children[row.process.pid] {
                    for child in descendants.reversed() {
                        stack.append(ProcessRow(process: child, depth: row.depth + 1))
                    }
                }
            }
        }

        for process in processes where !byPid.contains(process.ppid) {
            walk(process)
        }
        for process in processes where !seen.contains(process.pid) {
            walk(process)
        }
        return ordered
    }

    private static func formatMemory(_ bytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: bytes, countStyle: .memory)
    }
}
