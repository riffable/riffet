package riffet.prose

import androidx.compose.runtime.Immutable
import kotlinx.serialization.Serializable

class ProseWireException(message: String) : RuntimeException(message)

object ProseFlags {
    const val STREAMING: Int = 1 shl 0
    const val HIGHLIGHT_CODE: Int = 1 shl 1
    const val MATH_LAYOUT: Int = 1 shl 2
    const val WORD_DIFF: Int = 1 shl 3
    const val USER_QUOTE_CHIP: Int = 1 shl 4
    const val EXTRACT_ARTIFACTS: Int = 1 shl 5
    const val DEFAULT: Int = HIGHLIGHT_CODE or MATH_LAYOUT or WORD_DIFF or EXTRACT_ARTIFACTS
}

object InlineStyle {
    const val STRONG: Int = 1 shl 0
    const val EMPHASIS: Int = 1 shl 1
    const val STRIKETHROUGH: Int = 1 shl 2
    const val NON_COPYABLE: Int = 1 shl 3
}

object BlockFlags {
    const val FENCE_OPEN: Int = 1 shl 0
    const val FIRST_IN_LIST_ITEM: Int = 1 shl 1
    const val TIGHT_SPACING: Int = 1 shl 2
    const val SETTLED: Int = 1 shl 3
    const val TIGHT_LIST_ITEM: Int = 1 shl 4
    const val QUOTE_GROUP_START: Int = 1 shl 5
    const val LIST_GROUP_START: Int = 1 shl 6
    const val QUOTE_INSIDE_LIST: Int = 1 shl 7
}

object CodeFlags {
    const val MARKDOWN_PREVIEWABLE: Int = 1 shl 0
    const val HTML_SVG_PREVIEWABLE: Int = 1 shl 1
}

enum class SyntaxRole(val id: Int, val cssName: String) {
    Plain(0, "fg"),
    Comment(1, "comment"),
    Keyword(2, "keyword"),
    String(3, "string"),
    Number(4, "number"),
    Constant(5, "constant"),
    Declaration(6, "declaration"),
    Type(7, "type"),
    Property(8, "property"),
    Namespace(9, "namespace"),
    Tag(10, "tag"),
    Attribute(11, "attribute"),
    Annotation(12, "annotation"),
    Escape(13, "escape"),
    Heading(14, "heading"),
    Punctuation(15, "punctuation"),
    Link(16, "link"),
    ;

    companion object {
        private val byId = entries.toTypedArray()
        fun fromId(id: Int): SyntaxRole = if (id in byId.indices) byId[id] else Plain
    }
}

enum class WidthClass {
    Prose,
    Wide,
    Full,
    ;

    companion object {
        private val byId = entries.toTypedArray()
        fun fromId(id: Int): WidthClass = if (id in byId.indices) byId[id] else Prose
    }
}

enum class ListMarkerKind {
    None,
    Bullet,
    Ordered,
    TaskUnchecked,
    TaskChecked,
    ;

    companion object {
        private val byId = entries.toTypedArray()
        fun fromId(id: Int): ListMarkerKind = if (id in byId.indices) byId[id] else None
    }
}

enum class TableAlign {
    None,
    Left,
    Center,
    Right,
    ;

    companion object {
        private val byId = entries.toTypedArray()
        fun fromId(id: Int): TableAlign = if (id in byId.indices) byId[id] else None
    }
}

enum class CalloutTone {
    Note,
    Tip,
    Important,
    Warning,
    Caution,
    ;

    companion object {
        private val byId = entries.toTypedArray()
        fun fromId(id: Int): CalloutTone = if (id in byId.indices) byId[id] else Note
    }
}

enum class MetricTone {
    Neutral,
    Accent,
    Success,
    Warning,
    Danger,
    ;

    companion object {
        private val byId = entries.toTypedArray()
        fun fromId(id: Int): MetricTone = if (id in byId.indices) byId[id] else Neutral
    }
}

enum class StepStatus {
    Done,
    Active,
    Pending,
    Error,
    ;

