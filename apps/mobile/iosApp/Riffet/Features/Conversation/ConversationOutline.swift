import SwiftUI
import RiffetKit

/// A picker sheet of the conversation's prompts (mobile.md §2.5): reads full `/outline` turns when
/// available so long sessions can jump across windows, falling back to the resident window's turns.
struct ConversationOutlineSheet: View {
    let fullTurns: [TurnOutlineV3]
    let fallbackTurns: [TurnTick]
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
                if (fullTurns.isEmpty ? fallback.isEmpty : matchedFull.isEmpty) && !needle.isEmpty {
                    ContentUnavailableView.search(text: query)
                }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: String(localized: "搜索本次会话的提问", bundle: .riffet))
            .navigationTitle(String(localized: "会话目录", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

extension ConversationView {
    var turnOutline: some View {
        let owner = workbench.serverOf(sessionID)
        return ConversationOutlineSheet(
            fullTurns: fullOutlineTurns,
            fallbackTurns: workbench.presentation?.sessionId == sessionID ? workbench.presentation?.turns ?? [] : [],
            query: $turnQuery,
            onPickFull: { turn in outline = false; jumpToOutlineTurn(turn) },
            onPickFallback: { turn in cancelPendingJump(); jumpTarget = turn.rowKey; outline = false }
        )
        .id([sessionID, owner])
    }

    func cancelPendingJump() {
        pendingJumpPos = nil
        jumpTarget = nil
    }

    private func jumpToOutlineTurn(_ turn: TurnOutlineV3) {
        cancelPendingJump()
        guard workbench.visibleSessionID == sessionID, ready else { return }
        pendingFind = nil
        if focusSequence != nil { didFocusMessage = true; focusPage = nil }
        pendingJumpPos = turn.startPos
        resolvePendingJump()
        guard pendingJumpPos != nil else { return }
        followsTail = false
        userScrolled = true
        workbench.jumpTo(pos: turn.startPos)
    }

    func resolvePendingJump() {
        guard let pos = pendingJumpPos, workbench.visibleSessionID == sessionID, ready,
              let grouping = workbench.grouping,
              let index = grouping.items.firstIndex(where: { $0.event.base.sequence == pos }),
              index < grouping.rowOfItem.size else { return }
        let rowIndex = Int(grouping.rowOfItem.get(index: Int32(index)))
        guard grouping.rows.indices.contains(rowIndex) else { return }
        pendingJumpPos = nil
        jumpTarget = grouping.rows[rowIndex].key
    }
}
