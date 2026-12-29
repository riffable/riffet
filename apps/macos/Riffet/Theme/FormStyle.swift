import AppKit
import SwiftUI

extension View {
    /// A settings form, drawn by the app (DECISIONS 2026-12-12): each `Section` is a card on the page with
    /// its header above and footer below, its rows split by one `line`; labelled rows put the label on
    /// the left and the control on the right; switches, text fields and choices are the app's own.
    /// Every form uses this, never a system `formStyle`. [column] is the reading width; a sheet whose
    /// content is wider than a settings page (an editor with a preview) passes `.infinity`.
    /// [embedded]: the section cards alone, for a page whose scaffold scrolls and pads (`PageScaffold`).
    func riffetForm(column: CGFloat = RiffetFormStyle.column, embedded: Bool = false) -> some View {
        formStyle(RiffetFormStyle(width: column, embedded: embedded))
            .toggleStyle(.riffetSwitch)
            .labeledContentStyle(RiffetRowStyle())
            .textFieldStyle(RiffetFieldStyle())
            .disclosureGroupStyle(.riffet)
            .environment(\.formRowChrome, RiffetFormStyle.row)
    }

    /// A text field in a form. Every field has the app's bezel now; the parameter is kept for the
    /// call sites that asked for one outside a form.
    func formField(bezeled: Bool = false) -> some View { textFieldStyle(RiffetFieldStyle()) }
}

extension EnvironmentValues {
    /// The page under a form is the grouped surface (`bgGrouped`): cards sit on it without an edge.
    /// Anywhere else (a sheet, a plain page) a card keeps a soft line so it does not melt into the fill.
    @Entry var onGroupedSurface = false
    /// What a form card adds around each row's own view. A list that moves rows by hand
    /// (`SortableList`) measures only its row, and steps by the full row with this.
    @Entry var formRowChrome = FormRowChrome()
}

struct FormRowChrome {
    var minHeight: CGFloat = 0
    var inset: CGFloat = 0

    /// The distance from one row to the next, for a row whose own view is `height` tall.
    func pitch(_ height: CGFloat) -> CGFloat { max(height, minHeight) + 2 * inset }
}

/// `riffetForm()`'s layout: a scrolling column of section cards.
struct RiffetFormStyle: FormStyle {
    var width = Self.column
    var embedded = false

    @ViewBuilder
    func makeBody(configuration: Configuration) -> some View {
        let cards = VStack(alignment: .leading, spacing: Self.sectionGap) {
            ForEach(sections: configuration.content) { section in
                FormSectionCard(section: section)
            }
        }
        if embedded {
            cards
        } else {
            ScrollView {
                cards
                    .frame(maxWidth: width, alignment: .leading)
                    .padding(.horizontal, Space.xl)
                    .padding(.top, Space.xs)
                    .padding(.bottom, Space.xxl)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .scrollIndicators(.automatic)
        }
    }

    /// The reading width of a settings page.
    static let column: CGFloat = 720
    static let sectionGap = Space.lg + Space.xs
    /// A row is at least 48 tall: a line of text or a 28pt control, centred with `inset` above and below.
    static let row = FormRowChrome(minHeight: Space.xxl + Space.lg - 2 * Space.sm, inset: Space.sm)
}

private struct FormSectionCard: View {
    let section: SectionConfiguration
    @Environment(\.palette) private var palette
    @Environment(\.onGroupedSurface) private var grouped

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !section.header.isEmpty {
                section.header
                    .font(RiffetFont.text(RiffetTextSize.sm, weight: .medium))
                    .foregroundStyle(palette.fg)
                    .textCase(nil)
                    .frame(maxWidth: .infinity, minHeight: Space.xl + Space.xs, alignment: .leading)
                    .padding(.bottom, Space.xs)
            }
            if !section.content.isEmpty {
                let shape = RoundedRectangle(cornerRadius: Radius.card, style: .continuous)
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(subviews: section.content) { row in
                        FormRow(first: row.id == section.content.first?.id) { row }
                    }
                }
                .padding(.horizontal, Space.lg)
                .background(palette.bgElevated, in: shape)
                .overlay { if !grouped { shape.strokeBorder(palette.lineSoft, lineWidth: 1) } }
            }
            if !section.footer.isEmpty {
                // A section with only a footer (the pane's scope note) belongs to the card above it.
                let alone = section.header.isEmpty && section.content.isEmpty
                section.footer
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, alone ? Space.sm - RiffetFormStyle.sectionGap : Space.sm)
            }
        }
    }
}

