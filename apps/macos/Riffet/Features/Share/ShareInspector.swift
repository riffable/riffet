import SwiftUI

struct ShareInspector: View {
    @Binding var options: ShareOptions
    let source: ShareSource
    let hasPrompt: Bool
    let hasModel: Bool
    @State private var template = ShareOptions.template
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: Space.md) {
            HStack(spacing: Space.sm) {
                Button {
                    ShareOptions.template = options
                    template = ShareOptions.template
                } label: {
                    if template == nil { Text("保存模板") } else { Text("更新模板") }
                }.disabled(!options.page.valid)
                if let template {
                    Button("套用模板") { options = template }
                }
            }
            .buttonStyle(SolidButtonStyle(kind: .quiet))
            rule
            FormPicker("画布比例", selection: $options.page.ratio) {
                ForEach(SharePageFormat.Ratio.allCases, id: \.self) { Text($0.title).tag($0) }
            }
            if options.page.ratio == .custom {
                HStack {
                    TextField("宽度", text: $options.page.customWidth)
                    Text(verbatim: "×")
                    TextField("高度", text: $options.page.customHeight)
                    Text(verbatim: "px")
                }
                .textFieldStyle(RiffetFieldStyle())
            } else {
                SegmentedTrack(selection: $options.page.pixels, inset: Space.xs, fillsWidth: true) {
                    ForEach([1080, 1440, 2160], id: \.self) { Text(verbatim: "\($0) px").tag($0) }
                }
                .accessibilityLabel("导出宽度")
            }
            rule
            FormPicker("主题", selection: Binding(get: { options.theme }, set: { next in
                if next == .book { options.face = .serif }
                else if next == .terminal { options.face = .mono }
                else if options.theme == .book || options.theme == .terminal { options.face = .sans }
                options.theme = next
            })) {
                ForEach(ShareTheme.allCases, id: \.self) { Text($0.title).tag($0) }
            }
            SegmentedTrack(selection: $options.face, inset: Space.xs, fillsWidth: true) {
                ForEach(ShareFace.allCases, id: \.self) { Text($0.title).tag($0) }
            }
            .accessibilityLabel("字体")
            SegmentedTrack(selection: $options.width, inset: Space.xs, fillsWidth: true) {
                ForEach(ShareWidth.allCases, id: \.self) { Text($0.title).tag($0) }
            }
            .accessibilityLabel("宽度")
            rule
            slider("字号", $options.fontSize, 12...24, step: 1)
            slider("行距", $options.lineHeight, 1.2...2.4, step: 0.1)
            slider("段距", $options.paragraph, 0.25...2, step: 0.05)
            slider("边距", $options.inset, 0.5...1.5, step: 0.1)
            slider("圆角", $options.radius, 0...40, step: 1).disabled(options.theme == .plain)
            rule
            visibility
        }
        .font(RiffetFont.label)
        .foregroundStyle(palette.fg2)
        .padding(.horizontal, Space.lg + Space.xs)
        .padding(.vertical, Space.lg)
    }

    private var rule: some View {
        Rectangle().fill(palette.line).frame(height: 1)
    }

    private func slider(_ name: LocalizedStringResource, _ value: Binding<Double>, _ range: ClosedRange<Double>, step: Double) -> some View {
        HStack(spacing: Space.md) {
            Text(name).frame(width: Space.xxl * 2, alignment: .leading)
            RiffetSlider(value: value, range: range, step: step)
                .accessibilityLabel(Text(name))
            Text(value.wrappedValue.formatted(.number.precision(.fractionLength(0...2))))
                .monospacedDigit().font(RiffetFont.caption).foregroundStyle(palette.fg3)
                .frame(width: Space.xxl, alignment: .trailing)
        }
    }

    private var visibility: some View {
        VStack(alignment: .leading, spacing: Space.md) {
            Toggle("阴影", isOn: $options.shadow).disabled(options.theme == .plain)
            Toggle("代码语言", isOn: $options.showLanguage)
            Toggle("表格交替底色", isOn: $options.striped)
            Toggle("页码", isOn: $options.pageNumber)
            rule
            if hasPrompt { Toggle("提问", isOn: $options.ask) }
            if source.note != nil { Toggle("批注", isOn: $options.note) }
            Toggle("会话标题", isOn: $options.title)
            if source.agent != nil { Toggle("Agent", isOn: $options.agent) }
            if hasModel { Toggle("模型", isOn: $options.model) }
            if source.project != nil { Toggle("项目", isOn: $options.project) }
            if source.at != nil { Toggle("日期", isOn: $options.date) }
            Toggle("Riffet", isOn: $options.logo)
        }
        .toggleStyle(.riffetSwitch)
        .controlSize(.mini)
    }
}