    companion object {
        private val byId = entries.toTypedArray()
        fun fromId(id: Int): StepStatus = if (id in byId.indices) byId[id] else Pending
    }
}

enum class LinkKind {
    Web,
    File,
    Text,
    Artifact,
    ;

    companion object {
        private val byId = entries.toTypedArray()
        fun fromId(id: Int): LinkKind = if (id in byId.indices) byId[id] else Web
    }
}

enum class ProseDiffLineKind {
    Context,
    Add,
    Delete,
    Hunk,
    Meta,
    ;

    companion object {
        private val byId = entries.toTypedArray()
        fun fromId(id: Int): ProseDiffLineKind = if (id in byId.indices) byId[id] else Context
    }
}

enum class MathGlyphStyle {
    Roman,
    Italic,
    Bold,
    BoldItalic,
    Mono,
    Blackboard,
    Operator,
    ;

    companion object {
        private val byId = entries.toTypedArray()
        fun fromId(id: Int): MathGlyphStyle = if (id in byId.indices) byId[id] else Roman
    }
}

@Immutable
data class HighlightToken(
    val byteLen: Int,
    val role: SyntaxRole,
    val italic: Boolean,
)

@Immutable
data class HighlightedLines(
    val language: String,
    val lines: List<List<HighlightToken>>,
)

@Immutable
data class MathGlyph(
    val x: Float,
    val y: Float,
    val scale: Float,
    val style: MathGlyphStyle,
    val text: String,
)

@Immutable
data class MathRule(
    val x: Float,
    val y: Float,
    val w: Float,
    val h: Float,
)

@Immutable
data class MathPoint(
    val x: Float,
    val y: Float,
)

@Immutable
data class MathPath(
    val strokeWidth: Float,
    val points: List<MathPoint>,
)

@Immutable
data class MathScene(
    val supported: Boolean,
    val width: Float,
    val ascent: Float,
    val descent: Float,
    val glyphs: List<MathGlyph>,
    val rules: List<MathRule>,
    val paths: List<MathPath>,
)

@Immutable
sealed interface InlineRun {
    val style: Int
    val srcUtf16Start: Int
    val srcUtf16End: Int
    val visUtf16Start: Int
    val visUtf16End: Int
    val text: String

    @Immutable
    data class Text(
        override val style: Int,
        override val srcUtf16Start: Int,
        override val srcUtf16End: Int,
        override val visUtf16Start: Int,
        override val visUtf16End: Int,
        override val text: String,
    ) : InlineRun

    @Immutable
    data class Code(
        override val style: Int,
        override val srcUtf16Start: Int,
        override val srcUtf16End: Int,
        override val visUtf16Start: Int,
        override val visUtf16End: Int,
        override val text: String,
        val filePath: String?,
        val fileLine: Int,
    ) : InlineRun

    @Immutable
    data class Link(
        override val style: Int,
        override val srcUtf16Start: Int,
        override val srcUtf16End: Int,
        override val visUtf16Start: Int,
        override val visUtf16End: Int,
        override val text: String,
        val href: String,
        val linkKind: LinkKind,
        val filePath: String?,
        val fileLine: Int,
        val title: String,
    ) : InlineRun

    @Immutable
    data class MathInline(
        override val style: Int,
        override val srcUtf16Start: Int,
        override val srcUtf16End: Int,
        override val visUtf16Start: Int,
        override val visUtf16End: Int,
        override val text: String,
        val tex: String,
        val scene: MathScene?,
    ) : InlineRun

    @Immutable
    data class ImageInline(
        override val style: Int,
        override val srcUtf16Start: Int,
        override val srcUtf16End: Int,
        override val visUtf16Start: Int,
        override val visUtf16End: Int,
        override val text: String,
        val alt: String,
        val src: String,
        val isLocal: Boolean,
        val localPath: String,
    ) : InlineRun

    @Immutable
    data class Kbd(
        override val style: Int,
        override val srcUtf16Start: Int,
        override val srcUtf16End: Int,
        override val visUtf16Start: Int,
        override val visUtf16End: Int,
        override val text: String,
    ) : InlineRun

