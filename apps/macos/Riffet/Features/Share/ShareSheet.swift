import AppKit
import RiffetKit
import SwiftUI
import UniformTypeIdentifiers

/// One window owns the draft, immutable page drawing and annotation history.
@MainActor
enum ShareImage {
    private static var sheet: NSWindow?

    static func present(_ source: ShareSource, over window: NSWindow? = nil) {
        guard sheet == nil, let parent = window ?? NSApp.keyWindow ?? NSApp.mainWindow else { return }
        let size = NSSize(width: min(1000, max(860, parent.frame.width - 48)), height: min(680, max(560, parent.frame.height - 80)))
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        let close = { [weak parent, weak window] in
            guard let window else { return }
            parent?.endSheet(window)
        }
        let host = NSHostingController(rootView: ShareImageView(source: source, close: close).environment(\.palette, ThemeStore.shared.palette))
        host.sizingOptions = []
        window.contentViewController = host
        window.setContentSize(size)
        window.contentMinSize = NSSize(width: 860, height: 560)
        sheet = window
        parent.beginSheet(window) { _ in sheet = nil }
    }

    /// The source title can itself contain text hidden by a redaction.
    static func fileName(date: Date = Date()) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        return "Riffet-" + formatter.string(from: date)
    }
}

private struct ShareImageView: View {
    let close: () -> Void
    @State private var draft: ShareExportDraft
    @State private var options = ShareOptions.load()
    @State private var loading: Bool
    @State private var revision = 0
    @State private var pages: SharePages?
    @State private var page = 0
    @State private var image: CGImage?
    @State private var previewID: PreviewID?
    private struct PreviewID: Equatable {
        let page: Int
        let change: UUID?
    }
    private var current: PreviewID { PreviewID(page: page, change: markup.undo.last?.id) }
    @State private var markup = ShareMarkup()
    @State private var zoom: CGFloat = 1
    @State private var editing = false
    @State private var clearMarkup = false
    @State private var exporting = false
    @State private var jpeg = false
    @State private var toast: RiffetToast?
    @State private var prepared: Layout?
    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var colorScheme

    init(source: ShareSource, close: @escaping () -> Void) {
        self.close = close
        _draft = State(initialValue: ShareExportDraft(source: source, model: Self.modelName(source)))
        _loading = State(initialValue: source.prompt != nil)
    }

    private static func modelName(_ source: ShareSource, fallback: String? = nil) -> String? {
        guard let raw = source.model ?? fallback else { return nil }
        let name = modelLabel(catalog: source.models, value: raw)
        return name.isEmpty ? nil : name
    }

    private struct Layout: Equatable {
        let options: ShareOptions
        let revision: Int
        let appearance: String
        let loading: Bool

        /// A prior frame may stay on screen during reflow only if every visible field is still public.
        func canShowWhilePreparing(_ next: Layout) -> Bool {
            guard revision == next.revision, next.options.page.valid else { return false }
            let fields = [\ShareOptions.title, \.project, \.agent, \.model, \.date, \.note, \.ask]
            return fields.allSatisfy { !options[keyPath: $0] || next.options[keyPath: $0] }
        }
    }

    private var layout: Layout {
        Layout(options: options, revision: revision, appearance: "\(colorScheme)|\(palette.values.id)|\(palette.revision)", loading: loading)
    }
    private var ready: Bool { (prepared == layout || markup.locked) && image != nil && previewID == current }

    var body: some View {
        HStack(spacing: 0) {
            preview
            Rectangle().fill(palette.line).frame(width: 1)
            panel.frame(width: 280)
        }
        .disabled(exporting)
        .frame(minWidth: 860, maxWidth: .infinity, minHeight: 560, maxHeight: .infinity)
        .background(palette.bg)
        .task {
            guard let load = draft.source.prompt else { return }
            let loaded = await load()
            guard !Task.isCancelled else { return }
            let text = loaded?.text?.trimmingCharacters(in: .whitespacesAndNewlines)
            if draft.source.kind == .message, text?.isEmpty == false { draft.prompt = text }
            draft.model = Self.modelName(draft.source, fallback: loaded?.model)
            loading = false
        }
        .task(id: markup.locked ? nil : layout) {
            guard !markup.locked, !loading, layout != prepared else { return }
            await prepare()
        }
        .onChange(of: options) { _, next in next.save() }
        .onChange(of: current) { old, new in
            if old.page != new.page { markup.selected = nil }
            if new != previewID { refresh() }
        }
        .sheet(isPresented: $editing) {
            ShareExportDraftEditor(draft) { updated, combined in
                draft = updated
                if combined { options.ask = false }
                revision += 1
            }
        }
        .confirmSheet("清除全部标注？", isPresented: $clearMarkup, action: SheetAction("清除", kind: .danger) {
            markup = ShareMarkup()
        })
    }

