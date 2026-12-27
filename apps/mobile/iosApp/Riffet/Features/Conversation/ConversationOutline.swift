import SwiftUI
import RiffetKit

/// A picker sheet of the conversation's prompts (mobile.md §2.5): reads full `/outline` turns when
/// available so long sessions can jump across windows, falling back to the resident window's turns.
struct ConversationOutlineSheet: View {
    let fullTurns: [TurnOutlineV3]
    let fallbackTurns: [TurnTick]
    let savedTurn: String?
    let visibleTurn: () -> String?
    let saveTurn: (String) async throws -> Void
    @State private var writer: Task<Void, Never>?
    @State private var notice: (RiffetNoticeKind, String)?
    @Binding var query: String
    let onPickFull: (TurnOutlineV3) -> Void
    let onPickFallback: (TurnTick) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let matchedFull = fullTurns.filter { turn in
            guard !needle.isEmpty else { return true }
            return (turn.preview ?? "").localizedCaseInsensitiveContains(needle)
        }
        let fallback = fallbackTurns.filter { needle.isEmpty || $0.preview.localizedCaseInsensitiveContains(needle) }
        NavigationStack {
            RiffetList {
                if let notice { RiffetNotice(kind: notice.0, message: notice.1, boxed: true) }
                if !fullTurns.isEmpty {
                    ForEach(matchedFull, id: \.turn) { turn in
                        let label = (turn.preview?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? String(localized: "未命名轮次", bundle: .riffet)
                        Button { onPickFull(turn) } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(label).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
                                if let date = ServerTime.date(turn.at) {
                                    Text(date.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(AppLocalization.shared.locale))).riffetFont(.caption).foregroundStyle(palette.fg3)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                } else {
                    ForEach(fallback, id: \.rowKey) { turn in
                        Button { onPickFallback(turn) } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(turn.preview).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
                                if let time = turn.time, let date = ServerTime.date(time) {
                                    Text(date.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(AppLocalization.shared.locale))).riffetFont(.caption).foregroundStyle(palette.fg3)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .overlay {
                if notice == nil && (fullTurns.isEmpty ? fallback.isEmpty : matchedFull.isEmpty) && !needle.isEmpty {
                    ContentUnavailableView.search(text: query)
                }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: String(localized: "搜索本次会话的提问", bundle: .riffet))
            .toolbar {
                if !fullTurns.isEmpty || savedTurn != nil {
                    ToolbarItem(placement: .topBarTrailing) { readingMenu }
                }
            }
            .onDisappear { writer?.cancel() }
            .navigationTitle(String(localized: "会话目录", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    @ViewBuilder private var readingMenu: some View {
        Menu {
            if let savedTurn {
                Button(String(localized: "继续阅读", bundle: .riffet), systemImage: "bookmark") {
                    guard let turn = fullTurns.first(where: { $0.turn == savedTurn }) else {
                        notice = (.warning, String(localized: "当前目录中找不到保存的轮次。", bundle: .riffet))
                        return
                    }
                    onPickFull(turn)
                }
            }
            Button(String(localized: "记住当前轮次", bundle: .riffet), systemImage: "bookmark.fill") {
                guard let key = visibleTurn(), fullTurns.contains(where: { $0.turn == key }) else {
                    notice = (.warning, String(localized: "当前轮次不在会话目录中。", bundle: .riffet))
                    return
                }
                updateReadingTurn(key)
            }
            if savedTurn != nil {
                Button(String(localized: "清除阅读位置", bundle: .riffet), systemImage: "bookmark.slash") {
                    updateReadingTurn("")
                }
            }
        } label: {
            Label(String(localized: "阅读位置", bundle: .riffet), systemImage: savedTurn == nil ? "bookmark" : "bookmark.fill")
        }
        .disabled(writer != nil)
    }

    private func updateReadingTurn(_ key: String) {
        guard writer == nil else { return }
        writer = Task {
            defer { writer = nil }
            do {
                try await saveTurn(key)
                guard !Task.isCancelled else { return }
                notice = (.success, key.isEmpty ? String(localized: "已清除阅读位置", bundle: .riffet)
                          : String(localized: "已记住当前轮次，可跨设备继续阅读。", bundle: .riffet))
            } catch {
                if !Task.isCancelled { notice = (.error, error.riffetMessage) }
            }
        }
    }
}

extension ConversationView {
    var turnOutline: some View {
        let owner = workbench.serverOf(sessionID)
        return ConversationOutlineSheet(
            fullTurns: fullOutlineTurns,
            fallbackTurns: workbench.presentation?.sessionId == sessionID ? workbench.presentation?.turns ?? [] : [],
            savedTurn: session?.readingTurn,
            visibleTurn: {
                guard ready, let key = probe.topRowKey() else { return nil }
                return workbench.grouping?.items.first(where: { $0.key == key })?.event.turn
            },
            saveTurn: { key in
                guard workbench.visibleSessionID == sessionID, workbench.serverOf(sessionID) == owner else {
                    throw CancellationError()
                }
                let patch = SessionUpdate(title: nil, tags: nil, archived: nil, pinned: nil,
                                          toolGroups: nil, extensionsOff: nil, listed: nil, readingTurn: key)
                let updated = try await workbench.store.updateSession(id: sessionID, body: patch)
                guard updated.id == sessionID, (updated.readingTurn ?? "") == key else {
                    throw ClientFailure(String(localized: "服务器未确认阅读位置，请检查服务器版本。", bundle: .riffet))
                }
            },
            query: $turnQuery,
            onPickFull: { turn in outline = false; jumpToOutlineTurn(turn) },
            onPickFallback: { turn in cancelPendingJump(); jumpTarget = turn.rowKey; outline = false }
        )
        .id([sessionID, owner])
    }

    func cancelPendingJump() {
        pendingJump?.request.cancel()
        pendingJump = nil
        jumpTarget = nil
    }

    private func jumpToOutlineTurn(_ turn: TurnOutlineV3) {
        cancelPendingJump()
        guard workbench.visibleSessionID == sessionID, ready,
              let current = fullOutlineTurns.first(where: { $0.turn == turn.turn }) else {
            RiffetToastCenter.shared.error(String(localized: "当前目录中找不到该轮次。", bundle: .riffet))
            return
        }
        pendingFind = nil
        if focusSequence != nil { didFocusMessage = true; focusPage = nil }
        if landOnTurn(current) { return }
        guard let request = workbench.store.startTurnJump(sessionId: sessionID, turn: current.turn, pos: current.startPos) else {
            jumpFailed()
            return
        }
        pendingJump = (request, current)
        followsTail = false
        userScrolled = true
        Task {
            let loaded = (try? await request.result())?.boolValue == true
            guard pendingJump?.request === request else { return }
            guard loaded, request.succeeded else { jumpFailed(); return }
            // The presenter may have published this jump before the waiter resumed.
            if landOnTurn(current) { pendingJump = nil }
        }
    }

    // An older turn can precede every row in the current window. A later row is not its start.
    private func landOnTurn(_ turn: TurnOutlineV3) -> Bool {
        guard workbench.visibleSessionID == sessionID, ready, let grouping = workbench.grouping,
              let index = grouping.items.firstIndex(where: { $0.event.turn == turn.turn && $0.event.base.sequence == turn.startPos }),
              index < grouping.rowOfItem.size else { return false }
        let rowIndex = Int(grouping.rowOfItem.get(index: Int32(index)))
        guard grouping.rows.indices.contains(rowIndex) else { return false }
        jumpTarget = grouping.rows[rowIndex].key
        return true
    }

    func resolvePendingJump() {
        guard let pending = pendingJump, pending.request.finished else { return }
        guard pending.request.succeeded, landOnTurn(pending.turn) else { jumpFailed(); return }
        pendingJump = nil
    }

    private func jumpFailed() {
        pendingJump = nil
        guard workbench.visibleSessionID == sessionID else { return }
        RiffetToastCenter.shared.error(String(localized: "无法定位该轮次，请重新打开会话目录。", bundle: .riffet))
    }
}
