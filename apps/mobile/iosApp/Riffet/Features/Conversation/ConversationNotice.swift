import SwiftUI
import RiffetKit

@MainActor
func conversationFailureRecovery(_ target: String, session: Session, workbench: Workbench,
                                 openTerminal: (() -> Void)?, openSettings: @escaping (String) -> Void) -> (() -> Void)? {
    guard session.archivedAt == nil, workbench.visibleSessionID == session.id else { return nil }
    if target == "terminal", session.terminalId != nil, workbench.status?.phase != .offline {
        return openTerminal
    }
    if target == "settings" || target == "provider", workbench.serverOf(session.id).isEmpty,
       AgentID.builtin(session.agentID).map(availableManagementBackends(workbench).contains) == true {
        return { openSettings(target) }
    }
    return nil
}

/// The snapshot owns the reason and exits; this view only confirms destructive exits and opens the terminal.
struct ConversationBlockageNotice: View {
    let workbench: Workbench
    let sessionID: String
    let blockage: SessionBlockage
    var openTerminal: (() -> Void)?
    @State private var confirming: SessionBlockageAction?

    private var actions: [SessionBlockageAction] {
        guard blockage.deadline == nil else { return [] }
        var seen = Set<String>()
        var result = blockage.actions.filter { action in
            guard !action.token.isEmpty, L10n.shared.blockageActionTitle(kind: action.kind) != nil, seen.insert(action.kind).inserted else { return false }
            if action.kind == "end-runtime" || action.kind == "check-status" { return blockage.target?.runId != nil }
            if action.kind == "open-terminal" {
                guard openTerminal != nil, let binding = workbench.control?.terminalBinding,
                      workbench.selected?.terminalId == binding.terminalId else { return false }
                return action.token == "\(binding.terminalId):\(binding.terminalEpoch)"
            }
            return true
        }
        if !seen.contains("check-status"), let end = result.first(where: { $0.kind == "end-runtime" }) {
            result.insert(SessionBlockageAction(kind: "check-status", token: end.token), at: 0)
        }
        return result
    }

    var body: some View {
        RiffetNotice(kind: .info, message: L10n.shared.blockageTitle(blockage: blockage), boxed: true,
                     additionalActions: actions.compactMap { action in
                         guard let title = L10n.shared.blockageActionTitle(kind: action.kind) else { return nil }
                         return RiffetNoticeAction(id: action.kind, title: title) {
                             if L10n.shared.blockageConfirmation(kind: action.kind) != nil { confirming = action }
                             else { perform(action) }
                         }
                     })
            .disabled(!workbench.isConnected || workbench.blockageActionPending)
            .accessibilityIdentifier("sessionBlockage")
            .alert(confirming.map { L10n.shared.blockageConfirmationTitle(kind: $0.kind) } ?? "",
                   isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
                   presenting: confirming) { action in
                Button(String(localized: "取消", bundle: .riffet), role: .cancel) { confirming = nil }
                Button(L10n.shared.blockageActionTitle(kind: action.kind) ?? "", role: .destructive) { perform(action); confirming = nil }
            } message: { action in
                Text(L10n.shared.blockageConfirmation(kind: action.kind) ?? "")
            }
    }

    private func perform(_ action: SessionBlockageAction) {
        guard workbench.selected?.id == sessionID, workbench.control?.blockage == blockage else { return }
        if action.kind == "open-terminal" {
            guard let binding = workbench.control?.terminalBinding,
                  workbench.selected?.terminalId == binding.terminalId,
                  action.token == "\(binding.terminalId):\(binding.terminalEpoch)" else { return }
            openTerminal?(); return
        }
        Task {
            do { try await workbench.store.runBlockageAction(blockage: blockage, action: action) }
            catch is CancellationError {} catch {
                if workbench.selected?.id == sessionID { RiffetToastCenter.shared.error(error.riffetMessage) }
            }
        }
    }
}

/// One thing worth saying about the whole session (mobile.md §9.1). Several can hold at once; the page
/// shows the most severe under the bar or above the composer.
struct SessionNotice: Identifiable {
    let id: String
    /// Higher wins.
    let severity: Int
    let kind: RiffetNoticeKind
    var title: String? = nil
    let message: String
    var actionTitle: String? = nil
    var action: (() -> Void)? = nil
    /// The retained feedback this notice presents; its clock decides when 「已恢复」 clears.
    var entry: ConversationFeedback.Entry? = nil
    /// Opens the longer text the notice cuts short.
    var details: (() -> Void)? = nil
    var aboveDock = false
    var blockage: SessionBlockage?

    /// Keep the text being read if the cause clears. Never retain actions in sheet state.
    struct Detail: Identifiable {
        let id: String
        let title: String?
        let message: String
        let diagnostic: String?
    }

    var detail: Detail { Detail(id: id, title: title, message: message, diagnostic: entry?.value.detail) }
}

extension Collection where Element == SessionNotice {
    var mostSevere: SessionNotice? { self.max { $0.severity < $1.severity } }
}

/// A feedback notice opens whole on tap, including its diagnostic.
struct PinnedSessionNotice: View {
    let notice: SessionNotice
    let feedback: ConversationFeedback
    @Environment(\.palette) private var palette

    var body: some View {
        let view = RiffetNotice(kind: notice.kind, title: notice.title, message: notice.message,
                                actionTitle: notice.actionTitle, action: notice.action, boxed: true)
            .lineLimit(3)
            .background(palette.bg, in: RoundedRectangle(cornerRadius: RiffetMetrics.groupRadius, style: .continuous))
            .riffetFloatingShadow()
            .contentShape(Rectangle())
            .onTapGesture { notice.details?() }
            .accessibilityIdentifier("sessionNotice")
        if let entry = notice.entry { view.conversationFeedbackVisibility(feedback, id: entry.id) } else { view }
    }
}

/// Floats the page's one notice under the bar, below the find bar when that is open, without shifting transcript insets.
struct SessionNoticeLayer: ViewModifier {
    let notice: SessionNotice?
    let feedback: ConversationFeedback
    /// How far below the top edge it rests.
    let top: CGFloat

    func body(content: Content) -> some View {
        content
            .overlay(alignment: .top) {
                if let notice {
                    // Its own identity per notice: the feedback entry it presents is the one marked as seen.
                    PinnedSessionNotice(notice: notice, feedback: feedback)
                        .id(notice.id)
                        .padding(.horizontal, RiffetMetrics.groupGap).padding(.top, top)
                        .frame(maxWidth: RiffetMetrics.readingWidth)
                        .transition(.opacity)
                }
            }
            .riffetAnimation(RiffetMotion.release, value: notice?.id)
    }
}
