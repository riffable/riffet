import SwiftUI

// The page shells of docs/design/system/mobile.md §2 on the iPhone (ios.md §3.2): the edit page, the
// picker sheet, and the parts a panel is built from (§2.7). Pages use these rather than assembling a
// sheet, a bar and a guard of their own.

// MARK: - Edit page

/// An edit or create page (mobile.md §2.3), presented as a sheet: Cancel on the leading edge, the save
/// verb on the trailing edge (off while nothing changed), a spinner in its place while saving, and the
/// unsaved-changes guard. `save` returns whether the page should close; on false the page stays with
/// the reader's input, and the page shows the reason itself (a `RiffetNotice` in its content).
struct RiffetEditPage<Content: View>: View {
    let title: String
    var saveTitle = String(localized: "保存", bundle: .riffet)
    let dirty: Bool
    /// Whether the input can be saved at all (a required field filled); saving also needs `dirty`
    /// unless `alwaysSavable` (a create page whose defaults are already valid).
    var canSave = true
    var alwaysSavable = false
    let save: () async -> Bool
    @ViewBuilder var content: () -> Content
    @Environment(\.dismiss) private var dismiss
    @State private var saving = false
    @State private var confirming = false

    var body: some View {
        NavigationStack {
            RiffetForm { content() }
                .disabled(saving)
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(String(localized: "取消", bundle: .riffet)) { if dirty { confirming = true } else { dismiss() } }
                            .disabled(saving)
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        if saving { ProgressView() }
                        else {
                            Button(saveTitle) { run() }
                                .disabled(!canSave || !(dirty || alwaysSavable))
                                .keyboardShortcut(.defaultAction)
                        }
                    }
                }
                .riffetUnsavedGuard(dirty: dirty, locked: saving, confirming: $confirming) { dismiss() }
        }
    }

    private func run() {
        saving = true
        Task {
            let close = await save()
            saving = false
            if close { dismiss() }
        }
    }
}

// MARK: - Picker sheet

/// One value of a picker sheet: a title and an optional second line that tells it apart.
struct RiffetPickerOption<ID: Hashable>: Identifiable {
    let id: ID
    let title: String
    var subtitle: String? = nil
}

/// Choosing one value from five or more (mobile.md §2.5): a sheet with a title, a search field when
/// there are more than eight, one column of options, the current one checked at the end. Choosing
/// closes it. Two to four nearby values are a `Picker(.menu)` instead.
struct RiffetPickerSheet<ID: Hashable>: View {
    let title: String
    let options: [RiffetPickerOption<ID>]
    @Binding var selection: ID
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var query = ""

    private var shown: [RiffetPickerOption<ID>] {
        let needle = query.trimmingCharacters(in: .whitespaces)
        guard !needle.isEmpty else { return options }
        return options.filter { $0.title.localizedCaseInsensitiveContains(needle) || ($0.subtitle?.localizedCaseInsensitiveContains(needle) ?? false) }
    }

    var body: some View {
        NavigationStack {
            RiffetList {
                ForEach(shown) { option in
                    SettingsCheckRow(title: option.title, subtitle: option.subtitle, selected: option.id == selection) {
                        selection = option.id
                        dismiss()
                    }
                }
            }
            .overlay { if shown.isEmpty && !query.isEmpty { ContentUnavailableView.search(text: query) } }
            .modifier(PickerSearch(enabled: options.count > 8, query: $query))
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private struct PickerSearch: ViewModifier {
        let enabled: Bool
        @Binding var query: String
        func body(content: Content) -> some View {
            if enabled { content.searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always)) } else { content }
        }
    }
}

/// A settings row for a value chosen from several (mobile.md §2.4, 选择行): the title and the current
/// value at the end. Up to eight values with no second line open the system menu on the row; more, or
/// values that need their second line, open the picker sheet (ios.md §4.1).
struct RiffetPickerRow<ID: Hashable>: View {
    let title: String
    var symbol: String? = nil
    let options: [RiffetPickerOption<ID>]
    @Binding var selection: ID
    @State private var open = false
    @Environment(\.palette) private var palette

    static func fitsMenu(_ options: [RiffetPickerOption<ID>]) -> Bool {
        options.count <= RiffetMenuLimit.values && options.allSatisfy { $0.subtitle == nil }
    }

