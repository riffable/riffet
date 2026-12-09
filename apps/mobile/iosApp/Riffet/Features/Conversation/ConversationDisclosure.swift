import SwiftUI
import UIKit

// The transcript's disclosures (DECISIONS 2026-12-09): the chevron after a row's text, the detail that opens
// under it, and the monospaced text a tool's detail shows (commands, output, file lines, diffs).

/// The faint chevron right after a row's text; it turns a quarter when the row is open.
struct TranscriptChevron: View {
    let open: Bool
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var body: some View {
        Image(systemName: "chevron.right")
            .riffetFont(.meta, weight: .semibold).imageScale(.small)
            .foregroundStyle(palette.fg4)
            .rotationEffect(.degrees(open ? 90 : 0))
            .frame(width: RiffetTranscript.chevron, height: RiffetTranscript.chevron)
            .animation(reduceMotion ? nil : RiffetTranscript.disclosure, value: open)
            .accessibilityHidden(true)
    }
}

/// A row's detail. It takes no height while closed, so the row's cell grows and shrinks to it at once and the
/// list animates that change for the row and everything below together (`ConversationTranscriptList`); the
/// cell clips, so the detail is uncovered from under the row as the space opens, and covered again as it closes.
/// It is drawn from the first frame, fading in quickly alongside the height: a detail that waits to appear leaves
/// an empty gap opening first. Closing, it stays drawn until the height has.
struct TranscriptReveal<Content: View>: View {
    let open: Bool
    @ViewBuilder let content: () -> Content
    @State private var mounted: Bool
    @State private var shown: Bool
    @State private var generation = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(open: Bool, @ViewBuilder content: @escaping () -> Content) {
        self.open = open
        self.content = content
        _mounted = State(initialValue: open)
        _shown = State(initialValue: open)
    }

    var body: some View {
        TranscriptRevealLayout(open: open) {
            if mounted {
                content().opacity(shown ? 1 : 0)
            }
        }
        .onChange(of: open) { _, open in
            generation &+= 1
            let current = generation
            if open {
                mounted = true
                shown = false
                // Inserted hidden first, then faded in: a view inserted already shown has nothing to fade from.
                DispatchQueue.main.async {
                    guard current == generation else { return }
                    withAnimation(reduceMotion ? RiffetTranscript.reducedDetail : RiffetTranscript.detailIn) { shown = true }
                }
            } else if reduceMotion {
                shown = false; mounted = false
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + RiffetTranscript.motion) {
                    guard current == generation else { return }
                    shown = false; mounted = false
                }
            }
        }
    }
}

/// Its content's height while open, none while closed; the content hangs from the top either way.
private struct TranscriptRevealLayout: Layout {
    let open: Bool
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard open, let first = subviews.first else { return CGSize(width: proposal.width ?? 0, height: 0) }
        let size = first.sizeThatFits(ProposedViewSize(width: proposal.width, height: nil))
        return CGSize(width: proposal.width ?? size.width, height: size.height)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for subview in subviews { subview.place(at: bounds.origin, anchor: .topLeading, proposal: ProposedViewSize(width: bounds.width, height: nil)) }
    }
}

// MARK: Monospaced detail text

/// One line of a tool's detail: an optional gutter (a line number, `$`) and marker (`+`, `−`), the text, and a
/// fill across the whole width (a diff's added and removed lines). A line that wraps continues `hang` columns past
/// its own indent, under its text rather than its gutter.
struct ToolMonoLine {
    var gutter = ""
    /// Columns between the gutter and the text.
    var gap = 2
    var hang = 2
    var marker = ""
    var markerColor: UIColor? = nil
    let text: String
    let color: UIColor
    var fill: UIColor? = nil
}

extension NSAttributedString.Key {
    /// A line's fill, drawn across the text view's width (`ToolMonoLayoutManager`).
    static let toolLineFill = NSAttributedString.Key("riffet.toolLineFill")
}

