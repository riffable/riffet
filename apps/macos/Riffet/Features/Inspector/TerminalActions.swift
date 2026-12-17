import AppKit
import Foundation
import RiffetKit

/// Shared terminal actions for quoting output into the composer, reading recent command output,
/// and exporting terminal recordings (`TerminalPane.tsx` parity).
@MainActor
enum TerminalActions {
    struct LatestOutput {
        let text: String
        let command: String?
        let cwd: String?
    }

    /// Formats terminal text into the same Markdown block structure as Web `formatTerminalQuote`.
    static func formatQuote(label: String, cwd: String?, text: String, command: String? = nil) -> String {
        let source = [label, cwd]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .joined(separator: " · ")
        let body: String
        if let command = command?.trimmingCharacters(in: .whitespacesAndNewlines), !command.isEmpty {
            body = "$ \(command)\n\(text)"
        } else {
            body = text
        }
        var trimmed = body
        while let last = trimmed.last, last.isNewline || last == " " || last == "\t" {
            trimmed.removeLast()
        }
        let indented = trimmed
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { "    \($0)" }
            .joined(separator: "\n")
        return source.isEmpty ? indented : "\(source)\n\n\(indented)"
    }

    /// Fetches the latest completed/failed command metadata and recent unwrapped plain scrollback
    /// from the server. Always returns nil while password input is active.
    static func fetchRecentOutput(
        api: RiffetApi,
        terminalId: String,
        isPasswordInput: () -> Bool
    ) async throws -> LatestOutput? {
        guard !isPasswordInput() else { return nil }
        let blocks = (try? await api.listTerminalCommands(id: terminalId, limit: KotlinInt(int: 16))) ?? []
        guard !isPasswordInput() else { return nil }
        let latest = blocks.last { $0.status == "completed" || $0.status == "failed" }
        let probe = try await api.readTerminalScrollback(
            id: terminalId, startRow: 0, rowCount: 0, mode: "plain", unwrap: true
        )
        guard !isPasswordInput() else { return nil }
        let total = Int(probe.totalScrollbackRows)
        let window: Int32 = 160
        let start = Int32(max(0, total - Int(window)))
        let range = try await api.readTerminalScrollback(
            id: terminalId, startRow: start, rowCount: window, mode: "plain", unwrap: true
        )
        guard !isPasswordInput() else { return nil }
        let normalized = range.data.replacingOccurrences(of: "\r\n", with: "\n")
        let trimmed = normalized.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return LatestOutput(text: trimmed, command: latest?.command, cwd: latest?.cwd)
    }

    /// Downloads a terminal's asciicast recording over the authenticated `RiffetApi` client and
    /// writes it to the destination chosen by the user.
    static func saveRecording(api: RiffetApi, terminalId: String, suggestedName: String) async throws -> Bool {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedName.isEmpty ? "terminal.cast" : suggestedName
        panel.canCreateDirectories = true
        guard panel.runModal() == .OK, let destination = panel.url else { return false }
        let bytes = try await api.downloadTerminalRecording(
            id: terminalId,
            maxBytes: BudgetsKt.TERMINAL_BUDGET_RECORDING_MAX_BYTES
        )
        let data = dataFromByteArray(bytes: bytes)
        try data.write(to: destination, options: .atomic)
        NSWorkspace.shared.activateFileViewerSelecting([destination])
        return true
    }
}
