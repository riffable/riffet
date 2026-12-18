import SwiftUI
import RiffetKit

struct TerminalProcessesSheet: View {
    let api: RiffetApi
    let terminalID: String
    @Environment(\.dismiss) private var dismiss
    @State private var summary: TerminalProcessSummary?
    @State private var tree = false
    @State private var pending: String?
    @State private var busy = false
    @State private var failure: String?
    @State private var outcome: TerminalSignalResult?

    private var target: String {
        tree ? String(localized: "子进程树", bundle: .riffet) : String(localized: "前台进程", bundle: .riffet)
    }

    var body: some View {
        NavigationStack {
            RiffetList(inSheet: true) {
                if let failure { Section { RiffetNotice(kind: .error, message: failure) } }
                if let outcome {
                    Section { Text(String(localized: "已发送 \(outcome.signaled)，失败 \(outcome.failed)", bundle: .riffet)) }
                }
                if let summary {
                    if !summary.complete {
                        Section { Text(String(localized: "部分进程或端口不可见", bundle: .riffet)) }
                    }
                    if !summary.listeningPorts.isEmpty {
                        Section(String(localized: "监听端口", bundle: .riffet)) {
                            ForEach(summary.listeningPorts, id: \.port) { port in
                                RiffetValueRow(label: port.processName, value: String(port.port), mono: true)
                            }
                        }
                    }
                    Section {
                        if summary.processes.isEmpty {
                            Text(String(localized: "没有运行中的进程", bundle: .riffet))
                        }
                        ForEach(summary.processes, id: \.pid) { process in
                            VStack(alignment: .leading) {
                                RiffetValueRow(label: "\(process.pid) · \(process.name)",
                                               value: ByteCountFormatter.string(fromByteCount: process.rssBytes, countStyle: .memory))
                                if let command = process.command, command != process.name {
                                    Text(verbatim: command).riffetFont(.monoSmall).lineLimit(2).textSelection(.enabled)
                                }
                            }
                        }
                    }
                    if summary.alive {
                        Section {
                            Picker(selection: $tree) {
                                Text(String(localized: "前台进程", bundle: .riffet)).tag(false)
                                Text(String(localized: "子进程树", bundle: .riffet)).tag(true)
                            } label: { Text(verbatim: target) }
                            .pickerStyle(.segmented)
                            ForEach(["SIGINT", "SIGTERM", "SIGKILL"], id: \.self) { signal in
                                Button(role: signal == "SIGKILL" ? .destructive : nil) { pending = signal } label: {
                                    Text(verbatim: signal)
                                }
                            }
                        }
                        .disabled(busy || failure != nil)
                    }
                } else if busy { ProgressView() }
            }
            .navigationTitle(String(localized: "终端进程", bundle: .riffet))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Button("刷新", systemImage: "arrow.clockwise") { Task { await refresh() } }.disabled(busy)
                }
            }
            .task(id: terminalID) { await refresh() }
            .alert(String(localized: "向\(target)发送 \(pending ?? "")？", bundle: .riffet),
                   isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }), presenting: pending) { signal in
                Button("发送", role: signal == "SIGINT" ? nil : .destructive) { Task { await refresh(signal) } }
                Button("取消", role: .cancel) {}
            } message: { signal in
                if signal == "SIGKILL" {
                    Text(String(localized: "进程会立即退出，未保存的工作可能丢失。", bundle: .riffet))
                }
            }
        }
    }

    @MainActor private func refresh(_ signal: String? = nil) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        failure = nil
        outcome = nil
        do {
            if let signal {
                outcome = try await api.signalTerminal(id: terminalID, signal: signal, target: tree ? "tree" : "foreground")
            }
            summary = try await api.terminalProcesses(id: terminalID)
        } catch is CancellationError {
            return
        } catch {
            failure = error.riffetMessage
        }
    }
}