    @Immutable
    data class Sup(
        override val style: Int,
        override val srcUtf16Start: Int,
        override val srcUtf16End: Int,
        override val visUtf16Start: Int,
        override val visUtf16End: Int,
        override val text: String,
    ) : InlineRun

    @Immutable
    data class Sub(
        override val style: Int,
        override val srcUtf16Start: Int,
        override val srcUtf16End: Int,
        override val visUtf16Start: Int,
        override val visUtf16End: Int,
        override val text: String,
    ) : InlineRun

    @Immutable
    data class Break(
        override val style: Int,
        override val srcUtf16Start: Int,
        override val srcUtf16End: Int,
        override val visUtf16Start: Int,
        override val visUtf16End: Int,
        override val text: String,
        val hard: Boolean,
    ) : InlineRun

    @Immutable
    data class FootnoteRef(
        override val style: Int,
        override val srcUtf16Start: Int,
        override val srcUtf16End: Int,
        override val visUtf16Start: Int,
        override val visUtf16End: Int,
        override val text: String,
        val label: String,
        val index: Int,
    ) : InlineRun

    @Immutable
    data class Citation(
        override val style: Int,
        override val srcUtf16Start: Int,
        override val srcUtf16End: Int,
        override val visUtf16Start: Int,
        override val visUtf16End: Int,
        override val text: String,
        val id: String,
        val label: String,
        val url: String,
    ) : InlineRun

    @Immutable
    data class Mention(
        override val style: Int,
        override val srcUtf16Start: Int,
        override val srcUtf16End: Int,
        override val visUtf16Start: Int,
        override val visUtf16End: Int,
        override val text: String,
        val mentionKind: Int,
        val target: String,
    ) : InlineRun
}

@Immutable
data class TableColumnSpec(
    val align: TableAlign,
    val isShort: Boolean,
    val minEmX10: Int,
)

@Immutable
data class TableCell(
    val isShort: Boolean,
    val runs: List<InlineRun>,
)

@Immutable
data class WordSpan(
    val start: Int,
    val end: Int,
)

@Immutable
data class ProseDiffLine(
    val kind: ProseDiffLineKind,
    val oldNo: Int,
    val newNo: Int,
    val text: String,
    val wordSpans: List<WordSpan>,
)

@Immutable
data class TabItem(
    val label: String,
    val blocks: List<DisplayBlock>,
)

@Immutable
data class MetricItem(
    val label: String,
    val value: String,
    val delta: String,
    val tone: MetricTone,
)

@Immutable
data class StepItem(
    val status: StepStatus,
    val title: String,
    val detail: List<InlineRun>,
)

@Immutable
data class FootnoteItem(
    val label: String,
    val index: Int,
    val runs: List<InlineRun>,
)

@Immutable
data class BlockMeta(
    val id: Long,
    val hash: Long,
    val widthClass: WidthClass,
    val quoteDepth: Int,
    val listDepth: Int,
    val listMarkerKind: ListMarkerKind,
    val listOrder: Int,
    val flags: Int,
    val srcUtf16Start: Int,
    val srcUtf16End: Int,
    val visUtf16Start: Int,
    val visUtf16End: Int,
)

@Immutable
sealed interface DisplayBlock {
    val meta: BlockMeta

    val id: Long get() = meta.id
    val hash: Long get() = meta.hash
    val widthClass: WidthClass get() = meta.widthClass
    val quoteDepth: Int get() = meta.quoteDepth
    val listDepth: Int get() = meta.listDepth
    val listMarkerKind: ListMarkerKind get() = meta.listMarkerKind
    val listOrder: Int get() = meta.listOrder
    val flags: Int get() = meta.flags
    val srcUtf16Start: Int get() = meta.srcUtf16Start
    val srcUtf16End: Int get() = meta.srcUtf16End
    val visUtf16Start: Int get() = meta.visUtf16Start
    val visUtf16End: Int get() = meta.visUtf16End