/// One row of a card (`RiffetFormStyle.row`), a `line` above every row but the first, inside the card's padding.
private struct FormRow<Content: View>: View {
    let first: Bool
    @ViewBuilder let content: Content
    @Environment(\.palette) private var palette

    var body: some View {
        content
            .frame(maxWidth: .infinity, minHeight: RiffetFormStyle.row.minHeight, alignment: .leading)
            .padding(.vertical, RiffetFormStyle.row.inset)
            .overlay(alignment: .top) {
                if !first { Rectangle().fill(palette.line).frame(height: 1) }
            }
    }
}

/// `LabeledContent` in a form: the label (and its detail line) on the left, the content on the right.
struct RiffetRowStyle: LabeledContentStyle {
    func makeBody(configuration: Configuration) -> some View { RiffetRow(configuration: configuration) }
}

private struct RiffetRow: View {
    let configuration: LabeledContentStyleConfiguration
    @Environment(\.palette) private var palette
    @Environment(\.labelsVisibility) private var labels

    var body: some View {
        if labels == .hidden {
            configuration.content
        } else {
            LabelControlLayout {
                configuration.label
                    .foregroundStyle(palette.fg)
                configuration.content
                    .foregroundStyle(palette.fg2)
            }
        }
    }
}

/// Label then control: the control gets its own width first (a switch or a choice its size, a text field
/// up to `control`), the label the rest, both centred on the row.
private struct LabelControlLayout: Layout {
    static let control: CGFloat = 280
    static let gap = Space.lg

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard subviews.count == 2 else { return subviews.first?.sizeThatFits(proposal) ?? .zero }
        let (label, control) = measure(width: proposal.width, subviews)
        let width = proposal.width ?? label.width + Self.gap + control.width
        return CGSize(width: width, height: max(label.height, control.height))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard subviews.count == 2 else { subviews.first?.place(at: bounds.origin, proposal: proposal); return }
        let (label, control) = measure(width: bounds.width, subviews)
        subviews[0].place(at: CGPoint(x: bounds.minX, y: bounds.midY), anchor: .leading, proposal: ProposedViewSize(width: label.width, height: nil))
        subviews[1].place(at: CGPoint(x: bounds.maxX, y: bounds.midY), anchor: .trailing, proposal: ProposedViewSize(width: control.width, height: nil))
    }

    private func measure(width: CGFloat?, _ subviews: Subviews) -> (CGSize, CGSize) {
        guard let width else {
            let control = subviews[1].sizeThatFits(.unspecified)
            return (subviews[0].sizeThatFits(.unspecified), CGSize(width: min(control.width, Self.control), height: control.height))
        }
        let control = subviews[1].sizeThatFits(ProposedViewSize(width: min(Self.control, width * 0.6), height: nil))
        let labelWidth = max(0, width - control.width - Self.gap)
        let label = subviews[0].sizeThatFits(ProposedViewSize(width: labelWidth, height: nil))
        return (CGSize(width: labelWidth, height: label.height), control)
    }
}

extension ToggleStyle where Self == RiffetSwitchStyle {
    /// The app's switch: on in the theme's `primary`.
    static var riffetSwitch: RiffetSwitchStyle { RiffetSwitchStyle() }
}

/// A switch drawn by the app: a 32 × 18 track, `primary` when on, a white knob that slides. The label
/// (unless hidden) takes the row's leading side, as a form row does.
struct RiffetSwitchStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        RiffetSwitch(configuration: configuration)
    }
}

