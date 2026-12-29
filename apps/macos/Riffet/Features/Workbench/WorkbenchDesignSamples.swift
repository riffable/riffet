#if DEBUG
import SwiftUI
import RiffetKit

/// Local samples only. Changing the sample doesn't edit the workbench or its display preferences.
struct WorkbenchDesignSamples: View {
    static let windowID = "workbench-design"
    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var scheme
    @State private var dark: Bool?
    @State private var density = DisplayPreferences.shared.density
    @State private var scale = DisplayPreferences.shared.textScale
    @State private var running = false
    @State private var teamCollapsed = true
    @State private var query = ""
    @State private var enabled = true

    var body: some View {
        let style = DisplayPreferences.shared.style
        let transcript = TranscriptStyle.current(dark: scheme == .dark, scale: scale, density: density)
        VStack(spacing: Space.lg) {
            HStack(spacing: Space.md) {
                FormSegmented("明暗", selection: Binding(get: { dark ?? (scheme == .dark) }, set: { dark = $0 })) {
                    Text("浅色").tag(false)
                    Text("深色").tag(true)
                }
                FormSegmented("文字大小", selection: $scale) {
                    Text("小").tag(0.9)
                    Text("标准").tag(1.0)
                    Text("大").tag(1.1)
                    Text("特大").tag(1.2)
                }
                FormSegmented("间距", selection: $density) {
                    Text("紧凑").tag(0.75)
                    Text("标准").tag(1.0)
                    Text("宽松").tag(1.25)
                }
                FormSegmented("状态", selection: $running) {
                    Text("处理中").tag(true)
                    Text("已处理").tag(false)
                }
            }
            .labelsHidden()
            .fixedSize()
            .padding(.top, Space.lg)

            ScrollView {
                VStack(spacing: Space.xl) {
                    HStack(alignment: .top, spacing: Space.xl) {
                        VStack(spacing: 0) {
                            VStack(alignment: .leading, spacing: 0) {
                                CustomSectionTitle(title: String(localized: "团队"), style: style, collapsed: $teamCollapsed) { EmptyView() }
                                if !teamCollapsed {
                                    Text("暂无成员")
                                        .font(RiffetFont.label)
                                        .foregroundStyle(palette.fg4)
                                        .padding(.leading, rowInset + iconColumn + Space.sm)
                                        .frame(height: style.layout.sidebarRow)
                                        .padding(.bottom, Space.sm)
                                }
                                CustomSectionTitle(title: String(localized: "会话"), style: style) { EmptyView() }
                            }
                            .padding(.horizontal, sidebarHorizontalInset)
                            DateHeadingSample(style: style)
                                .frame(height: style.layout.sidebarRow + Space.xs)
                            SidebarTaskSample(style: style)
                                .frame(height: style.layout.sidebarRow)
                        }
                        .frame(width: style.layout.sidebarWidth)
                        .background(palette.bgSidebar, in: RoundedRectangle(cornerRadius: Radius.card, style: .continuous))

                        VStack(alignment: .leading, spacing: Space.md) {
                            floatingHeader
                                .padding(.bottom, Space.lg)
                                .background(palette.bg)
                                .floatingSurface(cornerRadius: Radius.floating)
                            HStack(spacing: Space.sm) {
                                RiffetSearchField(prompt: String(localized: "搜索设置"), text: $query)
                                    .disabled(!enabled)
                                Toggle("启用", isOn: $enabled).toggleStyle(.riffetSwitch).fixedSize()
                            }
                        }
                    }
                    TranscriptSample(style: transcript, running: running)
                        .padding([.horizontal, .bottom], Space.xl)
                        .background(palette.bg, in: RoundedRectangle(cornerRadius: Radius.card, style: .continuous))
                }
                .padding(Space.xl)
            }
        }
        .frame(minWidth: 660, minHeight: 400)
        .background(palette.bgSubtle)
        .preferredColorScheme(dark.map { $0 ? .dark : .light })
    }
}

private struct DateHeadingSample: NSViewRepresentable {
    let style: StyleSpec
    func makeNSView(context: Context) -> SidebarLabelCell { SidebarLabelCell(frame: .zero) }
    func updateNSView(_ cell: SidebarLabelCell, context: Context) {
        cell.configure(title: String(localized: "今天"), first: true, palette: context.environment.palette, style: style)
    }
}

private struct SidebarTaskSample: NSViewRepresentable {
    let style: StyleSpec
    private static let session = Kotlinx_serialization_jsonJson.companion.decodeFromString(
        deserializer: Session.companion.serializer(),
        string: #"{"id":"sample","projectId":"sample","kind":"native","title":"Riffet","tags":[],"state":"idle","mode":"default","createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:00:00Z"}"#
    ) as? Session

    func makeNSView(context: Context) -> SidebarSessionCell { SidebarSessionCell(frame: .zero) }
    func updateNSView(_ cell: SidebarSessionCell, context: Context) {
        guard let session = Self.session else { return }
        cell.configure(session: session, showProject: false, projectName: nil, serverBadge: nil, taskStatus: "done",
                       selected: false, unread: false, hovered: false, appearsActive: context.environment.appearsActive,
                       palette: context.environment.palette, style: style, nowMillis: 1_767_225_600_000)
    }
}

