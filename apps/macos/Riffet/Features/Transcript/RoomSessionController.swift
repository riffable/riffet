import Foundation
import SwiftUI
import RiffetKit

/// Live multi-participant room transport controller for macOS conversations.
/// Consumes KMP `RiffetApiRoom` (`sessionRoom`, `sendRoomMessage`, `cancelRoomTurn`, `streamSessionRoom`)
/// plus `RoomTimelineKt` helpers (`mergeRoomTurnsIntoTimeline`, `resolveRoomSendRoute`).
@MainActor
@Observable
final class RoomSessionController {
    enum SendResult {
        case notRoomRoute
        case sent
        case failed(String)
    }

    private(set) var participants: [RoomParticipant] = []
    private(set) var turns: [RoomTurn] = []
    private(set) var lastError: String?
    private(set) var activeSessionId: String?

    @ObservationIgnored private var streamTask: Task<Void, Never>?
    @ObservationIgnored private var roomStreamSession: RoomStreamSession?

    deinit { streamTask?.cancel() }

    func bind(sessionId: String?, workbench: Workbench) {
        guard let sessionId, workbench.connected, let api = workbench.host.api else {
            stop()
            participants = []
            turns = []
            lastError = nil
            return
        }
        guard sessionId != activeSessionId else { return }
        stop()
        activeSessionId = sessionId
        participants = []
        turns = []
        lastError = nil

        streamTask = Task { [weak self] in
            let snapshot = try? await api.sessionRoom(sessionId: sessionId)
            if Task.isCancelled { return }
            let stillBound: Bool = {
                guard let self, self.activeSessionId == sessionId else { return false }
                if let snapshot { self.applySnapshot(snapshot) }
                return true
            }()
            guard stillBound else { return }
            let stream = api.streamSessionRoom(sessionId: sessionId)
            let registered: Bool = {
                guard let self, self.activeSessionId == sessionId else { return false }
                self.roomStreamSession = stream
                return true
            }()
            guard registered else { return }
            for await event in stream.events {
                if Task.isCancelled { break }
                let keepGoing: Bool = {
                    guard let self, self.activeSessionId == sessionId else { return false }
                    if let snap = event as? RoomStreamEventSnapshot {
                        self.applySnapshot(snap.snapshot)
                    } else if let turnEvent = event as? RoomStreamEventTurn {
                        self.applyTurn(turnEvent.turn)
                    } else if let participantEvent = event as? RoomStreamEventParticipant {
                        self.applyParticipant(participantEvent.participant)
                    }
                    return true
                }()
                if !keepGoing { break }
            }
        }
    }

    func stop() {
        streamTask?.cancel()
        streamTask = nil
        roomStreamSession = nil
        activeSessionId = nil
    }

    func applySnapshot(_ snapshot: RoomSnapshot) {
        participants = snapshot.participants
        turns = snapshot.turns
    }

    func applyTurn(_ turn: RoomTurn) {
        if let idx = turns.firstIndex(where: { $0.id == turn.id }) {
            turns[idx] = turn
        } else {
            turns.append(turn)
        }
    }

    func applyParticipant(_ participant: RoomParticipant) {
        if let idx = participants.firstIndex(where: { $0.id == participant.id }) {
            participants[idx] = participant
        } else {
            participants.append(participant)
        }
    }

    func mergedTimeline(_ base: [any TimelineItem]) -> [any TimelineItem] {
        guard !turns.isEmpty else { return base }
        return RoomTimelineKt.mergeRoomTurnsIntoTimeline(timeline: base, turns: turns)
    }

    /// Routes a message through `/api/sessions/:id/room/send` when leading `@` mentions target guests.
    func sendIfRoomRoute(
        session: Session,
        text: String,
        mentions: [AgentMention],
        hasSlashDestination: Bool,
        hasAttachments: Bool,
        hasNonAgentContext: Bool,
        api: RiffetApi?
    ) async -> SendResult {
        guard let route = RoomTimelineKt.resolveRoomSendRoute(
            session: session,
            text: text,
            mentions: mentions,
            hasSlashDestination: hasSlashDestination,
            hasAttachments: hasAttachments,
            hasNonAgentContext: hasNonAgentContext
        ) else {
            return .notRoomRoute
        }
        guard let api else {
            let message = String(localized: "未连接到服务器")
            lastError = message
            return .failed(message)
        }
        let commandId = "room-\(UUID().uuidString.lowercased())"
        let request = RoomSendRequest(
            commandId: commandId,
            text: route.text,
            targets: route.targets,
            agents: route.inlineAgents.isEmpty ? nil : route.inlineAgents,
            includeMain: route.includeMain ? KotlinBoolean(value: true) : nil
        )
        do {
            let response = try await api.sendRoomMessage(sessionId: session.id, request: request)
            if activeSessionId == session.id {
                for turn in response.turns { applyTurn(turn) }
            }
            lastError = nil
            return .sent
        } catch {
            let message = error.riffetMessage
            lastError = message
            return .failed(message)
        }
    }