    @Immutable
    data class Prose(override val meta: BlockMeta, val runs: List<InlineRun>) : DisplayBlock

    @Immutable
    data class Heading(
        override val meta: BlockMeta,
        val level: Int,
        val ordinal: Int,
        val slug: String,
        val runs: List<InlineRun>,
    ) : DisplayBlock

    @Immutable
    data class Code(
        override val meta: BlockMeta,
        val lang: String,
        val info: String,
        val code: String,
        val citePath: String?,
        val citeStart: Int,
        val citeEnd: Int,
        val codeFlags: Int,
        val highlightLines: List<List<HighlightToken>>,
    ) : DisplayBlock

    @Immutable
    data class Diff(
        override val meta: BlockMeta,
        val path: String,
        val added: Int,
        val removed: Int,
        val lines: List<ProseDiffLine>,
    ) : DisplayBlock

    @Immutable
    data class Table(
        override val meta: BlockMeta,
        val columns: List<TableColumnSpec>,
        val rows: List<List<TableCell>>,
    ) : DisplayBlock

    @Immutable
    data class MathBlock(
        override val meta: BlockMeta,
        val tex: String,
        val scene: MathScene?,
    ) : DisplayBlock

    @Immutable
    data class Diagram(
        override val meta: BlockMeta,
        val engine: String,
        val source: String,
    ) : DisplayBlock

    @Immutable
    data class Image(
        override val meta: BlockMeta,
        val alt: String,
        val src: String,
        val title: String,
        val isLocal: Boolean,
        val localPath: String,
    ) : DisplayBlock

    @Immutable
    data class Callout(
        override val meta: BlockMeta,
        val tone: CalloutTone,
        val title: String,
        val blocks: List<DisplayBlock>,
    ) : DisplayBlock

    @Immutable
    data class Details(
        override val meta: BlockMeta,
        val openDefault: Boolean,
        val summary: List<InlineRun>,
        val blocks: List<DisplayBlock>,
    ) : DisplayBlock

    @Immutable
    data class Tabs(
        override val meta: BlockMeta,
        val tabs: List<TabItem>,
    ) : DisplayBlock

    @Immutable
    data class Metrics(
        override val meta: BlockMeta,
        val title: String,
        val items: List<MetricItem>,
    ) : DisplayBlock

    @Immutable
    data class Steps(
        override val meta: BlockMeta,
        val items: List<StepItem>,
    ) : DisplayBlock

    @Immutable
    data class Artifact(
        override val meta: BlockMeta,
        val path: String,
        val title: String,
        val wide: Boolean,
        val href: String,
    ) : DisplayBlock

    @Immutable
    data class QuoteChip(
        override val meta: BlockMeta,
        val preview: String,
        val fullText: String,
        val runs: List<InlineRun>,
    ) : DisplayBlock

    @Immutable
    data class Rule(override val meta: BlockMeta) : DisplayBlock

    @Immutable
    data class FootnoteSection(
        override val meta: BlockMeta,
        val items: List<FootnoteItem>,
    ) : DisplayBlock
}

@Immutable
data class HeadingEntry(
    val level: Int,
    val ordinal: Int,
    val blockId: Long,
    val visUtf16: Int,
    val srcUtf16: Int,
    val title: String,
    val slug: String,
)

@Immutable
data class FootnoteDef(
    val index: Int,
    val label: String,
    val text: String,
)

@Immutable
data class ProseDocument(
    val version: Int,
    val flags: Int,
    val settledPrefixBlocks: Int,
    val visibleText: String,
    val blocks: List<DisplayBlock>,
    val headings: List<HeadingEntry>,
    val footnotes: List<FootnoteDef>,
)

@Immutable
@Serializable
data class ExcerptResult(
    val source: String,
    val total: Int? = null,
    val prefersWide: Boolean = false,
)

@Immutable
@Serializable
data class SelectionSlice(
    val plain: String,
    val markdownQuote: String,
    val insideCodeLang: String? = null,
)
