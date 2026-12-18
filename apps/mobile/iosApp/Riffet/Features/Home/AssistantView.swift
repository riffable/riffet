import SwiftUI
import RiffetKit

// Standing team member setup pages (memory, rules, abilities, delegations) and shared team packs.

/// Memory, rules, files and delegations as their pages read them: per member when [memberID] is set
/// (`/api/team/members/:id/…`), or team-wide packs and delegations (`/api/team/…`) when nil.
@MainActor @Observable
final class AssistantSetup {
    var instructions: AssistantInstructions?
    var memory: AssistantMemory?
    var memoryFailed = false
    var delegations: [AssistantDelegation]?
    /// Set for a team member's pages: its own memory, rules, files and delegations (`/api/team/members/:id/…`).
    /// The same setup instance can be rebound to another member (ConversationDetails' `ownSetup`);
    /// switching drops the previous member's caches and invalidates its reads still in flight.
    var memberID: String? {
        didSet {
            guard oldValue != memberID else { return }
            memoryGeneration += 1
            memory = nil
            memoryFailed = false
            instructions = nil
            delegations = nil
            files = []
        }
    }
    /// The project 能力 lists the extensions of.
    var projectID: String?
    /// What the member left in its `files/`; 文件 shows only when there is some.
    var files: [AgentMemberFile] = []
    /// The capability packs (docs/ASSISTANT.md §8.2); shared across the team.
    var packs: [AssistantPack] = []

    /// Discard reads superseded by a newer refresh, deletion or member switch.
    private var memoryGeneration = 0

    /// Adds or removes a pack; throws what the server says.
    func setPack(_ api: RiffetApi, id: String, on: Bool) async throws {
        packs = on ? try await api.addTeamPack(id: id) : try await api.removeTeamPack(id: id)
    }

    func refresh(_ api: RiffetApi?) async {
        guard let api else { return }
        if let id = memberID {
            async let rules = try? api.memberInstructions(id: id)
            async let follows = try? api.memberDelegations(id: id)
            async let held = try? api.memberFiles(id: id)
            await refreshMemory(api)
            if let value = await rules, id == memberID { instructions = value }
            if let value = await follows, id == memberID { delegations = value }
            if let value = await held, id == memberID { files = value }
            return
        }
        async let follows = try? api.teamDelegations()
        async let offered = try? api.teamPacks()
        let (sharedDelegations, sharedPacks) = await (follows, offered)
        guard memberID == nil else { return }
        if let sharedDelegations { delegations = sharedDelegations }
        if let sharedPacks { packs = sharedPacks }
    }

    func refreshMemory(_ api: RiffetApi?) async {
        guard let api, let id = memberID else { return }
        memoryGeneration += 1
        let generation = memoryGeneration
        let result = try? await api.memberMemory(id: id)
        guard generation == memoryGeneration, id == memberID else { return }
        if let result { memory = result }
        memoryFailed = result == nil && memory == nil
    }

    func forgetMemory(_ api: RiffetApi, memberID expectedMemberID: String, name: String) async throws {
        guard memberID == expectedMemberID else { return }
        try await api.forgetTeamMemberMemory(id: expectedMemberID, name: name)
        guard memberID == expectedMemberID else { return }
        // The old index may still mention the removed file. Only display the refreshed one.
        if let current = memory {
            memory = AssistantMemory(
                profile: current.profile,
                index: "",
                entries: current.entries.filter { $0.name != name },
                updatedAt: current.updatedAt
            )
        }
        await refreshMemory(api)
    }
}

/// The installed packs with an entry, one chip each, above the assistant's composer; nothing shows until one is added in 设置.
struct AssistantPackEntries: View {
    let packs: [AssistantPack]
    let onPick: (String) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        let entries = packs.filter { $0.installed && !($0.entry ?? "").isEmpty }
        if !entries.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(entries, id: \.id) { pack in
                        Button { if let entry = pack.entry { onPick(entry + " ") } } label: {
                            Text(pack.title).riffetFont(.label).foregroundStyle(palette.fg2).lineLimit(1)
                                .padding(.horizontal, RiffetMetrics.chipInset).frame(minHeight: RiffetMetrics.chipHeight)
                                .background(Capsule().fill(palette.press))
                                .frame(minHeight: RiffetMetrics.hitTarget).contentShape(Rectangle())
                        }
                        .buttonStyle(RiffetDimPressStyle())
                    }
                }
                .padding(.horizontal, RiffetMetrics.pageInset)
            }
            .scrollClipDisabled()
        }
    }

    /// A pack's entry at the start of the draft; what was typed stays after it, on its own line.
    static func draft(_ entry: String, typed: String) -> String { typed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? entry : entry + "\n" + typed }
}