    func cancelTurn(_ turnId: String, api: RiffetApi?) async {
        guard let sessionId = activeSessionId, let api else { return }
        if let updated = try? await api.cancelRoomTurn(sessionId: sessionId, turnId: turnId),
           activeSessionId == sessionId {
            applyTurn(updated)
        }
    }
}

/// Collapsed 1-line summary bar for live guest room turns docked above the composer (included in `bottomInset`).
/// Clicking toggles `RoomLiveTurnsDetailOverlay` in the floating layer above the dock.
struct RoomLiveTurnsSummaryRow: View {
    let turns: [RoomTurn]
    let expanded: Bool
    let onToggle: () -> Void
    @Environment(\.palette) private var palette

    private var hasActiveTurn: Bool {
        turns.contains { $0.status == .running || $0.status == .waiting }
    }

    var body: some View {
        Button(action: onToggle) {
            HStack(spacing: Space.sm) {
                if hasActiveTurn {
                    Spinner(size: .mini)
                } else {
                    Image(icon: "person.2")
                        .font(RiffetFont.caption)
                        .foregroundStyle(palette.fg3)
                }
                Text(String(localized: "协作回复"))
                    .font(RiffetFont.text(RiffetTextSize.sm, weight: .medium))
                    .foregroundStyle(palette.fg2)
                Text("\(turns.count)")
                    .font(RiffetFont.footnote)
                    .monospacedDigit()
                    .foregroundStyle(palette.fg4)
                Spacer(minLength: Space.xs)
                Image(icon: "chevron.up")
                    .rotationEffect(.degrees(expanded ? 180 : 0))
                    .font(RiffetFont.footnote)
                    .foregroundStyle(palette.fg3)
            }
            .frame(minHeight: 34)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.horizontal, Space.md)
        .dockSurface(palette)
    }
}

/// Floating detail overlay rendering recent guest room turns above the measured dock (excluded from `bottomInset`).
struct RoomLiveTurnsDetailOverlay: View {
    let turns: [RoomTurn]
    let teamMembers: [AgentMember]
    let onOpenSeat: (String) -> Void
    let onCancelTurn: (String) -> Void
    let onClose: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: Space.sm) {
            HStack(spacing: Space.xs) {
                Text(String(localized: "协作回复"))
                    .font(RiffetFont.caption.weight(.medium))
                    .foregroundStyle(palette.fg2)
                Text("\(turns.count)")
                    .font(RiffetFont.footnote)
                    .monospacedDigit()
                    .foregroundStyle(palette.fg4)
                Spacer(minLength: Space.xs)
                Button(action: onClose) {
                    Image(icon: "xmark")
                        .font(RiffetFont.footnote)
                }
                .buttonStyle(IconButtonStyle(size: 24))
                .tip(String(localized: "收起"))
                .accessibilityLabel(String(localized: "收起"))
            }

            ScrollView {
                VStack(alignment: .leading, spacing: Space.sm) {
                    ForEach(turns.suffix(4), id: \.id) { turn in
                        let emoji = turn.memberId.flatMap { id -> String? in
                            guard let avatar = teamMembers.first(where: { $0.id == id })?.avatar,
                                  avatar.kind == "emoji" else { return nil }
                            return avatar.value
                        }
                        HStack(alignment: .top, spacing: Space.xs) {
                            RoomTurnRowView(
                                item: RoomTurnItemModel(turn: turn, memberEmoji: emoji),
                                onOpenSeat: onOpenSeat
                            )
                            if turn.status == .running || turn.status == .waiting {
                                Button {
                                    onCancelTurn(turn.id)
                                } label: {
                                    Image(icon: "xmark")
                                        .font(RiffetFont.footnote)
                                        .foregroundStyle(palette.fg3)
                                }
                                .buttonStyle(IconButtonStyle(size: Space.xl))
                                .tip("停止")
                                .accessibilityLabel("停止")
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxHeight: 280)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(Space.md)
        .floatingSurface(cornerRadius: Radius.menu)
    }
}