private struct RiffetSwitch: View {
    let configuration: ToggleStyleConfiguration
    @Environment(\.palette) private var palette
    @Environment(\.isEnabled) private var enabled
    @Environment(\.labelsVisibility) private var labels
    @Environment(\.controlSize) private var controlSize
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: Space.md) {
            if labels != .hidden {
                configuration.label
                    .font(RiffetFont.label)
                    .foregroundStyle(palette.fg)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            Button { configuration.isOn.toggle() } label: { track }
                .buttonStyle(.plain)
                .accessibilityRepresentation { Toggle(isOn: configuration.$isOn) { configuration.label } }
        }
        .opacity(enabled ? 1 : 0.45)
    }

    private var scale: CGFloat { controlSize == .mini || controlSize == .small ? 0.8 : 1 }

    private var track: some View {
        let width = Space.xxl * scale, height = (Space.lg + Space.xxs) * scale, inset = Space.xxs * scale
        let off = scheme == .dark ? palette.fg.opacity(0.18) : palette.fg.opacity(0.14)
        return Capsule()
            .fill(configuration.isOn ? palette.primary : off)
            .frame(width: width, height: height)
            .overlay(alignment: configuration.isOn ? .trailing : .leading) {
                Circle()
                    .fill(configuration.isOn ? palette.primaryFg : Color.white)
                    .shadow(color: .black.opacity(0.2), radius: 1, y: 0.5)
                    .padding(inset)
            }
            .compositingGroup()
            .animation(reduceMotion ? nil : Motion.fast, value: configuration.isOn)
            .frame(minHeight: Space.xl)
            .contentShape(Rectangle())
    }
}

/// The app's text field: 28 tall, a soft fill (with a hairline in light mode), the theme's accent as a
/// ring while editing. Placeholder and prompt are the field's own.
struct RiffetFieldStyle: TextFieldStyle {
    func _body(configuration: TextField<Self._Label>) -> some View { // swiftlint:disable:this identifier_name
        RiffetFieldChrome { configuration }
    }
}

/// Inline searches share their field chrome. The host owns submission and Escape.
struct RiffetSearchField: View {
    let prompt: String
    @Binding var text: String
    var focus: FocusState<Bool>.Binding?
    var busy = false
    @FocusState private var localFocus: Bool
    @Environment(\.palette) private var palette

    var body: some View {
        let fieldFocus = focus ?? $localFocus
        HStack(spacing: Space.xs + Space.xxs) {
            Image(icon: "magnifyingglass")
                .font(RiffetFont.caption)
                .foregroundStyle(palette.fg4)
                .accessibilityHidden(true)
            TextField(prompt, text: $text, prompt: Text(prompt).foregroundStyle(palette.fg3))
                .textFieldStyle(.plain)
                .font(RiffetFont.label)
                .foregroundStyle(palette.fg)
                .focused(fieldFocus)
                .accessibilityLabel(prompt)
            if busy { Spinner(size: .mini) }
            if !text.isEmpty {
                Button {
                    text = ""
                    fieldFocus.wrappedValue = true
                } label: {
                    Image(icon: "xmark.circle.fill").font(RiffetFont.caption)
                }
                .buttonStyle(IconButtonStyle(size: Space.xl))
                .tip("清除搜索")
                .accessibilityLabel("清除搜索")
            }
        }
        .padding(.leading, Space.sm)
        .padding(.trailing, text.isEmpty ? Space.sm : Space.xxs)
        .frame(minHeight: Space.xl + Space.xs)
        .fieldBezel(focused: fieldFocus.wrappedValue)
    }
}

private struct RiffetFieldChrome<Field: View>: View {
    @ViewBuilder let field: Field
    @FocusState private var focused: Bool

    var body: some View {
        field
            .textFieldStyle(.plain)
            .focused($focused)
            .padding(.horizontal, Space.sm)
            // A field that wraps onto more lines keeps the single line's margin above and below.
            .padding(.vertical, Space.xs)
            .frame(minHeight: Space.xl + Space.xs)
            .fieldBezel(focused: focused)
    }
}

extension View {
    /// The bezel every text input shares: the fill, a hairline in light mode, the accent ring while focused.
    func fieldBezel(focused: Bool) -> some View { modifier(FieldBezel(focused: focused)) }

    /// A multi-line `TextEditor` drawn as the app's field, at least [minHeight] tall.
    func riffetEditor(minHeight: CGFloat = 80) -> some View { modifier(RiffetEditorChrome(minHeight: minHeight)) }
}

private struct FieldBezel: ViewModifier {
    let focused: Bool
    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var scheme
    @Environment(\.isEnabled) private var enabled

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
        content
            .background(scheme == .dark ? palette.bgHover : palette.bg, in: shape)
            .overlay {
                shape.strokeBorder(focused ? palette.accent : (scheme == .dark ? Color.clear : palette.lineStrong), lineWidth: focused ? 1 : 0.5)
            }
            .opacity(enabled ? 1 : 0.5)
    }
}

private struct RiffetEditorChrome: ViewModifier {
    let minHeight: CGFloat
    @FocusState private var focused: Bool