/// What the three setup pages are, shared by the rows in the session info and the cards before a conversation.
enum AssistantPage: String, Identifiable {
    case memory, rules, abilities
    var id: String { rawValue }
    var title: String {
        switch self {
        case .memory: String(localized: "记忆", bundle: .riffet)
        case .rules: String(localized: "规则", bundle: .riffet)
        case .abilities: String(localized: "能力", bundle: .riffet)
        }
    }
    var symbol: String {
        switch self {
        case .memory: "brain"
        case .rules: "doc.text"
        case .abilities: "puzzlepiece.extension"
        }
    }
    @MainActor @ViewBuilder func destination(workbench: Workbench, setup: AssistantSetup) -> some View {
        switch self {
        case .memory: AssistantMemoryView(workbench: workbench, setup: setup)
        case .rules: AssistantRulesView(workbench: workbench, setup: setup)
        case .abilities: NativeExtensionsView(workbench: workbench, assistantProjectID: setup.projectID ?? workbench.list.projects.first(where: { $0.isAssistant && $0.archivedAt == nil })?.id)
        }
    }
}

@MainActor func relativeText(_ value: String?) -> String? {
    guard let value, let date = ServerTime.date(value) else { return nil }
    let locale = AppLocalization.shared.locale
    if RelativeTime.formatter.locale != locale { RelativeTime.formatter.locale = locale }
    return RelativeTime.formatter.localizedString(for: date, relativeTo: Date())
}

/// One formatter for every row; only the app language can change it.
@MainActor private enum RelativeTime {
    static let formatter: RelativeDateTimeFormatter = {
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .full
        return formatter
    }()
}

/// The setup rows of the session info: 记忆, 规则, 能力 and, once there is one, 委托.
struct AssistantSetupRows: View {
    let workbench: Workbench
    let setup: AssistantSetup

    var body: some View {
        let active = setup.delegations?.filter { $0.state == "active" }.count ?? 0
        ForEach([AssistantPage.memory, .rules, .abilities]) { page in
            NavigationLink { page.destination(workbench: workbench, setup: setup) } label: {
                SettingsRowLabel(title: page.title, symbol: page.symbol, value: value(page))
            }
        }
        if active > 0 {
            NavigationLink { AssistantDelegationsView(workbench: workbench, setup: setup) } label: {
                SettingsRowLabel(title: String(localized: "委托", bundle: .riffet), symbol: "repeat", value: "\(active)")
            }
        }
    }

    private func value(_ page: AssistantPage) -> String? {
        switch page {
        case .memory: relativeText(setup.memory?.updatedAt)
        case .rules: setup.instructions.map { $0.custom ? String(localized: "已修改", bundle: .riffet) : String(localized: "默认", bundle: .riffet) }
        case .abilities: nil
        }
    }
}

/// What a member remembers: the owner's profile, then one row per thing it wrote down, each of
/// which can be forgotten. Read again on entry; the profile and the index are never deleted.
struct AssistantMemoryView: View {
    let workbench: Workbench
    let setup: AssistantSetup
    @State private var expanded: String?
    @State private var confirming: ConfirmTarget?
    @State private var busyMember: String?
    @State private var busyName: String?
    @State private var error: String?
    @Environment(\.palette) private var palette

    private struct Note: Identifiable {
        let entry: AssistantMemoryEntry
        let title: String
        let note: String
        let body: String
        var id: String { entry.name }
    }

    /// A confirm dialog bound to the member it was opened for, so a member switch mid-dialog
    /// cannot direct the delete at the new member's same-named file.
    private struct ConfirmTarget: Identifiable {
        let note: Note
        let memberID: String
        var id: String { note.id }
    }