private struct ChapterSample: NSViewRepresentable {
    let style: TranscriptStyle
    let titles: [String]
    @Binding var active: Int
    func makeNSView(context: Context) -> ChapterNavigationView { ChapterNavigationView(frame: .zero) }
    func updateNSView(_ view: ChapterNavigationView, context: Context) {
        view.style = style
        view.onJump = { active = $0 }
        view.present(owner: "sample", titles: titles, active: active,
                     frame: CGRect(x: 0, y: 0, width: Space.xl, height: ChapterNavigationView.preferredHeight(count: titles.count, compact: true)),
                     compact: true)
    }
}

private struct TranscriptSample: View {
    let style: TranscriptStyle
    let running: Bool
    @State private var expanded = true
    @State private var opened: Set<String> = []
    @State private var chapter = 0
    @State private var width: CGFloat = 0

    var body: some View {
        let gutter = Space.xl + Space.md
        VStack(spacing: 0) {
            if width > gutter {
                let layouts = rows(width: width - gutter)
                ForEach(layouts.indices, id: \.self) { index in
                    let layout = layouts[index]
                    SampleCell(style: style, layout: layout) { action in
                        switch action {
                        case .toggleProcess: expanded.toggle()
                        case let .toggle(id):
                            if !opened.insert(id).inserted { opened.remove(id) }
                        default: break
                        }
                    }
                    .frame(height: layout.height)
                    .padding(.leading, gutter)
                    .overlay(alignment: .topLeading) {
                        if let body = layout.answerBody, !layout.chapters.isEmpty {
                            ChapterSample(style: style, titles: layout.chapters.map(\.title), active: $chapter)
                                .frame(width: Space.xl, height: ChapterNavigationView.preferredHeight(count: layout.chapters.count, compact: true))
                                .offset(y: body.minY)
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    }

    private func rows(width: CGFloat) -> [RowLayout] {
        // Decode through Kotlin so the tool's data is a JsonObject, just like an incoming event.
        let json = #"{"sequence":1,"sessionId":"sample","type":"tool","createdAt":"2026-01-01T00:00:00Z","data":{"title":"git status","kind":"execute","status":"completed","command":"git status"}}"#
        guard let base = Kotlinx_serialization_jsonJson.companion.decodeFromString(deserializer: WorkbenchEvent.companion.serializer(), string: json) as? WorkbenchEvent else { return [] }
        let event = ProjectedEvent(base: base, projectionKey: "sample", sourceEvents: [base], turn: nil)
        let prompt = TimelineItemUser(key: "prompt", text: String(localized: "今天的工作"), event: event, attachments: [], run: nil, references: [], failureShown: false, from: nil, senderName: nil)
        let user = TimelineRowSingle(key: "user", item: prompt, turnKey: "sample", settled: true, footer: .none, answerText: nil, stopped: false)
        let process = TimelineRowProcess(key: "process", turnKey: "sample", items: [
            TimelineItemThought(key: "thought", text: "Review changes", channel: .thinking, event: event),
            TimelineItemThought(key: "note", text: String(localized: "先检查项目进度，再继续处理等待确认的会话。"), channel: .narration, event: event),
            TimelineItemTool(key: "tool", event: event, job: nil, subagent: nil, activity: nil)
        ], running: running, turnActive: running, settled: !running, endsTurn: running, toolCount: 1, issueCount: 0,
           startedAt: nil, endedAt: nil, answerText: nil, interrupted: false, stopped: false, followedByAnswer: !running, canAutoFold: !running, footer: .none)
        let markdown = """
        **Riffet** · `main`

        ### \(String(localized: "变更"))

        `git diff --stat`

        ### \(String(localized: "文件"))

        `README.md`

        ### \(String(localized: "终端"))

        `git status`
        """
        let answer = TimelineItemAssistant(key: "answer", text: markdown, event: event, phase: nil)
        let result = TimelineRowSingle(key: "result", item: answer, turnKey: "sample", settled: true, footer: .none, answerText: nil, stopped: false)
        let ui = TranscriptUIStore(completedProcessesOpen: expanded)
        if running && !expanded { ui.toggleProcess(process, key: process.key) }
        for id in opened { ui.toggle(.toggle(id), row: process.key) }
        var builder = RowBuilder(style: style, width: width, ui: ui, root: nil, projectId: nil, stale: true)
        var layouts = [
            builder.build(.timeline(user, gap: .first, speed: nil), key: user.key),
            builder.build(.timeline(process, gap: .between(user, process, compact: false), speed: nil), key: process.key),
        ]
        if !running {
            layouts.append(builder.build(.timeline(result, gap: .between(process, result, compact: false), speed: nil), key: result.key))
        }
        return layouts
    }
}

private struct SampleCell: NSViewRepresentable {
    let style: TranscriptStyle
    let layout: RowLayout
    let action: (TranscriptAction) -> Void
    func makeNSView(context: Context) -> TranscriptCell { TranscriptCell(style: style) }
    func updateNSView(_ cell: TranscriptCell, context: Context) {
        cell.onAction = action
        cell.configure(key: "sample", layout: layout, style: style)
    }
}
#endif