    func body(content: Content) -> some View {
        content
            .font(RiffetFont.body)
            .scrollContentBackground(.hidden)
            .focused($focused)
            // The text view keeps a few points of its own inside; together they make the field's margin.
            .padding(.horizontal, Space.xs)
            .padding(.vertical, Space.xs)
            .frame(minHeight: minHeight)
            .fieldBezel(focused: focused)
    }
}

/// A choice in a form, written like a `Picker`: options tagged with their values. Closed, it is the
/// chosen option and a down chevron, with no bezel; open, the options are a menu with the chosen one
/// checked. The title is the row's label (hidden with `.labelsHidden()`).
struct FormPicker<Value: Hashable, Content: View, Title: View>: View {
    @Binding var selection: Value
    @ViewBuilder var content: Content
    @ViewBuilder var title: Title

    init(selection: Binding<Value>, @ViewBuilder content: () -> Content, @ViewBuilder label: () -> Title) {
        _selection = selection
        self.content = content()
        self.title = label()
    }

    var body: some View {
        LabeledContent {
            FormChoice(selection: $selection) { content }
        } label: {
            title
        }
    }
}

extension FormPicker where Title == Text {
    init(_ titleKey: LocalizedStringKey, selection: Binding<Value>, @ViewBuilder content: () -> Content) {
        self.init(selection: selection, content: content) { Text(titleKey) }
    }

    @_disfavoredOverload
    init<S: StringProtocol>(_ title: S, selection: Binding<Value>, @ViewBuilder content: () -> Content) {
        self.init(selection: selection, content: content) { Text(title) }
    }
}

/// The closed choice on its own, for a row that draws its own label: the chosen option and a chevron.
/// Open, the options are a list on the drawn menu's surface (`stylePopover`), rows as the drawn
/// menu's (32 tall, the chosen one checked at the trailing edge); an untagged option (a `Divider`)
/// is a rule between groups. ↑ ↓ move, Return picks, Esc closes.
struct FormChoice<Value: Hashable, Content: View>: View {
    @Binding var selection: Value
    @ViewBuilder var content: Content
    @Environment(\.palette) private var palette
    @Environment(\.isEnabled) private var enabled
    @State private var hovering = false
    @State private var open = false