enum ToolMono {
    /// Code in a tool's detail, a step under a reply's code blocks, scaled with Dynamic Type.
    static func font(_ traits: UITraitCollection? = nil) -> UIFont {
        RiffetMono.uiFont(size: UIFontMetrics(forTextStyle: .footnote).scaledValue(for: RiffetTranscript.detailCode, compatibleWith: traits))
    }
    static func lineHeight(_ traits: UITraitCollection? = nil) -> CGFloat {
        UIFontMetrics(forTextStyle: .footnote).scaledValue(for: RiffetTranscript.detailLine, compatibleWith: traits)
    }

    static func attributed(_ lines: [ToolMonoLine], gutterColor: UIColor, traits: UITraitCollection? = nil) -> NSAttributedString {
        let font = font(traits), lineHeight = lineHeight(traits)
        let column = ("0" as NSString).size(withAttributes: [.font: font]).width
        let centre = max(0, (lineHeight - font.lineHeight) / 2)
        let gutterWidth = lines.map(\.gutter.count).max() ?? 0
        let result = NSMutableAttributedString()
        for (index, line) in lines.enumerated() {
            let gutter = gutterWidth > 0 ? String(repeating: " ", count: gutterWidth - line.gutter.count) + line.gutter + String(repeating: " ", count: line.gap) : ""
            let indent = line.text.prefix { $0 == " " || $0 == "\t" }.count
            // Past the line's own indent, but never more than half a phone's width of it.
            let hang = gutter.count + line.marker.count + min(indent + line.hang, 24)
            let paragraph = NSMutableParagraphStyle()
            paragraph.minimumLineHeight = lineHeight
            paragraph.maximumLineHeight = lineHeight
            paragraph.headIndent = CGFloat(hang) * column
            paragraph.lineBreakMode = .byWordWrapping
            var base: [NSAttributedString.Key: Any] = [.font: font, .paragraphStyle: paragraph, .baselineOffset: centre]
            if let fill = line.fill { base[.toolLineFill] = fill }
            func add(_ text: String, _ color: UIColor) {
                var attributes = base; attributes[.foregroundColor] = color
                result.append(NSAttributedString(string: text, attributes: attributes))
            }
            if !gutter.isEmpty { add(gutter, gutterColor) }
            if !line.marker.isEmpty { add(line.marker, line.markerColor ?? gutterColor) }
            add(line.text.isEmpty ? " " : line.text.replacingOccurrences(of: "\t", with: "    "), line.color)
            if index + 1 < lines.count { add("\n", line.color) }
        }
        return result
    }