struct ShareTools: View {
    @Binding var markup: ShareMarkup
    @Binding var page: Int
    let ready: Bool
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(spacing: Space.xs) {
            HStack(spacing: Space.sm) {
                tools([.select, .crop])
                divider
                tools([.mosaic, .brush, .cover, .blur])
                divider
                tools([.pen, .marker, .arrow, .box, .oval, .number, .text])
                divider
                HStack(spacing: Space.xxs) {
                    action("撤销", "arrow.uturn.backward", disabled: markup.undo.isEmpty) { restore(false) }
                    action("重做", "arrow.uturn.forward", disabled: markup.redo.isEmpty) { restore(true) }
                    action("删除", "trash", disabled: markup.selected == nil) { markup.remove(page) }
                }
                .disabled(!ready)
            }
            properties
                .frame(height: Space.xxl)
        }
        .padding(.vertical, Space.sm)
        .foregroundStyle(palette.fg2)
    }

    private var divider: some View {
        Rectangle().fill(palette.lineStrong).frame(width: 1, height: Space.lg)
    }

    private func tools(_ tools: [ShareTool]) -> some View {
        HStack(spacing: Space.xxs) {
            ForEach(tools, id: \.self) { tool in
                Button {
                    markup.tool = tool
                    markup.selected = nil
                } label: { Image(icon: tool.rawValue) }
                    .buttonStyle(IconButtonStyle(active: tool == markup.tool))
                    .accessibilityLabel(tool.name).tip(tool.name)
                    .accessibilityAddTraits(tool == markup.tool ? .isSelected : [])
            }
        }
    }

    private var properties: some View {
        HStack(spacing: Space.sm) {
            Text(markup.tool.name)
                .foregroundStyle(palette.fg3)
                .lineLimit(1)
            if markup.tool == .text {
                TextField("标注文字", text: $markup.caption)
                    .textFieldStyle(RiffetFieldStyle()).frame(width: Space.xxl * 4)
            }
            if ![.select, .crop, .cover, .split].contains(markup.tool) {
                if ![.mosaic, .brush, .blur].contains(markup.tool) {
                    divider
                    annotationColors
                }
                divider
                let title = thicknessTitle
                Text(title).lineLimit(1)
                RiffetSlider(value: $markup.thickness, range: 1...12, step: 1)
                    .accessibilityLabel(title)
                    .frame(width: Space.xxl * 3)
                Text(verbatim: String(Int(markup.thickness)))
                    .monospacedDigit().foregroundStyle(palette.fg3)
                    .frame(width: Space.lg, alignment: .trailing)
            }
        }
        .font(RiffetFont.caption)
    }

    private var thicknessTitle: String {
        switch markup.tool {
        case .mosaic, .brush: String(localized: "颗粒大小")
        case .text, .number: String(localized: "字号")
        case .blur: String(localized: "模糊程度")
        default: String(localized: "粗细")
        }
    }

    private var annotationColors: some View {
        HStack(spacing: 0) {
            ForEach(MarkColor.allCases, id: \.self) { mark in
                let color = Color(nsColor: mark.nsColor.usingColorSpace(.sRGB) ?? mark.nsColor)
                Button { markup.color = color } label: {
                    Circle().fill(color)
                        .frame(width: Space.md, height: Space.md)
                        .padding(Space.xxs)
                        .overlay(Circle().strokeBorder(markup.color == color ? palette.fg2 : Color.clear))
                }
                .buttonStyle(IconButtonStyle(size: Space.xl, round: true))
                .accessibilityLabel(mark.label).tip(mark.label)
                .accessibilityAddTraits(markup.color == color ? .isSelected : [])
            }
            ColorPicker("颜色", selection: $markup.color, supportsOpacity: false)
                .labelsHidden()
                .controlSize(.small)
                .padding(.leading, Space.xs)
                .tip("颜色")
        }
    }

    private func action(_ name: LocalizedStringResource, _ icon: String, disabled: Bool, perform: @escaping () -> Void) -> some View {
        Button(action: perform) { Image(icon: icon) }
            .buttonStyle(IconButtonStyle()).disabled(disabled)
            .accessibilityLabel(Text(name)).tip(name)
    }

    private func restore(_ forward: Bool) {
        if let target = markup.restore(forward: forward) { page = target }
    }
}
