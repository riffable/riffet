import SwiftUI
import RiffetKit

/// A member's page, pushed from the 团队 list (mobile.md §9.12): opens on its conversations with the composer below
/// so the reader can switch between existing conversations or start a new parallel one.
struct TeamMemberPage: View {
    let workbench: Workbench
    let memberID: String
    @State private var setup: AssistantSetup
    @State private var panel = false
    @State private var switcher = false
    @Environment(\.padLayout) private var padLayout
    @Environment(\.palette) private var palette
    @Environment(\.teamNavigator) private var navigator
    @Environment(\.dismiss) private var dismiss

    init(workbench: Workbench, memberID: String) {
        self.workbench = workbench
        self.memberID = memberID
        let setup = AssistantSetup()
        setup.memberID = memberID
        setup.projectID = workbench.member(memberID)?.projectId
        _setup = State(initialValue: setup)
    }

    var body: some View {
        Group {
            if let member = workbench.member(memberID) {
                page(member)
                    .task(id: memberID) { setup.projectID = member.projectId; await setup.refresh(workbench.api) }
            } else {
                palette.bg.ignoresSafeArea().overlay { if !workbench.list.loaded { ProgressView() } }
            }
        }
        .onChange(of: workbench.member(memberID) == nil) { _, gone in if gone, workbench.list.loaded { dismiss() } }
    }

    private func page(_ member: AgentMember) -> some View {
        NewTaskView(workbench: workbench, onStart: { navigator.open($0.id) }, onOpenSession: { navigator.open($0) }, assistant: setup, member: member,
                    pageContent: AnyView(MemberSessionsContent(workbench: workbench, member: member, open: { navigator.open($0) })))
            .toolbar { memberToolbar(member) }
            .sheet(isPresented: $panel) {
                MemberPanel(workbench: workbench, member: member, setup: setup, open: { navigator.open($0) }, onDeleted: { navigator.popToRoot() })
            }
    }

    @ToolbarContentBuilder private func memberToolbar(_ member: AgentMember) -> some ToolbarContent {
        ToolbarItem(placement: .principal) {
            if padLayout.isTablet {
                Button { switcher = true } label: { MemberBarTitle(workbench: workbench, member: member) }
                    .buttonStyle(.plain)
                    .riffetAdaptivePicker(isPresented: $switcher, height: TeamMemberSwitcher.height(for: workbench)) {
                        TeamMemberSwitcher(workbench: workbench, selectedID: member.id, select: navigator.switchMember)
                    }
            } else { MemberBarTitle(workbench: workbench, member: member) }
        }
        ToolbarItem(placement: .topBarTrailing) {
            Button { panel = true } label: { Image(systemName: "person.crop.circle") }.accessibilityLabel(String(localized: "成员信息", bundle: .riffet))
        }
    }
}

/// A fresh member's page body: its head and its conversations by day.
struct MemberSessionsContent: View {
    let workbench: Workbench
    let member: AgentMember
    let open: (String) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        let groups = MemberDayGroups.make(memberSessions(member: member, sessions: workbench.list.sessions))
        List {
            VStack(spacing: 10) {
                MemberAvatarView(workbench: workbench, member: member, size: 64)
                if let text = member.description_, !text.isEmpty {
                    Text(text).riffetFont(.label).foregroundStyle(palette.fg2).multilineTextAlignment(.center)
                }
            }
            .frame(maxWidth: .infinity).padding(.top, RiffetMetrics.groupGap).padding(.bottom, RiffetMetrics.footnoteGap)
            .listRowInsets(EdgeInsets()).listRowSeparator(.hidden).listRowBackground(Color.clear)
            ForEach(groups, id: \.title) { group in
                RiffetSectionHeader(title: group.title).listRowInsets(EdgeInsets()).listRowSeparator(.hidden).listRowBackground(Color.clear)
                ForEach(group.sessions, id: \.id) { session in
                    MemberSessionRow(workbench: workbench, member: member, session: session, current: false, compact: false, groupEdges: nil) { open(session.id) }
                        .listRowInsets(EdgeInsets(top: 0, leading: RiffetMetrics.pageInset, bottom: 0, trailing: RiffetMetrics.pageInset))
                        .listRowSeparator(.hidden).listRowBackground(Color.clear)
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(palette.bg)
        .scrollDismissesKeyboard(.interactively)
    }
}
