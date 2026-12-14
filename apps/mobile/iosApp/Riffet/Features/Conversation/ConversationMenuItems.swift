import SwiftUI
import RiffetKit

// Items of a conversation's ⋯ that two menus share: the bar's, and on the phone's 团队 tab, whose bar has no ⋯ of its
// own (mobile.md §9.12), the details panel's (ConversationDetails).

/// The runtime plugin's actions for the open conversation, each with its hint as the item's subtitle; more than two
/// go into a 插件 submenu. While the conversation is blocked (`control.blockage`), applying or discarding pending
/// settings is the notice's to offer, not the menu's.
struct ConversationPluginItems: View {
    let workbench: Workbench
    let sessionID: String
    let blocked: Bool

    var body: some View {
        let actions = (workbench.runtimeControl?.actions ?? []).filter { !blocked || ($0.id != "apply-config" && $0.id != "discard-pending-config") }
        if actions.count > 2 {
            Menu("插件", systemImage: "puzzlepiece.extension") { items(actions) }
        } else if !actions.isEmpty {
            items(actions)
        }
    }

    @ViewBuilder private func items(_ actions: [NativeRuntimeAction]) -> some View {
        ForEach(actions, id: \.id) { action in
            Button { Task { await workbench.runRuntimeAction(action, sessionID: sessionID) } } label: {
                Label {
                    Text(localizedText(action.label, fallback: action.id))
                    if let hint = action.hint { Text(localizedText(hint, fallback: "")) }
                } icon: { Image(systemName: "puzzlepiece.extension") }
            }.disabled(action.disabled?.boolValue == true || workbench.runtimeActionPending)
        }
    }
}

/// 会话选项: the conversation's options page, pushed in the menu's navigation stack.
struct ConversationOptionsLink: View {
    let workbench: Workbench
    let session: Session
    var body: some View {
        NavigationLink { SessionOptionsView(workbench: workbench, session: session) } label: { Label("会话选项", systemImage: "slider.horizontal.3") }
    }
}

/// 重新同步 the dialog the Agent waits on, offered while it can only be answered in the terminal.
struct ConversationResyncItem: View {
    let workbench: Workbench
    var body: some View {
        Button(String(localized: "重新同步", bundle: .riffet), systemImage: "arrow.triangle.2.circlepath") {
            Task { await workbench.perform { _ = try await workbench.store.syncInteraction() } }
        }
    }
}

/// What the details' ⋯ adds on the 团队 tab's root, where the bar has no ⋯: the bar menu's 会话目录, plugin actions,
/// 会话选项 and 重新同步, worked out by the conversation that owns them.
struct ConversationMenuExtras {
    /// Opens the outline once the details have gone.
    let openOutline: () -> Void
    let hasTurns: Bool
    let blocked: Bool
    let resync: Bool
}