    /// The text's height at `width`, laid out as the view lays it out.
    static func height(_ text: NSAttributedString, width: CGFloat) -> CGFloat {
        let storage = NSTextStorage(attributedString: text)
        let manager = NSLayoutManager()
        let container = NSTextContainer(size: CGSize(width: max(1, width), height: .greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        manager.addTextContainer(container); storage.addLayoutManager(manager)
        manager.ensureLayout(for: container)
        return ceil(manager.usedRect(for: container).maxY)
    }

    /// Output as lines; a file read (`12→code`, `12<tab>code`) moves its line numbers into the gutter.
    @MainActor
    static func outputLines(_ lines: [String], palette: Palette) -> [ToolMonoLine] {
        let numbered = !lines.isEmpty && lines.allSatisfy { $0.isEmpty || lineNumber($0) != nil }
        let color = palette.uiColor(numbered ? \.fg : \.fg2)
        return lines.map { line in
            if numbered, let (number, code) = lineNumber(line) { return ToolMonoLine(gutter: number, text: code, color: color) }
            return ToolMonoLine(text: line, color: color)
        }
    }
    private static func lineNumber(_ line: String) -> (String, String)? {
        let trimmed = line.drop { $0 == " " }
        let digits = trimmed.prefix { $0.isNumber }
        guard !digits.isEmpty, digits.count <= 7 else { return nil }
        let rest = trimmed.dropFirst(digits.count)
        guard let separator = rest.first, separator == "\t" || separator == "→" else { return nil }
        return (String(digits), String(rest.dropFirst()))
    }

    /// Lines of `text`, at most `limit` of them, and how many there are in all; found without splitting it all.
    static func lines(_ text: String, limit: Int) -> (lines: [String], total: Int) {
        var lines: [String] = []
        var total = 0
        text.enumerateLines { line, _ in
            total += 1
            if lines.count < limit { lines.append(line) }
        }
        return (lines, max(total, 1))
    }
}

/// Fills a line marked `.toolLineFill` across the whole view, gutter and insets included.
private final class ToolMonoLayoutManager: NSLayoutManager {
    var fillWidth: CGFloat = 0
    override func drawBackground(forGlyphRange glyphsToShow: NSRange, at origin: CGPoint) {
        super.drawBackground(forGlyphRange: glyphsToShow, at: origin)
        guard let storage = textStorage else { return }
        let characters = characterRange(forGlyphRange: glyphsToShow, actualGlyphRange: nil)
        storage.enumerateAttribute(.toolLineFill, in: characters) { value, range, _ in
            guard let color = value as? UIColor else { return }
            color.setFill()
            enumerateLineFragments(forGlyphRange: glyphRange(forCharacterRange: range, actualCharacterRange: nil)) { rect, _, _, _, _ in
                UIRectFill(CGRect(x: 0, y: origin.y + rect.minY, width: self.fillWidth, height: rect.height))
            }
        }
    }
}

/// A tool's monospaced text: selectable, never scrolled inside the transcript. Given less height than it
/// needs (`ToolClampLayout`), it shows its top and fades the last of it out.
final class ToolMonoView: UIView {
    let text: UITextView
    private let manager = ToolMonoLayoutManager()
    private let fade = CAGradientLayer()
    var insets: UIEdgeInsets = .zero { didSet { if insets != oldValue { measured = nil; setNeedsLayout() } } }
    private var measured: (width: CGFloat, height: CGFloat)?

    init(scrolls: Bool) {
        let storage = NSTextStorage()
        let container = NSTextContainer(size: CGSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        container.widthTracksTextView = true
        container.lineFragmentPadding = 0
        storage.addLayoutManager(manager); manager.addTextContainer(container)
        text = UITextView(frame: .zero, textContainer: container)
        super.init(frame: .zero)
        text.isEditable = false
        text.isSelectable = true
        text.isScrollEnabled = scrolls
        text.backgroundColor = .clear
        text.textContainerInset = .zero
        text.alwaysBounceVertical = scrolls
        addSubview(text)
        fade.startPoint = CGPoint(x: 0.5, y: 0); fade.endPoint = CGPoint(x: 0.5, y: 1)
        layer.addSublayer(fade)
        clipsToBounds = true
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

    func show(_ value: NSAttributedString, surface: UIColor) {
        if !(text.attributedText?.isEqual(to: value) ?? false) {
            text.attributedText = value
            measured = nil
        }
        fade.colors = [surface.withAlphaComponent(0).cgColor, surface.cgColor]
        setNeedsLayout()
    }

    /// The text's whole height at `width`, cached for the width.
    func textHeight(width: CGFloat) -> CGFloat {
        let inner = max(1, width - insets.left - insets.right)
        if let measured, measured.width == inner { return measured.height }
        let height = ToolMono.height(text.attributedText ?? NSAttributedString(), width: inner)
        measured = (inner, height)
        return height
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        manager.fillWidth = bounds.width
        if text.isScrollEnabled {
            text.frame = bounds
            text.textContainerInset = insets
            fade.isHidden = true
            return
        }
        let full = textHeight(width: bounds.width)
        text.frame = CGRect(x: 0, y: 0, width: bounds.width, height: max(full, bounds.height))
        text.textContainerInset = UIEdgeInsets(top: 0, left: insets.left, bottom: 0, right: insets.right)
        CATransaction.begin(); CATransaction.setDisableActions(true)
        fade.isHidden = bounds.height >= full - 1
        fade.frame = CGRect(x: 0, y: bounds.height - RiffetTranscript.outputFade, width: bounds.width, height: RiffetTranscript.outputFade)
        CATransaction.commit()
    }
}

/// `ToolMonoView` in SwiftUI, at its whole height.
struct ToolMonoText: UIViewRepresentable {
    let lines: [ToolMonoLine]
    /// Identifies `lines`, so the text is built again only when they change.
    let key: AnyHashable
    var insets: UIEdgeInsets = .zero
    var scrolls = false
    @Environment(\.palette) private var palette

    final class Coordinator { var key: AnyHashable?; var palette: String? }
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIView(context: Context) -> ToolMonoView { ToolMonoView(scrolls: scrolls) }
    func updateUIView(_ view: ToolMonoView, context: Context) {
        view.insets = insets
        guard context.coordinator.key != key || context.coordinator.palette != palette.id else { return }
        context.coordinator.key = key; context.coordinator.palette = palette.id
        view.show(ToolMono.attributed(lines, gutterColor: palette.uiColor(\.fg4), traits: view.traitCollection), surface: palette.uiColor(\.bgSubtle))
    }
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: ToolMonoView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
        if scrolls { return CGSize(width: width, height: proposal.height ?? 0) }
        updateUIView(uiView, context: context)
        let full = uiView.textHeight(width: width)
        // A clamp (`ToolClampLayout`) proposes less than the whole; anything else proposes no height.
        if let height = proposal.height, height.isFinite { return CGSize(width: width, height: min(full, height)) }
        return CGSize(width: width, height: full)
    }
}

/// Text taller than `cap` shows only its top `cap`, with the link to the rest under it; shorter text, all of
/// itself and no link. Decided in layout, so the row has its final height on its first frame.
struct ToolClampLayout: Layout {
    let cap: CGFloat
    let gap: CGFloat
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? 0
        guard let text = subviews.first else { return .zero }
        let full = text.sizeThatFits(ProposedViewSize(width: proposal.width, height: nil)).height
        guard full > cap + 1, subviews.count > 1 else { return CGSize(width: width, height: full) }
        let link = subviews[1].sizeThatFits(.unspecified).height
        return CGSize(width: width, height: cap + gap + link)
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let text = subviews.first else { return }
        let full = text.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil)).height
        let clamped = full > cap + 1 && subviews.count > 1
        text.place(at: bounds.origin, anchor: .topLeading, proposal: ProposedViewSize(width: bounds.width, height: clamped ? cap : full))
        guard subviews.count > 1 else { return }
        // Unclamped, the link is put far outside the row, where the cell's clip hides it from touch and sight.
        let y = clamped ? bounds.minY + cap + gap : bounds.maxY + 10_000
        subviews[1].place(at: CGPoint(x: bounds.minX, y: y), anchor: .topLeading, proposal: .unspecified)
    }
}

/// The whole of a tool's output on a page of its own, scrolled, set as in the transcript.
struct ToolOutputPage: View {
    let title: String
    let text: String
    @Environment(\.palette) private var palette
    var body: some View {
        ToolMonoText(lines: ToolMono.outputLines(ToolMono.lines(text, limit: Int.max).lines, palette: palette), key: text.hashValue, insets: UIEdgeInsets(top: RiffetMetrics.pageInset, left: RiffetMetrics.pageInset, bottom: RiffetMetrics.pageInset, right: RiffetMetrics.pageInset), scrolls: true)
            .background(palette.bg)
            .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .primaryAction) { RiffetCopyButton(text: text, label: String(localized: "复制输出", bundle: .riffet)) } }
    }
}