    var body: some View {
        if Self.fitsMenu(options) {
            Picker(selection: $selection) {
                ForEach(options) { option in Text(verbatim: option.title).tag(option.id) }
            } label: {
                HStack(spacing: 12) {
                    if let symbol { SettingsIcon(symbol: symbol) }
                    Text(title).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
                }
            }
            .pickerStyle(.menu)
            .tint(palette.fg3)
        } else {
            // Up and down, not the › of a row that goes to a page: the value is chosen here (mobile.md §2.4).
            // The system menu's picker above draws the same mark itself.
            Button { open = true } label: {
                HStack(spacing: RiffetMetrics.terminalInset) {
                    SettingsRowLabel(title: title, symbol: symbol, value: options.first { $0.id == selection }?.title)
                    Image(systemName: "chevron.up.chevron.down").riffetFont(.caption, weight: .semibold).foregroundStyle(palette.fg4)
                        .accessibilityHidden(true)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .sheet(isPresented: $open) { RiffetPickerSheet(title: title, options: options, selection: $selection) }
            .accessibilityValue(options.first { $0.id == selection }?.title ?? "")
        }
    }
}

/// How much a system menu holds before something heavier takes over (ios.md §4.3).
enum RiffetMenuLimit {
    /// Values chosen in place: more than this open the picker sheet, which also searches.
    static let values = 8
    /// Rows on a menu's first level; past it the less frequent ones go into a submenu.
    static let rows = 8
}

// MARK: - Picker panel

/// A picker with fixed parts (ios.md §4.3), the composer's model chip: a sheet from the bottom at
/// `RiffetPanelMetrics.fraction` of the screen, draggable to full height, with its own navigation stack
/// so one row can lead a level in (更多设置) and back. Scope rows stay on top and actions at the bottom
/// (`RiffetPanelBar`); only the list between them scrolls, and scrolling it never resizes the sheet.
/// No drag indicator and no title: the scope rows are the panel's top edge, and it still drags.
struct RiffetPanelSheet<Panel: View>: ViewModifier {
    @Binding var isPresented: Bool
    var onDismiss: (() -> Void)?
    @ViewBuilder let panel: () -> Panel
    @Environment(\.dynamicTypeSize) private var typeSize

    func body(content: Content) -> some View {
        let large = typeSize.isAccessibilitySize
        return content.sheet(isPresented: $isPresented, onDismiss: onDismiss) {
            NavigationStack { panel() }
                .presentationDetents(large ? [.large] : [.fraction(RiffetPanelMetrics.fraction), .large])
                .presentationDragIndicator(.hidden)
                .presentationContentInteraction(.scrolls)
        }
    }
}

extension View {
    func riffetPanelSheet<Panel: View>(isPresented: Binding<Bool>, onDismiss: (() -> Void)? = nil, @ViewBuilder panel: @escaping () -> Panel) -> ModifiedContent<Self, RiffetPanelSheet<Panel>> {
        modifier(RiffetPanelSheet(isPresented: isPresented, onDismiss: onDismiss, panel: panel))
    }
}

/// The system adapts the anchored presentation to a sheet in compact windows.
struct RiffetAdaptivePicker<Panel: View>: ViewModifier {
    @Binding var isPresented: Bool
    let modelPanel: Bool
    let height: CGFloat?
    var onDismiss: (() -> Void)?
    @ViewBuilder let panel: () -> Panel
    @Environment(\.padLayout) private var layout
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize

    func body(content: Content) -> some View {
        let maximum = min(layout.height * RiffetPanelMetrics.fraction, RiffetMetrics.tabletPickerMaxHeight)
        let anchoredHeight = height.map { min($0, maximum) } ?? (modelPanel ? maximum : nil)
        let opaque = layout.isTablet || layout.windowed
        Group {
            if layout.isTablet {
                content.popover(isPresented: $isPresented, attachmentAnchor: .rect(.bounds)) {
                    pickerBody(opaque: opaque, anchoredHeight: anchoredHeight, maximum: maximum)
                        .presentationCompactAdaptation(horizontal: .sheet, vertical: .sheet)
                }
            } else {
                content.sheet(isPresented: $isPresented) {
                    pickerBody(opaque: opaque, anchoredHeight: nil, maximum: maximum)
                }
            }
        }
        .onChange(of: isPresented) { _, shown in
            if !shown, let onDismiss {
                Task { @MainActor in
                    await Task.yield()
                    onDismiss()
                }
            }
        }
    }

    @ViewBuilder
    private func pickerBody(opaque: Bool, anchoredHeight: CGFloat?, maximum: CGFloat) -> some View {
        Group {
            if modelPanel {
                NavigationStack { panel() }
                    .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.fraction(RiffetPanelMetrics.fraction), .large])
                    .presentationDragIndicator(.hidden)
                    .presentationContentInteraction(.scrolls)
            } else { panel() }
        }
        .frame(width: layout.isTablet ? RiffetMetrics.pickerWidth : nil,
               height: layout.isTablet ? anchoredHeight : nil)
        .frame(maxHeight: layout.isTablet ? maximum : nil)
        .background(opaque ? palette.bgPopover : .clear)
        .presentationBackground(opaque ? AnyShapeStyle(palette.bgPopover) : AnyShapeStyle(.regularMaterial))
    }
}

extension View {
    func riffetAdaptivePicker<Panel: View>(isPresented: Binding<Bool>, modelPanel: Bool = false,
                                        height: CGFloat? = nil, onDismiss: (() -> Void)? = nil,
                                        @ViewBuilder panel: @escaping () -> Panel) -> ModifiedContent<Self, RiffetAdaptivePicker<Panel>> {
        modifier(RiffetAdaptivePicker(isPresented: isPresented, modelPanel: modelPanel, height: height, onDismiss: onDismiss, panel: panel))
    }
}