    var body: some View {
        Button { open.toggle() } label: {
            HStack(spacing: Space.xs + Space.xxs) {
                Group(subviews: content) { options in
                    ForEach(options) { option in
                        if option.containerValues.tag(for: Value.self) == selection { option }
                    }
                }
                .lineLimit(1)
                .foregroundStyle(palette.fg)
                Image(icon: "chevron.down")
                    .font(.riffet(size: S(9), weight: .medium)) // design-rules: allow a chevron is a glyph size, not a text step
                    .foregroundStyle(palette.fg3)
            }
            .font(RiffetFont.label)
            .padding(.horizontal, Space.sm)
            .frame(height: Space.xl + Space.xxs)
            .background(RoundedRectangle(cornerRadius: Radius.control, style: .continuous).fill((hovering || open) && enabled ? palette.bgHover : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.trailing, -Space.sm)
        .onHover { hovering = $0 }
        .opacity(enabled ? 1 : 0.5)
        .stylePopover(isPresented: $open, arrowEdge: .bottom) {
            FormChoiceList(selection: $selection, open: $open) { content }
        }
    }
}

private struct FormChoiceList<Value: Hashable, Content: View>: View {
    @Binding var selection: Value
    @Binding var open: Bool
    @ViewBuilder var content: Content
    @Environment(\.palette) private var palette
    @Environment(\.displayScale) private var scale
    @State private var highlighted: Value?
    @FocusState private var focused: Bool

    private static var pad: CGFloat { Space.xs }
    private static var row: CGFloat { Space.xxl }
    private static var rule: CGFloat { Space.sm + 1 }
    private static var maxHeight: CGFloat { 360 }

    var body: some View {
        Group(subviews: content) { options in
            let values = options.compactMap { $0.containerValues.tag(for: Value.self) }
            let rules = options.count - values.count
            let height = CGFloat(values.count) * Self.row + CGFloat(rules) * Self.rule + 2 * Self.pad
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(options) { option in
                            if let value = option.containerValues.tag(for: Value.self) {
                                row(option, value: value).id(value)
                            } else {
                                Rectangle().fill(palette.line)
                                    .frame(height: 1 / scale)
                                    .padding(.horizontal, Space.sm)
                                    .frame(height: Self.rule)
                            }
                        }
                    }
                    .padding(Self.pad)
                    .frame(minWidth: 176, maxWidth: 360, alignment: .leading)
                }
                .scrollBounceBehavior(.basedOnSize)
                .scrollIndicators(height > Self.maxHeight ? .automatic : .never)
                .frame(height: min(height, Self.maxHeight))
                .fixedSize(horizontal: true, vertical: false)
                .focusable()
                .focusEffectDisabled()
                .focused($focused)
                .onAppear {
                    highlighted = selection
                    focused = true
                    proxy.scrollTo(selection, anchor: .center)
                }
                .onKeyPress(.downArrow) { step(1, values, proxy); return .handled }
                .onKeyPress(.upArrow) { step(-1, values, proxy); return .handled }
                .onKeyPress(.return) {
                    if let highlighted { pick(highlighted) }
                    return .handled
                }
            }
        }
        .font(.riffet(size: S(DisplayPreferences.shared.style.text.body)))
        .foregroundStyle(palette.fg)
    }

    private func row(_ option: Subview, value: Value) -> some View {
        let on = value == selection
        return Button { pick(value) } label: {
            HStack(spacing: Space.sm) {
                option.lineLimit(1)
                Spacer(minLength: Space.md)
                Image(icon: "checkmark")
                    .font(.riffet(size: S(12), weight: .medium)) // design-rules: allow the drawn menu's check glyph
                    .opacity(on ? 1 : 0)
            }
            .padding(.horizontal, Space.sm + Space.xxs)
            .frame(maxWidth: .infinity, minHeight: Self.row, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: max(Radius.control - Space.xxs, Space.xs), style: .continuous).fill(highlighted == value ? palette.bgHover : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { if $0 { highlighted = value } }
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    private func step(_ delta: Int, _ values: [Value], _ proxy: ScrollViewProxy) {
        guard !values.isEmpty else { return }
        let index = highlighted.flatMap { values.firstIndex(of: $0) } ?? (delta > 0 ? -1 : values.count)
        let next = values[min(max(index + delta, 0), values.count - 1)]
        highlighted = next
        proxy.scrollTo(next)
    }

    private func pick(_ value: Value) {
        if value != selection { selection = value }
        open = false
    }
}

/// A segmented choice in a form, written like a `Picker`: a title, then options tagged with their
/// value. The title is the row's label (VoiceOver's name for the control when hidden).
struct FormSegmented<Value: Hashable, Content: View>: View {
    let title: LocalizedStringResource
    @Binding var selection: Value
    @ViewBuilder var content: Content

    init(_ title: LocalizedStringResource, selection: Binding<Value>, @ViewBuilder content: () -> Content) {
        self.title = title
        _selection = selection
        self.content = content()
    }

    var body: some View {
        LabeledContent {
            SegmentedTrack(selection: $selection, fontSize: RiffetTextSize.sm.size) { content }
                .accessibilityLabel(Text(title))
        } label: {
            Text(title)
        }
    }
}

/// A slider drawn by the app: a 4pt track filled in `primary` up to the value, a white knob, no tick
/// marks. Dragging anywhere on it sets the value, stepped.
struct RiffetSlider: View {
    @Binding var value: Double
    let range: ClosedRange<Double>
    var step: Double = 0
    @Environment(\.palette) private var palette
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        GeometryReader { geometry in
            let knob = Space.lg
            let span = max(geometry.size.width - knob, 1)
            let fraction = range.upperBound > range.lowerBound ? (min(max(value, range.lowerBound), range.upperBound) - range.lowerBound) / (range.upperBound - range.lowerBound) : 0
            let x = knob / 2 + span * fraction
            ZStack(alignment: .leading) {
                Capsule().fill(palette.lineStrong).frame(height: Space.xs)
                Capsule().fill(palette.primary).frame(width: x, height: Space.xs)
                Circle()
                    .fill(Color.white)
                    .shadow(color: .black.opacity(0.22), radius: 1.5, y: 0.5)
                    .overlay(Circle().strokeBorder(Color.black.opacity(0.12), lineWidth: 0.5))
                    .frame(width: knob, height: knob)
                    .offset(x: x - knob / 2)
            }
            .frame(maxHeight: .infinity)
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { drag in set(fraction: (drag.location.x - knob / 2) / span) }
            )
        }
        .frame(height: Space.xl)
        .compositingGroup()
        .opacity(enabled ? 1 : 0.5)
        .focusable(enabled)
        .onKeyPress(.leftArrow) { adjust(increment: false); return .handled }
        .onKeyPress(.rightArrow) { adjust(increment: true); return .handled }
        .accessibilityElement()
        .accessibilityValue(Text(verbatim: value.formatted()))
        .accessibilityAdjustableAction { adjust(increment: $0 == .increment) }
    }

    private func adjust(increment: Bool) {
        guard enabled else { return }
        let delta = step > 0 ? step : (range.upperBound - range.lowerBound) / 20
        value = min(max(value + (increment ? delta : -delta), range.lowerBound), range.upperBound)
    }

    private func set(fraction: Double) {
        guard enabled else { return }
        let offset = min(max(fraction, 0), 1) * (range.upperBound - range.lowerBound)
        let stepped = range.lowerBound + (step > 0 ? (offset / step).rounded() * step : offset)
        let clamped = min(max(stepped, range.lowerBound), range.upperBound)
        if clamped != value { value = clamped }
    }
}