    private func prepare() async {
        let request = layout
        guard request.options.page.valid else { return }
        let source = draft.source
        let content = ShareContent(source)
        let colors = ShareColors(options.theme, dark: colorScheme == .dark, palette: palette)
        if let blocks = content.blocks {
            await ShareMarkdown.prepare(blocks: blocks, colors: colors, projectId: source.projectId)
        }
        guard !Task.isCancelled, request == layout, !markup.locked else { return }
        let metrics = ShareMetrics(options: options, content: content)
        let card = ShareCard(source: source, content: content, options: options, metrics: metrics,
                             colors: colors, prompt: options.ask ? draft.prompt : nil, model: draft.model)
        // Publish pages and the corresponding bitmap together. A pending layout is never exportable.
        let replacement = SharePages(card: card)
        page = min(page, max(0, (replacement?.count ?? 1) - 1))
        pages = replacement
        markup.resetHistory()
        prepared = request
        refresh()
    }

    private func refresh() {
        guard let base = pages?.image(page) else { image = nil; return }
        image = markup.flatten(base, page: page, trim: false)
        previewID = current
    }

    private var preview: some View {
        VStack(spacing: 0) {
            ShareTools(markup: $markup, page: $page, ready: ready)
            PanelRule()
            GeometryReader { proxy in
                ScrollView([.vertical, .horizontal]) {
                    Group {
                        if let image, ready || prepared?.canShowWhilePreparing(layout) == true {
                            let fit = max(1, proxy.size.width - 2 * Space.xl) / CGFloat(image.width)
                            ShareCanvas(page: previewID?.page ?? page, image: image, scale: fit * zoom, markup: $markup, split: splitPage)
                                .allowsHitTesting(ready)
                                .disabled(!ready)
                        } else if !options.page.valid {
                            Text("宽度需为 320–4096 px，高度至少为宽度的一半，总像素不超过 1200 万。")
                                .font(RiffetFont.label)
                        } else if prepared == layout {
                            Text("无法生成图片").font(RiffetFont.label)
                        } else {
                            Spinner()
                        }
                    }
                    .padding(Space.xl)
                    .frame(minWidth: proxy.size.width, minHeight: proxy.size.height, alignment: .center)
                }
                .id(previewID?.page)
                .scrollBounceBehavior(.basedOnSize)
            }
            .background(palette.bgMuted)
            PanelRule()
            HStack(spacing: Space.sm) {
                if let pages, pages.count > 1 {
                    Button { page -= 1 } label: { Image(icon: "chevron.left") }
                        .accessibilityLabel("上一页").tip("上一页").disabled(!ready || page == 0)
                    Text(verbatim: "\(page + 1) / \(pages.count)").monospacedDigit()
                    Button { page += 1 } label: { Image(icon: "chevron.right") }
                        .accessibilityLabel("下一页").tip("下一页").disabled(!ready || page + 1 >= pages.count)
                }
                Spacer(minLength: Space.sm)
                Group {
                    Button {
                        markup.tool = markup.tool == .split ? .select : .split
                    } label: { Image(icon: ShareTool.split.rawValue) }
                    .buttonStyle(IconButtonStyle(active: markup.tool == .split))
                    .accessibilityLabel(ShareTool.split.name).tip(ShareTool.split.name)
                    if pages?.manual == true {
                        Button("自动分页") {
                            pages?.resetBreaks()
                            page = 0
                            markup = ShareMarkup()
                            refresh()
                        }
                        .buttonStyle(SolidButtonStyle(kind: .quiet))
                    }
                }
                .disabled(!ready || markup.locked)
                Button { zoom -= 0.25 } label: { Image(icon: "minus") }
                    .accessibilityLabel("缩小").tip("缩小").disabled(zoom <= 0.25)
                Button { zoom = 1 } label: { Text(verbatim: "\(Int(zoom * 100))%").monospacedDigit() }
                    .buttonStyle(SolidButtonStyle(kind: .quiet)).tip("适应宽度")
                Button { zoom += 0.25 } label: { Image(icon: "plus") }
                    .accessibilityLabel("放大").tip("放大").disabled(zoom >= 4)
            }
            .buttonStyle(IconButtonStyle())
            .font(RiffetFont.label)
            .padding(.vertical, Space.sm).padding(.horizontal, Space.lg)
        }
        .riffetToast($toast)
    }

    private func splitPage(_ y: CGFloat) {
        guard ready, !markup.locked else { return }
        if pages?.split(page, at: y) == true {
            markup = ShareMarkup()
            refresh()
        } else { toast = .error(String(localized: "请在正文中分页")) }
    }

