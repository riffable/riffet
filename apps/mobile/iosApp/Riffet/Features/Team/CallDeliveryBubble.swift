import SwiftUI
import RiffetKit

/// Another conversation's Agent messaging this one (`[Riffet Session Message]` / `[Riffet 会话消息]`,
/// docs/SESSION-MESSAGES.md §4.2): the protocol envelope is stripped, the markdown body sits on the muted
/// surface, and the sender's Agent mark, session title (tapping opens that session) and time sit under it.
struct PeerMessageBubble: View {
    let workbench: Workbench
    let projectID: String
    let itemKey: String
    let peer: PeerMessage
    let at: String
    @Environment(\.palette) private var palette
    @Environment(\.openAgentCall) private var openAgentCall

    private var cleanBody: String {
        var result = peer.body
        while result.last?.isNewline == true { result.removeLast() }
        return result
    }

    var body: some View {
        let senderName = peer.title.isEmpty ? peer.backendId : peer.title
        let openSender: (() -> Void)? = openAgentCall.flatMap { open in
            peer.sessionId.isEmpty ? nil : { open(peer.sessionId) }
        }
        AgentDeliveredBubble(
            workbench: workbench,
            projectID: projectID,
            stateID: "peer." + itemKey,
            bodyText: cleanBody,
            senderName: senderName,
            at: at,
            filePath: nil,
            onOpenSender: openSender
        ) {
            ZStack {
                Circle().fill(palette.accentSoft)
                AgentGlyph(agent: peer.backendId, size: 11, color: palette.accent)
            }
            .frame(width: 16, height: 16)
        }
    }
}

/// The answer of a call handed back into the conversation (docs/AGENT-CALLS.md): a message from the called Agent or
/// member, not from the reader. The envelope is not shown: the markdown body on the muted surface, and under it the
/// answerer's avatar and name with the time, on the right like the reader's own messages.
struct CallDeliveryBubble: View {
    let workbench: Workbench
    let projectID: String
    let callerSessionID: String
    let delivery: CallDelivery
    let at: String
    @Environment(\.palette) private var palette
    @Environment(\.openAgentCall) private var openAgentCall

    var body: some View {
        let answerer = workbench.teamMembers.flatMap {
            CallDeliveryKt.deliveryMember(delivery: delivery, sessions: workbench.list.sessions, projects: workbench.list.projects, members: $0)
        }
        let worktree = CallDeliveryKt.deliveryWorktree(delivery: delivery, callerSessionId: callerSessionID, list: workbench.list)
        let filePath: ((String) -> String?)? = delivery.branch.map { _ in
            { path in CallDeliveryKt.deliveryFilePath(path: path, worktreeRoot: worktree?.cwd) }
        }
        let openSender: (() -> Void)? = openAgentCall.flatMap { open in
            delivery.callId.isEmpty ? nil : { open(delivery.callId) }
        }
        AgentDeliveredBubble(
            workbench: workbench,
            projectID: projectID,
            stateID: "delivery." + delivery.callId,
            bodyText: delivery.body,
            senderName: answerer?.name ?? delivery.agentName,
            branch: delivery.branch,
            at: at,
            filePath: filePath,
            onOpenSender: openSender
        ) {
            if let answerer {
                MemberAvatarView(workbench: workbench, member: answerer, size: 16)
            } else {
                ZStack {
                    Circle().fill(palette.accentSoft)
                    Image(systemName: AgentGlyph.genericSymbol)
                        .font(.system(size: 9, weight: .medium)) // design-rules: allow glyph sized inside 16pt badge
                        .foregroundStyle(palette.accent)
                }
                .frame(width: 16, height: 16)
            }
        }
    }
}

private struct AgentDeliveredBubble<Mark: View>: View {
    let workbench: Workbench
    let projectID: String
    let stateID: String
    let bodyText: String
    let senderName: String
    var branch: String? = nil
    let at: String
    let filePath: ((String) -> String?)?
    let onOpenSender: (() -> Void)?
    @ViewBuilder let mark: () -> Mark
    @Environment(\.palette) private var palette

    var body: some View {
        // On the reader's side like their own messages (the prototype and the web): it arrives in the conversation as one.
        VStack(alignment: .trailing, spacing: 6) {
            ConversationMarkdown(source: bodyText, workbench: workbench, projectID: projectID,
                                 stateID: stateID, filePath: filePath)
                // design-rules: allow the same insets and corner as the reader's own bubble
                .padding(.horizontal, 14).padding(.vertical, 10)
                // design-rules: allow the same insets and corner as the reader's own bubble
                .background(palette.bgMuted, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            HStack(spacing: 6) {
                if let onOpenSender {
                    Button(action: onOpenSender) {
                        HStack(spacing: 5) {
                            mark()
                            Text(senderName).riffetFont(.caption).foregroundStyle(palette.fg2).lineLimit(1)
                        }
                    }
                    .buttonStyle(.plain)
                } else {
                    HStack(spacing: 5) {
                        mark()
                        Text(senderName).riffetFont(.caption).foregroundStyle(palette.fg2).lineLimit(1)
                    }
                }
                if let branch, !branch.isEmpty {
                    Text(branch).riffetFont(.monoSmall).foregroundStyle(palette.fg4).lineLimit(1)
                }
                if let date = ServerTime.date(at) {
                    Text(date.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(AppLocalization.shared.locale)))
                        .riffetFont(.caption).monospacedDigit().foregroundStyle(palette.fg4)
                }
            }
        }
        // design-rules: allow the gap that keeps a peer bubble off the Agent's column, as the reader's own bubble's width cap does
        .padding(.leading, 32)
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}