enum RiffetPanelMetrics {
    /// The panel's first height: the scope rows, about six rows of the list and the action bar.
    static let fraction: CGFloat = 0.62
    /// Above and below the rows of a bar.
    static let gap: CGFloat = 6
    /// Rows a list shows while its values load, so the panel keeps its layout (ios.md §4.4, 骨架).
    static let placeholderRows = 6
}

/// A fixed bar of a picker panel, above (`.top`: scope rows) or below (`.bottom`: parameters, the way on
/// to more) the list in a `VStack`, so the list scrolls between them and never under them. On iOS 26 it
/// has no fill, the sheet's glass shows through; earlier systems give it the page colour and a hairline
/// towards the list.
struct RiffetPanelBar<Content: View>: View {
    let edge: VerticalEdge
    @ViewBuilder let content: () -> Content
    @Environment(\.palette) private var palette
    @Environment(\.displayScale) private var scale

    var body: some View {
        let rows = VStack(alignment: .leading, spacing: 0) { content() }
            .padding(.vertical, RiffetPanelMetrics.gap)
            .frame(maxWidth: .infinity, alignment: .leading)
        if #available(iOS 26.0, *) {
            rows
        } else {
            VStack(spacing: 0) {
                if edge == .bottom { hairline }
                rows
                if edge == .top { hairline }
            }
            .background(palette.bg)
        }
    }

    private var hairline: some View { Rectangle().fill(palette.line).frame(height: 1 / scale) }
}

// MARK: - Fitted sheet

/// A sheet with a few lines of content (ios.md §4.3): as tall as its content, still draggable to full
/// height. The content is laid out in a scroll view; put a `NavigationStack` around this, not inside.
struct RiffetFittedSheet<Body: View>: View {
    @ViewBuilder let content: () -> Body
    @State private var height: CGFloat = 0
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.palette) private var palette

    var body: some View {
        ScrollView {
            content()
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.bottom, RiffetMetrics.pageInset)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        }
        .scrollBounceBehavior(.basedOnSize)
        .background(palette.bg)
        .presentationDetents(typeSize.isAccessibilitySize || height <= 0 ? [.large] : [.height(height + Self.chrome), .large])
        .presentationDragIndicator(.visible)
        .riffetTypeBoundary()
    }

    /// The navigation bar and the bottom safe area around the content.
    private static var chrome: CGFloat { 56 + 34 }
}

// MARK: - Panel parts

/// The title of a panel or a page that carries a state line under it (a conversation's details: its
/// name, then "运行中 · 3 分钟前"). Goes in the bar's principal slot.
struct RiffetBarTitle: View {
    let title: String
    var status: String? = nil
    var alignment: HorizontalAlignment = .center
    var weight: Font.Weight?
    @Environment(\.palette) private var palette
    var body: some View {
        VStack(alignment: alignment, spacing: 0) {
            Text(title).riffetFont(.barTitle, weight: weight).foregroundStyle(palette.fg).lineLimit(1)
            if let status, !status.isEmpty {
                Text(status).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// One cell of a `RiffetPaneActionBar`.
struct RiffetPaneAction: Identifiable {
    let id = UUID()
    let symbol: String
    let title: String
    var enabled = true
    var destructive = false
    let action: () -> Void
}

/// A row of two to four equal cells on a group card, a symbol over a one-word label: a panel's
/// destinations (变更, 文件, 终端, 查找) and, in a second bar, its small actions (置顶, 重命名…). Put it
/// in its own `Section` with zero row insets.
struct RiffetPaneActionBar: View {
    let actions: [RiffetPaneAction]
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 0) {
            ForEach(actions.prefix(4)) { item in
                Button(action: item.action) {
                    VStack(spacing: 6) {
                        Image(systemName: item.symbol).riffetFont(.barTitle, weight: .regular)
                        Text(item.title).riffetFont(.caption).lineLimit(1)
                    }
                    .foregroundStyle(item.destructive ? palette.danger : palette.fg)
                    .frame(maxWidth: .infinity, minHeight: RiffetMetrics.settingsRowHeight * 3 / 2)
                    .contentShape(Rectangle())
                }
                .buttonStyle(RiffetDimPressStyle())
                .disabled(!item.enabled)
                .opacity(item.enabled ? 1 : 0.4)
            }
        }
        .listRowInsets(EdgeInsets())
    }
}

/// A fact in a panel or detail page (mobile.md §2.7): the label, then the value at the end in the third
/// text colour on one line. `mono` for what is code (a hash, a command); a path keeps its end
/// (`truncation: .head`). A long press copies the value.
struct RiffetValueRow: View {
    let label: String
    let value: String
    var mono = false
    var truncation: Text.TruncationMode = .tail
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 12) {
            Text(label).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1).layoutPriority(1)
            Spacer(minLength: 8)
            Text(value).riffetFont(mono ? .monoSmall : .body).foregroundStyle(palette.fg3)
                .lineLimit(1).truncationMode(truncation)
        }
        .accessibilityElement(children: .combine)
        .contextMenu {
            Button(String(localized: "复制", bundle: .riffet), systemImage: "doc.on.doc") { UIPasteboard.general.string = value }
        }
    }
}