    var body: some View {
        let memory = setup.memory
        let notes = (memory?.entries ?? []).map(Self.describe)
        let profile = memory?.profile.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let index = notes.isEmpty ? (memory?.index.trimmingCharacters(in: .whitespacesAndNewlines) ?? "") : ""
        RiffetList {
            if let error {
                Section { RiffetNotice(kind: .error, message: error) }
            }
            if !profile.isEmpty {
                Section { Text(profile).riffetFont(.body).foregroundStyle(palette.fg) } header: { RiffetSectionTitle(String(localized: "关于你", bundle: .riffet)) }
            }
            if !notes.isEmpty || !index.isEmpty {
                Section {
                    if !index.isEmpty { Text(index).riffetFont(.body).foregroundStyle(palette.fg) }
                    ForEach(notes) { note in
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 4) {
                                Button { withAnimation { expanded = expanded == note.id ? nil : note.id } } label: {
                                    HStack(spacing: 8) {
                                        Text(note.title).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
                                        Spacer(minLength: 8)
                                        if let time = relativeText(note.entry.modifiedAt) { Text(time).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1) }
                                    }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                                }.buttonStyle(.plain)
                                deleteControl(note)
                            }
                            if expanded == note.id {
                                if !note.body.isEmpty { Text(note.body).riffetFont(.body).foregroundStyle(palette.fg2).textSelection(.enabled) }
                            } else if !note.note.isEmpty {
                                Text(note.note).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
                                    .contentShape(Rectangle())
                                    .onTapGesture { withAnimation { expanded = note.id } }
                            }
                        }
                    }
                } header: { RiffetSectionTitle(String(localized: "记下的事", bundle: .riffet)) }
            }
        }
        .overlay {
            if memory == nil { if setup.memoryFailed { Text("无法读取记忆").riffetFont(.body).foregroundStyle(palette.fg3) } else { ProgressView() } }
            else if profile.isEmpty && notes.isEmpty && index.isEmpty { Text("还没有记忆").riffetFont(.body).foregroundStyle(palette.fg3) }
        }
        .navigationTitle(String(localized: "记忆", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
        .task(id: setup.memberID) { await setup.refreshMemory(workbench.api) }
        .onChange(of: setup.memberID) { _, _ in
            expanded = nil
            confirming = nil
            busyMember = nil
            busyName = nil
            error = nil
        }
        .confirmationDialog(
            confirming.map { String(localized: "忘掉「\($0.note.title)」？", bundle: .riffet) } ?? "",
            isPresented: Binding(get: { confirming != nil }, set: { presented in if !presented { confirming = nil } }),
            titleVisibility: .visible
        ) {
            Button(String(localized: "忘掉", bundle: .riffet), role: .destructive) {
                let target = confirming
                confirming = nil
                if let target { Task { await forget(target) } }
            }
        }
    }

    private func deleteControl(_ note: Note) -> some View {
        Group {
            if busyMember == setup.memberID, busyName == note.id {
                ProgressView().frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget)
            } else {
                Button {
                    if let memberID = setup.memberID { confirming = ConfirmTarget(note: note, memberID: memberID) }
                } label: {
                    Image(systemName: "trash")
                        .riffetFont(.label)
                        .foregroundStyle(palette.fg3)
                        .frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(busyMember != nil)
                .accessibilityLabel(String(localized: "忘掉「\(note.title)」", bundle: .riffet))
            }
        }
    }

    private func forget(_ target: ConfirmTarget) async {
        guard let api = workbench.api, busyMember == nil else { return }
        error = nil
        busyMember = target.memberID
        busyName = target.note.id
        defer {
            // A member switch may have started another delete; only clear this target's spinner.
            if busyMember == target.memberID, busyName == target.note.id {
                busyMember = nil
                busyName = nil
            }
        }
        do {
            try await setup.forgetMemory(api, memberID: target.memberID, name: target.note.entry.name)
            if setup.memberID == target.memberID, expanded == target.note.id { expanded = nil }
        } catch is CancellationError {
            // The view went away; the entry stays as the server still holds it.
        } catch {
            // A switch may have happened mid-request; the failure belongs to the member targeted.
            if setup.memberID == target.memberID { self.error = error.riffetMessage }
        }
    }

    /// A topic file's front matter names it and says what it holds; without one its first heading does, else the file name.
    private static func describe(_ entry: AssistantMemoryEntry) -> Note {
        var text = entry.text
        var fields: [String: String] = [:]
        if text.hasPrefix("---\n"), let close = text.range(of: "\n---", range: text.index(text.startIndex, offsetBy: 4)..<text.endIndex) {
            for line in text[text.index(text.startIndex, offsetBy: 4)..<close.lowerBound].split(separator: "\n") {
                guard let colon = line.firstIndex(of: ":") else { continue }
                fields[String(line[..<colon])] = line[line.index(after: colon)...].trimmingCharacters(in: CharacterSet.whitespaces.union(CharacterSet(charactersIn: "\"'")))
            }
            text = String(text[close.upperBound...])
        }
        text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        var heading: String?
        if text.hasPrefix("# ") {
            let end = text.firstIndex(of: "\n") ?? text.endIndex
            heading = String(text[text.index(text.startIndex, offsetBy: 2)..<end]).trimmingCharacters(in: .whitespaces)
            text = String(text[end...]).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let name = entry.name.hasSuffix(".md") ? String(entry.name.dropLast(3)) : entry.name
        let title = [fields["name"], heading].compactMap { $0 }.first { !$0.isEmpty } ?? name
        return Note(entry: entry, title: title, note: fields["description"] ?? "", body: text)
    }
}

/// `AGENTS.md`: a new conversation reads it, one already running keeps what it read.
struct AssistantRulesView: View {
    let workbench: Workbench
    let setup: AssistantSetup
    @State private var text = ""
    @State private var seeded = false
    @State private var busy = false
    @State private var error: String?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette

    private var dirty: Bool { seeded && text != setup.instructions?.text }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextEditor(text: $text).riffetFont(.mono).foregroundStyle(palette.fg).tint(palette.accent)
                .scrollContentBackground(.hidden).disabled(!seeded || busy)
                .padding(.horizontal, RiffetMetrics.pageInset)
            VStack(alignment: .leading, spacing: 4) {
                Text("下次启动时生效").riffetFont(.caption).foregroundStyle(palette.fg3)
                if let error { RiffetNotice(kind: .error, message: error) }
            }
            .padding(.horizontal, RiffetMetrics.pageInset).padding(.bottom, RiffetMetrics.pageInset)
        }
        .background(palette.bg)
        .overlay { if !seeded { ProgressView() } }
        .navigationTitle(String(localized: "规则", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                if busy { ProgressView() } else {
                    Button { Task { await write(nil) } } label: { Image(systemName: "arrow.uturn.backward") }
                        .disabled(setup.instructions?.custom != true)
                        .accessibilityLabel(String(localized: "恢复默认", bundle: .riffet))
                }
            }
            ToolbarItem(placement: .confirmationAction) {
                Button("保存") { Task { await write(text) } }.disabled(!dirty || busy || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .task(id: setup.instructions?.text) {
            // What is typed is not replaced by a later read.
            if !seeded || !dirty, let saved = setup.instructions { text = saved.text; seeded = true }
        }
    }

    private func write(_ value: String?) async {
        guard let api = workbench.api, let id = setup.memberID, !busy else { return }
        busy = true; error = nil
        defer { busy = false }
        do {
            setup.instructions = try await api.saveMemberInstructions(id: id, text: value)
            dismiss()
        } catch { self.error = error.riffetMessage }
    }
}

/// What the assistant follows over time; the owner can end one, and the assistant makes them.
struct AssistantDelegationsView: View {
    let workbench: Workbench
    let setup: AssistantSetup
    @State private var busy: String?
    @Environment(\.palette) private var palette

    var body: some View {
        let items = setup.delegations
        RiffetList {
            ForEach(items ?? [], id: \.id) { item in
                let active = item.state == "active"
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.goal).riffetFont(.body).foregroundStyle(active ? palette.fg : palette.fg3).lineLimit(2)
                        Text(trigger(item.trigger)).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
                    }
                    Spacer(minLength: 8)
                    if active {
                        Button(String(localized: "结束", bundle: .riffet)) { Task { await end(item) } }
                            .buttonStyle(.borderless).tint(palette.danger).disabled(busy == item.id)
                    } else {
                        Text("已结束").riffetFont(.caption).foregroundStyle(palette.fg3)
                    }
                }
            }
        }
        .overlay {
            if items == nil { ProgressView() }
            else if items?.isEmpty == true { Text("还没有委托").riffetFont(.body).foregroundStyle(palette.fg3) }
        }
        .navigationTitle(String(localized: "委托", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
    }

    private func trigger(_ trigger: AssistantDelegationTrigger) -> String {
        if trigger.kind == "task-status", let number = trigger.taskNumber?.intValue {
            let status = switch trigger.status {
            case "todo": String(localized: "待办", bundle: .riffet)
            case "doing": String(localized: "进行中", bundle: .riffet)
            case "watching": String(localized: "暂缓", bundle: .riffet)
            case "review": String(localized: "待验收", bundle: .riffet)
            case "done": String(localized: "已完成", bundle: .riffet)
            case "cancelled": String(localized: "已取消", bundle: .riffet)
            default: ""
            }
            return status.isEmpty ? "#\(number)" : "#\(number) · \(status)"
        }
        return switch trigger.kind {
        case "schedule": String(localized: "定时 \(trigger.cron ?? "")", bundle: .riffet)
        case "github-release": String(localized: "\(trigger.repo ?? "") 发版", bundle: .riffet)
        case "plugin-event": trigger.topic ?? ""
        case "webhook": "Webhook"
        default: String(localized: "\(trigger.url ?? "") 有变化", bundle: .riffet)
        }
    }

    private func end(_ item: AssistantDelegation) async {
        guard let api = workbench.api, busy == nil else { return }
        busy = item.id
        defer { busy = nil }
        if let ended = try? await api.endTeamDelegation(id: item.id) {
            setup.delegations = setup.delegations?.map { $0.id == ended.id ? ended : $0 }
        }
    }
}