/// The quiet segmented control: a muted track with the chosen option on a raised thumb (elevated
/// surface, hairline, `.raised` shadow) in ink at medium weight, sliding to the next one rather than
/// blinking over. No theme tint: a soft tint over the grey track mixes into a dull grey-violet.
/// Options are written like a `Picker`'s, each tagged with its value.
struct SegmentedTrack<Value: Hashable, Content: View>: View {
    @Binding var selection: Value
    /// The `.label` role size (13): the old 12.5 half-step settles up to 13 (macos.md §2.1).
    var fontSize: CGFloat = RiffetTextSize.sm.size
    /// Each option's side inset; a narrow place passes less before falling back to a menu.
    var inset: CGFloat = Space.md
    var fillsWidth = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ViewBuilder var content: Content
    @Environment(\.palette) private var palette
    @Environment(\.isEnabled) private var enabled
    @Environment(\.colorScheme) private var scheme
    @Namespace private var namespace

    var body: some View {
        HStack(spacing: 0) {
            ForEach(subviews: content) { option in
                let value = option.containerValues.tag(for: Value.self)
                let on = value == selection
                Button { if let value { selection = value } } label: {
                    // Every option holds the width of its medium-weight label, so choosing one
                    // doesn't nudge its neighbours.
                    // `Font.riffet` wraps a concrete face that ignores `.fontWeight`, so each copy
                    // asks for its weight directly.
                    ZStack {
                        option.font(.riffet(size: S(fontSize), weight: .medium)).hidden().accessibilityHidden(true)
                        option
                            .font(.riffet(size: S(fontSize), weight: on ? .medium : .regular))
                            .foregroundStyle(on ? palette.fg : palette.fg2)
                    }
                    .lineLimit(1)
                    .padding(.horizontal, inset)
                    // The track adds `Space.xxs` on each side, so the option is 28 tall and the
                    // whole control is the 32pt segmented height (foundations.md §4).
                    .frame(maxWidth: fillsWidth ? .infinity : nil, minHeight: Space.xxl - Space.xxs * 2)
                    .background {
                        if on {
                            let thumb = RoundedRectangle(cornerRadius: max(Radius.control - Space.xxs, Space.xxs), style: .continuous)
                            // In dark mode an elevated surface is darker than the muted track, so the
                            // thumb lifts with a light veil instead.
                            thumb
                                .fill(scheme == .dark ? palette.fg.opacity(0.12) : palette.bgElevated)
                                .overlay(thumb.strokeBorder(palette.lineStrong, lineWidth: 0.5))
                                .elevation(.raised)
                                .matchedGeometryEffect(id: "selection", in: namespace)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
        // Only the track animates: a transaction around the write would also animate whatever the
        // selection swaps elsewhere (a panel's views, a result list, a whole settings page).
        .animation(reduceMotion ? nil : Motion.standard, value: selection)
        .padding(Space.xxs)
        .background(RoundedRectangle(cornerRadius: Radius.control, style: .continuous).fill(palette.bgMuted))
        .fixedSize(horizontal: !fillsWidth, vertical: true)
        .opacity(enabled ? 1 : 0.5)
        // One element holding the options: a label the caller gives names the control, and each
        // option keeps its own name.
        .accessibilityElement(children: .contain)
    }
}