    private var panel: some View {
        let inset = Space.lg + Space.xs
        return VStack(spacing: 0) {
            HStack {
                Text("导出图片").font(RiffetFont.dialogTitle).foregroundStyle(palette.fg)
                Spacer()
                Button(action: close) { Image(icon: "xmark").font(RiffetFont.text(RiffetTextSize.xs, weight: .medium)) }
                    .buttonStyle(IconButtonStyle(size: 24))
                    .keyboardShortcut(.cancelAction)
                    .tip("关闭")
                    .accessibilityLabel("关闭")
            }
            .padding(.horizontal, inset)
            .frame(minHeight: DisplayPreferences.shared.style.layout.header)
            Button {
                if markup.locked { clearMarkup = true } else { editing = true }
            } label: {
                Group {
                    if markup.locked { Text("清除标注并调整排版") }
                    else { Label("编辑与脱敏", icon: "square.and.pencil") }
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(SolidButtonStyle())
            .disabled(loading)
            .padding(.horizontal, inset)
            .padding(.bottom, Space.md)
            PanelRule()
            ScrollView {
                ShareInspector(options: $options, source: draft.source, hasPrompt: draft.prompt != nil, hasModel: draft.model != nil)
                    .disabled(markup.locked || loading)
            }
            PanelRule()
            VStack(alignment: .leading, spacing: Space.md) {
                HStack {
                    if let image {
                        let size = markup.crop(page)?.size ?? CGSize(width: image.width, height: image.height)
                        Text(verbatim: "\(Int(size.width)) × \(Int(size.height)) px")
                            .font(RiffetFont.caption).monospacedDigit().foregroundStyle(palette.fg3)
                    }
                    Spacer()
                    FormChoice(selection: $jpeg) {
                        Text(verbatim: "PNG").tag(false)
                        Text(verbatim: "JPEG").tag(true)
                    }
                    .accessibilityLabel("图片格式")
                }
                if let pages, pages.count > 1 {
                    Button { save(all: true) } label: { Text("保存全部图片").frame(maxWidth: .infinity) }
                        .buttonStyle(SolidButtonStyle())
                        .disabled(!ready)
                }
                HStack(spacing: Space.sm) {
                    Button { save(all: false) } label: { Text("保存图片").frame(maxWidth: .infinity) }
                        .buttonStyle(SolidButtonStyle())
                    Button(action: copy) { Text("复制图片").frame(maxWidth: .infinity) }
                        .buttonStyle(SolidButtonStyle(kind: .primary))
                        .keyboardShortcut("c")
                }
                .disabled(!ready)
            }
            .padding(.horizontal, inset)
            .padding(.vertical, Space.lg)
        }
    }

    private func picture(_ index: Int) -> CGImage? {
        if index == page {
            if let crop = markup.crop(page) { return image?.cropping(to: crop) }
            return image
        }
        guard let base = pages?.image(index) else { return nil }
        return markup.flatten(base, page: index, trim: true)
    }

    private func copy() {
        guard ready, let image = picture(page) else { return }
        let rep = NSBitmapImageRep(cgImage: image)
        guard let png = rep.representation(using: .png, properties: [:]) else {
            toast = .error(String(localized: "无法生成图片"))
            return
        }
        let item = NSPasteboardItem()
        item.setData(png, forType: .png)
        if let tiff = rep.tiffRepresentation { item.setData(tiff, forType: .tiff) }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.writeObjects([item])
        toast = .success(String(localized: "已复制图片"))
    }

    private func save(all: Bool) {
        guard ready, let pages, !exporting else { return }
        let name = ShareImage.fileName()
        let jpg = jpeg
        let suffix = jpg ? ".jpg" : ".png"
        let panel: NSSavePanel
        if all {
            let folder = NSOpenPanel()
            folder.canChooseDirectories = true
            folder.canChooseFiles = false
            folder.allowsMultipleSelection = false
            panel = folder
        } else {
            panel = NSSavePanel()
            panel.allowedContentTypes = [jpg ? .jpeg : .png]
            panel.nameFieldStringValue = name + (pages.count > 1 ? String(format: "-%03d", page + 1) : "") + suffix
        }
        panel.canCreateDirectories = true
        guard panel.runModal() == .OK, let url = panel.url else { return }
        exporting = true
        Task { @MainActor in
            defer { exporting = false }
            do {
                let indices = all ? 0..<pages.count : page..<(page + 1)
                for index in indices {
                    guard let image = picture(index) else { throw CocoaError(.fileWriteUnknown) }
                    let path = all ? url.appendingPathComponent(name + String(format: "-%03d", index + 1) + suffix) : url
                    try await Task.detached(priority: .userInitiated) {
                        let output: CGImage
                        if jpg {
                            guard let context = SharePages.bitmap(image.width, image.height) else { throw CocoaError(.fileWriteUnknown) }
                            let rect = CGRect(x: 0, y: 0, width: image.width, height: image.height)
                            context.setFillColor(CGColor(gray: 1, alpha: 1))
                            context.fill(rect)
                            context.draw(image, in: rect)
                            guard let flattened = context.makeImage() else { throw CocoaError(.fileWriteUnknown) }
                            output = flattened
                        } else { output = image }
                        let properties: [NSBitmapImageRep.PropertyKey: Any] = jpg ? [.compressionFactor: 0.95] : [:]
                        guard let data = NSBitmapImageRep(cgImage: output).representation(using: jpg ? .jpeg : .png, properties: properties) else {
                            throw CocoaError(.fileWriteUnknown)
                        }
                        try data.write(to: path, options: all ? .withoutOverwriting : .atomic)
                    }.value
                }
                toast = .success(String(localized: "已保存图片"))
            } catch {
                toast = .error(String(localized: "保存失败：\(error.localizedDescription)"))
            }
        }
    }
}
