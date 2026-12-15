package riffet.prose

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.v2.runComposeUiTest
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.sp
import riffet.contracts.PROSE_BUDGET_BLOCK_CACHE_BYTES
import riffet.contracts.PROSE_BUDGET_BLOCK_CACHE_ENTRIES
import riffet.contracts.PROSE_BUDGET_CODE_SLICE_LINES
import riffet.theme.codeIntellijLight
import riffet.theme.riffetLight
import riffet.ui.theme.RiffetTheme
import riffet.ui.timeline.FindAnchor
import riffet.ui.timeline.FindHighlight
import riffet.ui.timeline.LocalFindAnchor
import riffet.ui.timeline.LocalFindHighlight
import riffet.ui.timeline.PROSE_CODE_PIECE_LINES
import riffet.ui.timeline.ProseMarkColor
import riffet.ui.timeline.ProseMarkSpan
import riffet.ui.timeline.ProseRichDocument
import riffet.ui.timeline.ProseScale
import riffet.ui.timeline.TimelineTheme
import riffet.ui.timeline.applyBlockOverlays
import riffet.ui.timeline.buildHighlightedCodePiece
import riffet.ui.timeline.citationPillWidthSp
import riffet.ui.timeline.displayCharUnits
import riffet.ui.timeline.extractHeadings
import riffet.ui.timeline.forEachLineSegment
import riffet.ui.timeline.isSafeExternalUrl
import riffet.ui.timeline.proseContinuedQuoteDepth
import riffet.ui.timeline.proseFlagsFor
import riffet.ui.timeline.proseGapBetween
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

/**
 * End-to-end JNI parity suite exercising the compiled native `libriffet_prose.so` through
 * [RiffetProseJni] -> [ProseEngine] -> [ProseWireReader] (`RPRS` v1 / `RPHL` v1 / `RPMT` v1).
 */
class ProseJniParityTest {

    @Test
    fun nativeLibraryLoadsAndExposesBuildHash() {
        assertTrue(
            ProseEngine.isAvailable,
            "Expected libriffet_prose.so to load via RiffetProseJni (loaded=${RiffetProseJni.loadedLibraryPath})",
        )
        val hash = ProseEngine.buildHash()
        assertNotNull(hash)
        assertTrue(hash.length >= 8, "Expected non-trivial build hash, got '$hash'")
    }

    @Test
    fun parsesCjkEmphasisCurrencyInlineMathFileRefsAndCitations() {
        val md = "# 标题一\n\n**结论：**约 ~1.18 GiB，花费 $5 到 $10，公式 \\(x^2 + y^2\\)，见 `src/app.ts:42`。[[^cite:1|Doc|https://example.com]]"
        val doc = assertNotNull(ProseEngine.parse(md))

        assertEquals(1, doc.version)
        assertEquals(1, doc.headings.size)
        assertEquals("标题一", doc.headings[0].title)
        assertEquals(1, doc.headings[0].level)
        assertEquals(doc.headings, extractHeadings(doc))

        assertFalse(doc.visibleText.contains("[[^cite:"))
        assertTrue(doc.visibleText.contains("结论："))
        assertTrue(doc.visibleText.contains("~1.18 GiB"))
        assertTrue(doc.visibleText.contains("$5"))

        val prose = assertIs<DisplayBlock.Prose>(doc.blocks[1])
        val strongRun = prose.runs.firstOrNull { (it.style and InlineStyle.STRONG) != 0 }
        assertNotNull(strongRun, "Expected CJK strong run")
        assertTrue(strongRun.text.contains("结论"))

        val mathRun = prose.runs.filterIsInstance<InlineRun.MathInline>().singleOrNull()
        assertNotNull(mathRun, "Expected inline math run")
        assertEquals("x^2 + y^2", mathRun.tex)
        val mathScene = assertNotNull(mathRun.scene)
        assertTrue(mathScene.supported)
        assertTrue(mathScene.width > 0f)
        assertTrue(mathScene.glyphs.isNotEmpty())

        val fileCode = prose.runs.filterIsInstance<InlineRun.Code>().firstOrNull { it.filePath != null }
        assertNotNull(fileCode, "Expected inline code file reference")
        assertEquals("src/app.ts", fileCode.filePath)
        assertEquals(42, fileCode.fileLine)

        val cite = prose.runs.filterIsInstance<InlineRun.Citation>().singleOrNull()
        assertNotNull(cite, "Expected decorative citation run")
        assertEquals("1", cite.id)
        assertEquals("Doc", cite.label)
        assertEquals("https://example.com", cite.url)
        assertEquals(cite.visUtf16Start, cite.visUtf16End, "Citation must have zero visible width")
        assertTrue((cite.style and InlineStyle.NON_COPYABLE) != 0)
    }

    @Test
    fun decodesAllRichBlockKindsAndInlineRunsOverJni() {
        val md = buildString {
            appendLine("> quoted line 1")
            appendLine("> quoted line 2")
            appendLine()
            appendLine("## Overview")
            appendLine()
            appendLine("Press <kbd>Cmd</kbd>+<kbd>K</kbd>, H<sub>2</sub>O, E=mc<sup>2</sup>, [Riffet](https://example.com), [App](src/Main.kt:12).")
            appendLine()
            appendLine("```10:20:src/Main.kt")
            appendLine("fun greet(name: String): String = \"Hello, \$name\" // 注释")
            appendLine("```")
            appendLine()
            appendLine("```diff")
            appendLine("--- a/src/demo.kt")
            appendLine("+++ b/src/demo.kt")
            appendLine("@@ -1,2 +1,2 @@")
            appendLine("-val msg = \"旧文案\"")
            appendLine("+val msg = \"新文案\"")
            appendLine("```")
            appendLine()
            appendLine("| ID | Description |")
            appendLine("| --- | ---: |")
            appendLine("| A1 | This is a much longer description column for damping test |")
            appendLine()
            appendLine("$$")
            appendLine("\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}")
            appendLine("$$")
            appendLine()
            appendLine("```mermaid")
            appendLine("graph TD; A-->B;")
            appendLine("```")
            appendLine()
            appendLine("![arch](docs/arch.png)")
            appendLine()
            appendLine(":::callout[warning] Heads Up")
            appendLine("Watch latency.")
            appendLine(":::")
            appendLine()
            appendLine(":::details[More Info]")
            appendLine("Hidden detail body.")
            appendLine(":::")
            appendLine()
            appendLine(":::tabs")
            appendLine(":::tab[Kotlin]")
            appendLine("Kotlin tab text")
            appendLine(":::tab[Rust]")
            appendLine("Rust tab text")
            appendLine(":::")
            appendLine()
            appendLine("```riffet:metrics")
            appendLine("title: Performance")
            appendLine("P50 | 12ms | -8% | success")
            appendLine("Errors | 0 | 0% | neutral")
            appendLine("```")
            appendLine()
            appendLine("```riffet:steps")
            appendLine("[done] Build :: cargo build")
            appendLine("[active] Verify :: ./gradlew :shared:jvmTest")
            appendLine("```")
            appendLine()
            appendLine("visualize{\"path\":\"charts/out.html\",\"title\":\"Chart\",\"mode\":\"wide\"}")
            appendLine()
            appendLine("---")
            appendLine()
            appendLine("See footnote ref[^fn1].")
            appendLine()
            appendLine("[^fn1]: Footnote explanation text.")
        }

        val doc = assertNotNull(ProseEngine.parse(md, ProseFlags.DEFAULT or ProseFlags.USER_QUOTE_CHIP))

        assertTrue(doc.blocks.any { it is DisplayBlock.QuoteChip }, "Missing QuoteChip block")
        val heading = assertIs<DisplayBlock.Heading>(doc.blocks.first { it is DisplayBlock.Heading })
        assertEquals(2, heading.level)
        assertEquals("overview", heading.slug)

        val prose = assertIs<DisplayBlock.Prose>(doc.blocks.first { it is DisplayBlock.Prose })
        assertTrue(prose.runs.any { it is InlineRun.Kbd && it.text == "Cmd" })
        assertTrue(prose.runs.any { it is InlineRun.Sub && it.text == "2" })
        assertTrue(prose.runs.any { it is InlineRun.Sup && it.text == "2" })
        assertTrue(prose.runs.any { it is InlineRun.Link && it.linkKind == LinkKind.Web && it.href == "https://example.com" })
        assertTrue(prose.runs.any { it is InlineRun.Link && it.linkKind == LinkKind.File && it.fileLine == 12 })
        val allProseRuns = doc.blocks.filterIsInstance<DisplayBlock.Prose>().flatMap { it.runs }
        assertTrue(allProseRuns.any { it is InlineRun.FootnoteRef && it.index == 1 }, "Missing FootnoteRef run")

        val code = assertIs<DisplayBlock.Code>(doc.blocks.first { it is DisplayBlock.Code })
        assertEquals("src/Main.kt", code.citePath)
        assertEquals(10, code.citeStart)
        assertEquals(20, code.citeEnd)
        assertTrue(code.highlightLines.isNotEmpty())
        assertTrue(code.highlightLines.flatten().any { it.role == SyntaxRole.Keyword })
        assertTrue(code.highlightLines.flatten().any { it.role == SyntaxRole.Comment })

        val diff = assertIs<DisplayBlock.Diff>(doc.blocks.first { it is DisplayBlock.Diff })
        assertEquals("src/demo.kt", diff.path)
        assertEquals(1, diff.added)
        assertEquals(1, diff.removed)
        val delLine = diff.lines.first { it.kind == ProseDiffLineKind.Delete }
        val addLine = diff.lines.first { it.kind == ProseDiffLineKind.Add }
        assertTrue(delLine.wordSpans.isNotEmpty(), "Expected word-level diff spans on deleted line")
        assertTrue(addLine.wordSpans.isNotEmpty(), "Expected word-level diff spans on added line")

        val table = assertIs<DisplayBlock.Table>(doc.blocks.first { it is DisplayBlock.Table })
        assertEquals(2, table.columns.size)
        assertEquals(2, table.rows.size)
        assertTrue(table.columns[0].isShort)
        assertEquals(TableAlign.Right, table.columns[1].align)
        assertTrue(table.columns[1].minEmX10 >= 100, "Expected damped minEmX10 >= 100, got ${table.columns[1].minEmX10}")

        val mathBlock = assertIs<DisplayBlock.MathBlock>(doc.blocks.first { it is DisplayBlock.MathBlock })
        val scene = assertNotNull(mathBlock.scene)
        assertTrue(scene.supported)
        assertTrue(scene.rules.isNotEmpty(), "Expected fraction/radical rules")
        assertTrue(scene.paths.isNotEmpty(), "Expected radical checkmark path")
        assertTrue(scene.glyphs.isNotEmpty(), "Expected math glyphs")

        val diagram = assertIs<DisplayBlock.Diagram>(doc.blocks.first { it is DisplayBlock.Diagram })
        assertEquals("mermaid", diagram.engine)

        val image = assertIs<DisplayBlock.Image>(doc.blocks.first { it is DisplayBlock.Image })
        assertEquals("arch", image.alt)
        assertTrue(image.isLocal)

        val callout = assertIs<DisplayBlock.Callout>(doc.blocks.first { it is DisplayBlock.Callout })
        assertEquals(CalloutTone.Warning, callout.tone)
        assertEquals("Heads Up", callout.title)
        assertTrue(callout.blocks.isNotEmpty())

        val details = assertIs<DisplayBlock.Details>(doc.blocks.first { it is DisplayBlock.Details })
        assertFalse(details.openDefault)
        assertTrue(details.blocks.isNotEmpty())

        val tabs = assertIs<DisplayBlock.Tabs>(doc.blocks.first { it is DisplayBlock.Tabs })
        assertEquals(listOf("Kotlin", "Rust"), tabs.tabs.map { it.label })

        val metrics = assertIs<DisplayBlock.Metrics>(doc.blocks.first { it is DisplayBlock.Metrics })
        assertEquals("Performance", metrics.title)
        assertEquals(2, metrics.items.size)
        assertEquals(MetricTone.Success, metrics.items[0].tone)

        val steps = assertIs<DisplayBlock.Steps>(doc.blocks.first { it is DisplayBlock.Steps })
        assertEquals(2, steps.items.size)
        assertEquals(StepStatus.Done, steps.items[0].status)
        assertEquals(StepStatus.Active, steps.items[1].status)

        val artifact = assertIs<DisplayBlock.Artifact>(doc.blocks.first { it is DisplayBlock.Artifact })
        assertEquals("charts/out.html", artifact.path)
        assertEquals("Chart", artifact.title)
        assertTrue(artifact.wide)

        assertTrue(doc.blocks.any { it is DisplayBlock.Rule })
        val footnotes = assertIs<DisplayBlock.FootnoteSection>(doc.blocks.first { it is DisplayBlock.FootnoteSection })
        assertEquals(1, footnotes.items.size)
        assertEquals(1, footnotes.items[0].index)
    }

    @Test
    fun highlights14RolesAndMapsUtf8ByteLengthsToUtf16Safely() {
        val sample = listOf(
            "@Suppress(\"UNUSED\")",
            "fun compute(n: Int): Double = 3.14 // 中文注释 🚀",
            "val ok = true",
        ).joinToString("\n")

        val hl = assertNotNull(ProseEngine.highlight("kotlin", sample))
        assertEquals("kotlin", hl.language)
        assertEquals(3, hl.lines.size)

        val lines = sample.split('\n')
        for (i in lines.indices) {
            val expectedUtf8Len = lines[i].encodeToByteArray().size
            val actualTokenBytes = hl.lines[i].sumOf { it.byteLen }
            assertEquals(expectedUtf8Len, actualTokenBytes, "Line $i token byte sum must equal UTF-8 byte length")
        }

        val roles = hl.lines.flatten().map { it.role }.toSet()
        assertTrue(SyntaxRole.Keyword in roles)
        assertTrue(SyntaxRole.Number in roles)
        assertTrue(SyntaxRole.Comment in roles)
        assertTrue(SyntaxRole.Constant in roles)

        // Verify Compose UTF-8 -> UTF-16 piece builder preserves exact text and valid non-overflowing spans.
        val annotated = buildHighlightedCodePiece(
            lines = lines,
            highlightLines = hl.lines,
            startLine = 0,
            endLineExclusive = lines.size,
            colors = riffetLight,
            codeColors = codeIntellijLight,
        )
        assertEquals(sample, annotated.text)
        assertTrue(annotated.spanStyles.isNotEmpty())
        for (span in annotated.spanStyles) {
            assertTrue(span.start in 0..annotated.length)
            assertTrue(span.end in span.start..annotated.length)
        }
    }

    @Test
    fun layoutsStandaloneOfflineVectorMathViaRpmt() {
        val quadratic = assertNotNull(ProseEngine.layoutMath("\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}", displayMode = true))
        assertTrue(quadratic.supported)
        assertTrue(quadratic.width > 0f && quadratic.width.isFinite())
        assertTrue(quadratic.ascent > 0f && quadratic.ascent.isFinite())
        assertTrue(quadratic.descent >= 0f && quadratic.descent.isFinite())
        assertTrue(quadratic.glyphs.isNotEmpty())
        assertTrue(quadratic.rules.isNotEmpty())
        assertTrue(quadratic.paths.isNotEmpty())

        val unsupported = assertNotNull(ProseEngine.layoutMath("\\begin{tikzpicture} x \\end{tikzpicture}", displayMode = true))
        assertFalse(unsupported.supported)
    }

    @Test
    fun computesVisibleTextExcerptAndSelectionSliceViaJni() {
        val md = "Formula \$a+b\$ here.\n\n```rust\nlet x = 42;\n```"
        val vis = assertNotNull(ProseEngine.visibleText(md))
        assertTrue(vis.contains("Formula"))
        assertTrue(vis.contains("let x = 42;"))

        val excerpt = assertNotNull(ProseEngine.excerpt(md, maxVisible = 1000, maxRaw = 4000))
        assertTrue(excerpt.source.isNotEmpty())

        val doc = assertNotNull(ProseEngine.parse(md))
        val codeBlock = doc.blocks.first { it is DisplayBlock.Code }
        val slice = assertNotNull(ProseEngine.sliceSelection(md, codeBlock.visUtf16Start, codeBlock.visUtf16End))
        assertEquals("rust", slice.insideCodeLang)
        assertTrue(slice.markdownQuote.startsWith("```rust\n"))
        assertTrue(slice.plain.contains("let x = 42;"))
    }

    @Test
    fun streamsIncrementallyWithSettledPrefixReuseAndIdempotentClose() {
        val session = assertNotNull(ProseEngine.openStream(ProseFlags.DEFAULT))
        try {
            val chunk1 = "# Title\n\nFirst settled paragraph.\n\nSecond"
            val doc1 = assertNotNull(session.update(chunk1, isStreaming = true))
            assertTrue(doc1.blocks.size >= 3)

            val chunk2 = "$chunk1 paragraph growing with **bold** text."
            val doc2 = assertNotNull(session.update(chunk2, isStreaming = true))
            assertTrue(
                doc2.settledPrefixBlocks > 0,
                "Expected settledPrefixBlocks > 0 on second streaming chunk, got ${doc2.settledPrefixBlocks}",
            )

            val finalDoc = assertNotNull(session.update(chunk2, isStreaming = false))
            val oneShot = assertNotNull(ProseEngine.parse(chunk2, ProseFlags.DEFAULT))
            assertEquals(oneShot.visibleText, finalDoc.visibleText)
            assertEquals(oneShot.blocks.size, finalDoc.blocks.size)
            assertEquals(oneShot.headings.map { it.title }, finalDoc.headings.map { it.title })
        } finally {
            session.close()
            session.close() // must be safely idempotent
            assertTrue(session.isClosed)
        }
    }

    @Test
    fun wireReaderSkipsUnknownBlockKindForwardCompatibly() {
        val firstDoc = assertNotNull(ProseEngine.parse("Alpha"))
        assertEquals(1, firstDoc.blocks.size)

        // Build a minimal RPRS v1 buffer containing: [Prose("Alpha"), Unknown(kind=99, 7 bytes), Prose("Beta")]
        val strPool = "Alpha\nBeta".encodeToByteArray()
        val blocks = ArrayList<Byte>()

        fun putU8(out: MutableList<Byte>, v: Int) { out.add((v and 0xFF).toByte()) }
        fun putU16(out: MutableList<Byte>, v: Int) {
            out.add((v and 0xFF).toByte())
            out.add(((v ushr 8) and 0xFF).toByte())
        }
        fun putU32(out: MutableList<Byte>, v: Int) {
            out.add((v and 0xFF).toByte())
            out.add(((v ushr 8) and 0xFF).toByte())
            out.add(((v ushr 16) and 0xFF).toByte())
            out.add(((v ushr 24) and 0xFF).toByte())
        }
        fun putU64(out: MutableList<Byte>, v: Long) {
            putU32(out, (v and 0xFFFF_FFFFL).toInt())
            putU32(out, ((v ushr 32) and 0xFFFF_FFFFL).toInt())
        }

        fun appendBlockHeader(out: MutableList<Byte>, id: Long, kind: Int, payloadLen: Int) {
            putU64(out, id) // id
            putU64(out, id) // hash
            putU8(out, kind) // kind
            putU8(out, 0) // widthClass = Prose
            putU8(out, 0) // quoteDepth
            putU8(out, 0) // listDepth
            putU8(out, 0) // listMarkerKind
            putU8(out, 0) // flags
            putU16(out, 0) // reserved
            putU32(out, 0) // listOrder
            putU32(out, 0) // srcStart
            putU32(out, 0) // srcEnd
            putU32(out, 0) // visStart
            putU32(out, 0) // visEnd
            putU32(out, payloadLen)
        }

        fun prosePayload(strOff: Int, strLen: Int): List<Byte> {
            val p = ArrayList<Byte>()
            putU32(p, 1) // 1 run
            putU8(p, 0) // kind = Text
            putU8(p, 0) // style
            putU32(p, 0); putU32(p, strLen) // src
            putU32(p, 0); putU32(p, strLen) // vis
            putU32(p, strOff); putU32(p, strLen) // text StrRef
            return p
        }

        val p1 = prosePayload(0, 5) // "Alpha"
        appendBlockHeader(blocks, 1L, 0, p1.size)
        blocks.addAll(p1)

        val unknownPayload = byteArrayOf(1, 2, 3, 4, 5, 6, 7)
        appendBlockHeader(blocks, 2L, 99, unknownPayload.size)
        blocks.addAll(unknownPayload.toList())

        val p2 = prosePayload(6, 4) // "Beta"
        appendBlockHeader(blocks, 3L, 0, p2.size)
        blocks.addAll(p2)

        val headerLen = 52
        val blocksOff = headerLen
        val headingsOff = blocksOff + blocks.size
        val footnotesOff = headingsOff
        val strPoolOff = footnotesOff

        val wire = ArrayList<Byte>(strPoolOff + strPool.size)
        wire.addAll("RPRS".encodeToByteArray().toList())
        putU16(wire, 1) // version
        putU16(wire, 0) // flags
        putU32(wire, 0) // settledPrefixBlocks
        putU32(wire, 3) // blockCount (including unknown kind=99)
        putU32(wire, 0) // headingCount
        putU32(wire, 0) // footnoteCount
        putU32(wire, 0); putU32(wire, strPool.size) // visibleText StrRef in strPool
        putU32(wire, blocksOff)
        putU32(wire, headingsOff)
        putU32(wire, footnotesOff)
        putU32(wire, strPoolOff)
        putU32(wire, strPool.size)
        wire.addAll(blocks)
        wire.addAll(strPool.toList())

        val decoded = ProseWireReader.decodeProseDocument(wire.toByteArray())
        assertEquals("Alpha\nBeta", decoded.visibleText)
        assertEquals(2, decoded.blocks.size)
        assertEquals("Alpha", assertIs<DisplayBlock.Prose>(decoded.blocks[0]).runs.single().text)
        assertEquals("Beta", assertIs<DisplayBlock.Prose>(decoded.blocks[1]).runs.single().text)
    }

    @OptIn(ExperimentalTestApi::class)
    @Test
    fun composeRendersRichProseBlocksMathTableCodeAndHeadingSemantics() = runComposeUiTest {
        val md = buildString {
            appendLine("# Architecture Overview")
            appendLine()
            appendLine("Press <kbd>Ctrl</kbd>+<kbd>C</kbd>, H<sub>2</sub>O, x<sup>2</sup>, inline math \$a^2+b^2=c^2\$, [Docs](https://example.com), `src/Main.kt:42`.[[^cite:1|Spec|https://example.com/spec]]")
            appendLine()
            appendLine("| Metric | Value |")
            appendLine("| --- | ---: |")
            appendLine("| Latency | 12ms |")
            appendLine()
            appendLine("```kotlin")
            appendLine("fun add(a: Int, b: Int) = a + b // sum")
            appendLine("```")
            appendLine()
            appendLine("$$")
            appendLine("\\frac{x+1}{y-1}")
            appendLine("$$")
            appendLine()
            appendLine(":::callout[tip] Fast Path")
            appendLine("Zero-copy binary wire.")
            appendLine(":::")
            appendLine()
            appendLine(":::tabs")
            appendLine(":::tab[TabOne]")
            appendLine("First tab body")
            appendLine(":::tab[TabTwo]")
            appendLine("Second tab body")
            appendLine(":::")
            appendLine()
            appendLine("```riffet:metrics")
            appendLine("title: Bench")
            appendLine("P50 | 0.2ms | -50% | success")
            appendLine("```")
            appendLine()
            appendLine("```riffet:steps")
            appendLine("[done] Parse :: RPRS v1")
            appendLine("[active] Render :: Compose")
            appendLine("```")
        }

        val doc = assertNotNull(ProseEngine.parse(md))
        val marks = listOf(
            ProseMarkSpan(0, 12, ProseMarkColor.YELLOW),
            ProseMarkSpan(13, 25, ProseMarkColor.BLUE),
        )

        setContent {
            RiffetTheme(darkTheme = false) {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    ProseRichDocument(
                        doc = doc,
                        color = TimelineTheme.colors.fg,
                        style = TimelineTheme.prose.body,
                        codeStyle = TimelineTheme.prose.code,
                        markHighlights = marks,
                    )
                }
            }
        }

        // Heading exposes accessibility `heading()` semantics.
        onNode(SemanticsMatcher.expectValue(SemanticsProperties.Heading, Unit)).assertExists()
        onNodeWithText("Architecture Overview").assertExists()
        onNodeWithText("Fast Path").assertExists()
        onNodeWithText("First tab body").assertExists()

        // Switching tabs reveals the second tab's content.
        onNodeWithText("TabTwo").performClick()
        onNodeWithText("Second tab body").assertExists()
    }

    @OptIn(ExperimentalTestApi::class)
    @Test
    fun externalUrlWhitelistAllowsSafeSchemesAndBlocksDangerousOnes() = runComposeUiTest {
        for (safe in listOf(
            "http://example.com",
            "https://example.com/docs?q=1#top",
            "HTTPS://EXAMPLE.COM/UPPER",
            "  https://example.com/trimmed  ",
            "mailto:dev@example.com",
            "MAILTO:TEAM@EXAMPLE.COM",
            "tel:+1-555-0100",
            "TEL:10086",
        )) {
            assertTrue(isSafeExternalUrl(safe), "Expected safe URL to be allowed: '$safe'")
        }

        for (unsafe in listOf(
            "",
            "   ",
            "http://",
            "https://",
            "mailto:",
            "tel:",
            "intent://scan/#Intent;scheme=zxing;end",
            "INTENT://evil",
            "content://com.android.contacts/data/1",
            "javascript:alert(1)",
            "JavaScript:void(0)",
            "riffet://open?target=settings",
            "file:///etc/passwd",
            "data:text/html,<script>alert(1)</script>",
            "https://example.com\nEvil",
            "https://example.com\u0000",
            "//evil.example.com",
            "/etc/passwd",
        )) {
            assertFalse(isSafeExternalUrl(unsafe), "Expected dangerous URL to be blocked: '$unsafe'")
        }

        // Verify dangerous Citation URL hides the Open button and never invokes `onOpenUrl`.
        val openedUrls = ArrayList<String>()
        val md = "Safe [Docs](https://example.com) and unsafe cite.[[^cite:bad|BadRef|intent://evil/#Intent;end]]"
        val doc = assertNotNull(ProseEngine.parse(md))
        setContent {
            RiffetTheme(darkTheme = false) {
                ProseRichDocument(
                    doc = doc,
                    color = TimelineTheme.colors.fg,
                    style = TimelineTheme.prose.body,
                    codeStyle = TimelineTheme.prose.code,
                    onOpenUrl = { openedUrls.add(it) },
                )
            }
        }
        onNodeWithText("bad").performClick()
        onNodeWithText("BadRef").assertExists()
        assertTrue(openedUrls.isEmpty(), "Dangerous citation URL must not auto-open or expose Open action")
    }

    @OptIn(ExperimentalTestApi::class)
    @Test
    fun forEachLineSegmentHandlesNoSpaceCjkAndLongUrlWrapping() = runComposeUiTest {
        val cjk = "中文超长无空格链接测试文本需要跨多行折行展示并且每行都必须正确绘制下划线"
        val url = "https://example.com/very/long/path/without/any/spaces/segment/wrapping/verification"
        val emojiText = "🚀中文🚀"

        var cjkLayout: TextLayoutResult? = null
        var urlLayout: TextLayoutResult? = null
        var emojiLayout: TextLayoutResult? = null

        setContent {
            val measurer = rememberTextMeasurer()
            val style = TextStyle(fontSize = 16.sp)
            cjkLayout = measurer.measure(cjk, style = style, constraints = Constraints(maxWidth = 140))
            urlLayout = measurer.measure(url, style = style, constraints = Constraints(maxWidth = 160))
            emojiLayout = measurer.measure(emojiText, style = style, constraints = Constraints(maxWidth = 240))
        }
        waitForIdle()

        val cjkRes = assertNotNull(cjkLayout)
        assertTrue(cjkRes.lineCount >= 3, "Expected CJK text to wrap across >= 3 lines, got ${cjkRes.lineCount}")
        val cjkSegs = ArrayList<Pair<Float, Float>>()
        forEachLineSegment(cjkRes, 0, cjk.length, cjk.length) { l, r, _, _, _ -> cjkSegs.add(l to r) }
        assertEquals(cjkRes.lineCount, cjkSegs.size, "Every wrapped CJK line must produce a non-empty segment")
        for ((idx, seg) in cjkSegs.withIndex()) {
            assertTrue(seg.second > seg.first, "Line $idx segment must have right > left, got $seg")
            if (idx < cjkSegs.lastIndex) {
                assertTrue(
                    seg.second - seg.first > 40f,
                    "Line $idx full wrapped CJK width must not collapse to 0f (got ${seg.second - seg.first})",
                )
            }
        }

        // Partial CJK span starting mid-line 0 and ending mid-line 1 must cover the right half of line 0 (never inverted).
        val line0End = cjkRes.getLineEnd(0, visibleEnd = true)
        val midStart = (line0End / 2).coerceAtLeast(1)
        val partialSegs = ArrayList<Pair<Float, Float>>()
        forEachLineSegment(cjkRes, midStart, line0End + 2, cjk.length) { l, r, _, _, _ -> partialSegs.add(l to r) }
        assertEquals(2, partialSegs.size)
        val midBox = cjkRes.getBoundingBox(midStart)
        assertTrue(partialSegs[0].first >= midBox.left - 1f, "Partial line 0 segment must not invert toward 0f")
        assertTrue(partialSegs[0].second > midBox.right, "Partial line 0 segment must extend to the end of line 0")

        // Long URL without spaces wraps across >= 2 lines with positive widths on every line.
        val urlRes = assertNotNull(urlLayout)
        assertTrue(urlRes.lineCount >= 2, "Expected long URL to wrap across >= 2 lines")
        val urlSegs = ArrayList<Pair<Float, Float>>()
        forEachLineSegment(urlRes, 0, url.length, url.length) { l, r, _, _, _ -> urlSegs.add(l to r) }
        assertEquals(urlRes.lineCount, urlSegs.size)
        urlSegs.forEach { (l, r) -> assertTrue(r > l) }

        // Surrogate-pair emoji span & out-of-bounds clamping never throw and yield positive width.
        val emojiRes = assertNotNull(emojiLayout)
        val emojiSegs = ArrayList<Pair<Float, Float>>()
        forEachLineSegment(emojiRes, -10, 999, emojiText.length) { l, r, _, _, _ -> emojiSegs.add(l to r) }
        assertEquals(1, emojiSegs.size)
        assertTrue(emojiSegs[0].second > emojiSegs[0].first)

        val emptySegs = ArrayList<Pair<Float, Float>>()
        forEachLineSegment(emojiRes, 3, 3, emojiText.length) { l, r, _, _, _ -> emptySegs.add(l to r) }
        assertTrue(emptySegs.isEmpty())
    }

    @Test
    fun docCacheEnforcesByteBudgetEntryLimitAndOversizedGuard() {
        assertEquals(PROSE_BUDGET_BLOCK_CACHE_ENTRIES, ProseEngine.docCache.maxEntries)
        assertEquals(PROSE_BUDGET_BLOCK_CACHE_BYTES, ProseEngine.docCache.maxBytes)

        val sampleDoc = assertNotNull(ProseEngine.parse("Cache test doc"))
        val cache = ProseDocCache(maxEntries = 10, maxBytes = 1000L)

        cache.put("a", ProseFlags.DEFAULT, sampleDoc, 400L)
        cache.put("b", ProseFlags.DEFAULT, sampleDoc, 400L)
        assertEquals(2, cache.size)
        assertEquals(800L, cache.totalBytes)

        // Adding a 3rd 400B entry exceeds 1000B budget -> evicts oldest ("a").
        cache.put("c", ProseFlags.DEFAULT, sampleDoc, 400L)
        assertEquals(2, cache.size)
        assertEquals(800L, cache.totalBytes)
        assertNull(cache.get("a", ProseFlags.DEFAULT))
        assertNotNull(cache.get("b", ProseFlags.DEFAULT))
        assertNotNull(cache.get("c", ProseFlags.DEFAULT))

        // Oversized single entry (> maxBytes) must be ignored without wiping existing cache entries.
        cache.put("huge", ProseFlags.DEFAULT, sampleDoc, 1500L)
        assertEquals(2, cache.size)
        assertEquals(800L, cache.totalBytes)
        assertNull(cache.get("huge", ProseFlags.DEFAULT))

        // Entry-count cap eviction.
        val countCache = ProseDocCache(maxEntries = 2, maxBytes = 100_000L)
        countCache.put("1", 0, sampleDoc, 100L)
        countCache.put("2", 0, sampleDoc, 100L)
        countCache.put("3", 0, sampleDoc, 100L)
        assertEquals(2, countCache.size)
        assertNull(countCache.get("1", 0))
        assertNotNull(countCache.get("2", 0))
        assertNotNull(countCache.get("3", 0))

        countCache.clear()
        assertEquals(0, countCache.size)
        assertEquals(0L, countCache.totalBytes)

        // Live ProseEngine.parseCached tracks byte weight within contract budgets.
        ProseEngine.clearCache()
        val first = assertNotNull(ProseEngine.parseCached("Live budget check **one**"))
        val second = assertNotNull(ProseEngine.parseCached("Live budget check **one**"))
        assertSame(first, second)
        assertTrue(ProseEngine.cachedEntries() in 1..PROSE_BUDGET_BLOCK_CACHE_ENTRIES)
        assertTrue(ProseEngine.cachedBytes() in 1L..PROSE_BUDGET_BLOCK_CACHE_BYTES)
    }

    @Test
    fun wireReaderRejectsMaliciousCountsWithoutOom() {
        fun putU8(out: MutableList<Byte>, v: Int) { out.add((v and 0xFF).toByte()) }
        fun putU16(out: MutableList<Byte>, v: Int) {
            out.add((v and 0xFF).toByte())
            out.add(((v ushr 8) and 0xFF).toByte())
        }
        fun putU32(out: MutableList<Byte>, v: Int) {
            out.add((v and 0xFF).toByte())
            out.add(((v ushr 8) and 0xFF).toByte())
            out.add(((v ushr 16) and 0xFF).toByte())
            out.add(((v ushr 24) and 0xFF).toByte())
        }
        fun putU64(out: MutableList<Byte>, v: Long) {
            putU32(out, (v and 0xFFFF_FFFFL).toInt())
            putU32(out, ((v ushr 32) and 0xFFFF_FFFFL).toInt())
        }
        fun buildRprsHeader(
            blockCount: Int,
            headingCount: Int,
            footnoteCount: Int,
            blocksPayload: List<Byte> = emptyList(),
        ): ByteArray {
            val headerLen = 52
            val blocksOff = headerLen
            val tailOff = blocksOff + blocksPayload.size
            val out = ArrayList<Byte>(tailOff)
            out.addAll("RPRS".encodeToByteArray().toList())
            putU16(out, 1); putU16(out, 0)
            putU32(out, 0) // settledPrefixBlocks
            putU32(out, blockCount)
            putU32(out, headingCount)
            putU32(out, footnoteCount)
            putU32(out, 0); putU32(out, 0) // visibleText
            putU32(out, blocksOff)
            putU32(out, tailOff) // headingsOff
            putU32(out, tailOff) // footnotesOff
            putU32(out, tailOff) // strPoolOff
            putU32(out, 0) // strPoolLen
            out.addAll(blocksPayload)
            return out.toByteArray()
        }
        fun blockHeader(kind: Int, payloadLen: Int): List<Byte> {
            val out = ArrayList<Byte>(48)
            putU64(out, 1L); putU64(out, 1L)
            putU8(out, kind); putU8(out, 0); putU8(out, 0); putU8(out, 0); putU8(out, 0); putU8(out, 0)
            putU16(out, 0)
            putU32(out, 0); putU32(out, 0); putU32(out, 0); putU32(out, 0); putU32(out, 0)
            putU32(out, payloadLen)
            return out
        }

        // 1. Huge blockCount in a 52-byte buffer -> immediate ProseWireException (no OOM).
        assertFailsWith<ProseWireException> {
            ProseWireReader.decodeProseDocument(buildRprsHeader(blockCount = Int.MAX_VALUE, headingCount = 0, footnoteCount = 0))
        }
        // 2. Huge headingCount -> immediate ProseWireException.
        assertFailsWith<ProseWireException> {
            ProseWireReader.decodeProseDocument(buildRprsHeader(blockCount = 0, headingCount = 100_000_000, footnoteCount = 0))
        }
        // 3. Huge footnoteCount -> immediate ProseWireException.
        assertFailsWith<ProseWireException> {
            ProseWireReader.decodeProseDocument(buildRprsHeader(blockCount = 0, headingCount = 0, footnoteCount = 100_000_000))
        }
        // 4. Huge inlineRunCount inside a Prose block -> immediate ProseWireException.
        val badProse = ArrayList<Byte>().apply {
            addAll(blockHeader(kind = 0, payloadLen = 4))
            putU32(this, 100_000_000)
        }
        assertFailsWith<ProseWireException> {
            ProseWireReader.decodeProseDocument(buildRprsHeader(blockCount = 1, headingCount = 0, footnoteCount = 0, blocksPayload = badProse))
        }
        // 5. Table with 0 columns and 10M rows (zero-byte row DoS vector) -> immediate ProseWireException.
        val badTable = ArrayList<Byte>().apply {
            addAll(blockHeader(kind = 4, payloadLen = 6))
            putU16(this, 0) // colCount = 0
            putU32(this, 10_000_000) // rowCount = 10M
        }
        assertFailsWith<ProseWireException> {
            ProseWireReader.decodeProseDocument(buildRprsHeader(blockCount = 1, headingCount = 0, footnoteCount = 0, blocksPayload = badTable))
        }
        // 6. Malicious RPHL with huge lineCount -> immediate ProseWireException.
        val badRphl = ArrayList<Byte>().apply {
            addAll("RPHL".encodeToByteArray().toList())
            putU16(this, 1); putU16(this, 0)
            putU32(this, 0) // langLen
            putU32(this, Int.MAX_VALUE) // lineCount
        }
        assertFailsWith<ProseWireException> {
            ProseWireReader.decodeHighlightLines(badRphl.toByteArray())
        }
        // 7. Malicious RPMT with huge glyphCount -> immediate ProseWireException.
        val badRpmt = ArrayList<Byte>().apply {
            addAll("RPMT".encodeToByteArray().toList())
            putU16(this, 1); putU16(this, 0)
            putU32(this, 32) // strPoolOff
            putU32(this, 0) // strPoolLen
            putU8(this, 1) // supported
            putU32(this, 0); putU32(this, 0); putU32(this, 0) // width, ascent, descent
            putU16(this, 65535) // glyphCount
            putU8(this, 0) // padding to 32 bytes
        }
        assertFailsWith<ProseWireException> {
            ProseWireReader.decodeMathScene(badRpmt.toByteArray())
        }
    }

    @OptIn(ExperimentalTestApi::class)
    @Test
    fun codeDiffAndInlineMathReceiveFindAndMarkOverlaysAndBudgetsMatch() = runComposeUiTest {
        assertEquals(PROSE_BUDGET_CODE_SLICE_LINES, PROSE_CODE_PIECE_LINES)
        assertEquals(ProseFlags.DEFAULT, proseFlagsFor(streaming = false))
        assertEquals(ProseFlags.DEFAULT or ProseFlags.STREAMING, proseFlagsFor(streaming = true))

        // Full-width / half-width citation pill sizing handles CJK and longer IDs.
        assertEquals(4, displayCharUnits("文档"))
        assertEquals(2, displayCharUnits("🚀"))
        assertTrue(citationPillWidthSp("文档") > citationPillWidthSp("12"))
        assertTrue(citationPillWidthSp("REF-1234") > citationPillWidthSp("1"))

        // applyBlockOverlays fast-path & Find + Marks span merging.
        val base = AnnotatedString("val target = 42")
        val untouched = applyBlockOverlays(base, pieceVisStart = 100, findVisRange = 0..5, markHighlights = emptyList(), colors = riffetLight)
        assertSame(base, untouched.annotated)
        assertEquals(-1, untouched.findLocalOffset)

        val overlaid = applyBlockOverlays(
            base = base,
            pieceVisStart = 10,
            findVisRange = 14..19, // "target"
            markHighlights = listOf(ProseMarkSpan(10, 13, ProseMarkColor.GREEN)),
            colors = riffetLight,
        )
        assertEquals(4, overlaid.findLocalOffset)
        assertTrue(overlaid.annotated.spanStyles.any { it.start == 0 && it.end == 3 && it.item.background == riffetLight.successSoft })
        assertTrue(overlaid.annotated.spanStyles.any { it.start == 4 && it.end == 10 && it.item.background == riffetLight.warningSoft })

        // Verify FindAnchor attaches for matches inside Code, Diff, and Inline Math blocks.
        val md = buildString {
            appendLine("Check formula \$alpha + beta\$ here.")
            appendLine()
            appendLine("```kotlin")
            appendLine("val magicCodeNeedle = 123")
            appendLine("```")
            appendLine()
            appendLine("```diff")
            appendLine("--- a/demo.kt")
            appendLine("+++ b/demo.kt")
            appendLine("@@ -1,2 +1,2 @@")
            appendLine("-val oldDiffVal = 1")
            appendLine("+val newDiffNeedle = 2")
            appendLine("```")
        }
        val doc = assertNotNull(ProseEngine.parse(md))
        val anchor = FindAnchor()
        val marks = listOf(ProseMarkSpan(0, doc.visibleText.length, ProseMarkColor.BLUE))
        val needleState = androidx.compose.runtime.mutableStateOf("")

        setContent {
            RiffetTheme(darkTheme = false) {
                val hl = needleState.value.takeIf { it.isNotEmpty() }?.let { FindHighlight(needle = it, nth = 0) }
                CompositionLocalProvider(
                    LocalFindHighlight provides hl,
                    LocalFindAnchor provides anchor,
                ) {
                    Column(Modifier.verticalScroll(rememberScrollState())) {
                        ProseRichDocument(
                            doc = doc,
                            color = TimelineTheme.colors.fg,
                            style = TimelineTheme.prose.body,
                            codeStyle = TimelineTheme.prose.code,
                            markHighlights = marks,
                        )
                    }
                }
            }
        }
        waitForIdle()
        for (needle in listOf("magiccodeneedle", "newdiffneedle", "alpha")) {
            runOnIdle {
                anchor.place = null
                needleState.value = needle
            }
            waitForIdle()
            assertNotNull(anchor.place, "Expected FindAnchor to attach for needle '$needle'")
        }
    }

    @OptIn(ExperimentalTestApi::class)
    @Test
    fun phase3BlockFlagsSpacingQuoteContinuityAndSoftBreaksWorkInCompose() = runComposeUiTest {
        assertEquals(1 shl 4, BlockFlags.TIGHT_LIST_ITEM)
        assertEquals(1 shl 5, BlockFlags.QUOTE_GROUP_START)
        assertEquals(1 shl 6, BlockFlags.LIST_GROUP_START)
        assertEquals(1 shl 7, BlockFlags.QUOTE_INSIDE_LIST)

        fun block(
            id: Long,
            quoteDepth: Int = 0,
            listDepth: Int = 0,
            marker: ListMarkerKind = ListMarkerKind.None,
            flags: Int = 0,
        ) = DisplayBlock.Prose(
            meta = BlockMeta(
                id = id, hash = id, widthClass = WidthClass.Prose,
                quoteDepth = quoteDepth, listDepth = listDepth,
                listMarkerKind = marker, listOrder = 0, flags = flags,
                srcUtf16Start = 0, srcUtf16End = 0, visUtf16Start = 0, visUtf16End = 0,
            ),
            runs = emptyList(),
        )

        var capturedProse: ProseScale? = null
        val softBreakMd = "Hard wrapped\nparagraph sentence.\n\n100. Wide ordered marker\n\n> Quote para one\n>\n> Quote para two"
        val softDoc = assertNotNull(ProseEngine.parse(softBreakMd))
        val constrainedDoc = assertNotNull(ProseEngine.parse("Constrained measure paragraph."))

        setContent {
            RiffetTheme(darkTheme = false) {
                capturedProse = TimelineTheme.prose
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    ProseRichDocument(
                        doc = softDoc,
                        color = TimelineTheme.colors.fg,
                        style = TimelineTheme.prose.body,
                        codeStyle = TimelineTheme.prose.code,
                    )
                    ProseRichDocument(
                        doc = constrainedDoc,
                        color = TimelineTheme.colors.fg,
                        style = TimelineTheme.prose.body,
                        codeStyle = TimelineTheme.prose.code,
                        constrainProseMeasure = true,
                    )
                }
            }
        }
        waitForIdle()

        // Soft break inside a hard-wrapped paragraph must render as a space, not a newline.
        onNodeWithText("Hard wrapped paragraph sentence.").assertExists()
        onNodeWithText("100.").assertExists()
        onNodeWithText("Constrained measure paragraph.").assertExists()

        val prose = assertNotNull(capturedProse)
        val leadIn = block(1, flags = BlockFlags.TIGHT_SPACING)
        val tightA = block(2, listDepth = 1, marker = ListMarkerKind.Bullet, flags = BlockFlags.TIGHT_LIST_ITEM)
        val tightB = block(3, listDepth = 1, marker = ListMarkerKind.Bullet, flags = BlockFlags.TIGHT_LIST_ITEM)
        val newList = block(4, listDepth = 1, marker = ListMarkerKind.Bullet, flags = BlockFlags.TIGHT_LIST_ITEM or BlockFlags.LIST_GROUP_START)
        val looseA = block(5, listDepth = 1, marker = ListMarkerKind.Bullet)
        val looseB = block(6, listDepth = 1, marker = ListMarkerKind.Bullet)
        val cont = block(7, listDepth = 1, marker = ListMarkerKind.None)
        val nested = block(8, listDepth = 2, marker = ListMarkerKind.Bullet)

        assertEquals(prose.item * 2, proseGapBetween(leadIn, tightA, prose))
        assertEquals(prose.item * 2, proseGapBetween(tightA, tightB, prose))
        assertEquals(prose.paragraph, proseGapBetween(tightB, newList, prose))
        assertEquals(prose.paragraph, proseGapBetween(looseA, looseB, prose))
        assertEquals(prose.itemBlock, proseGapBetween(looseA, cont, prose))
        assertEquals(prose.nestedList, proseGapBetween(looseA, nested, prose))

        val q1 = block(10, quoteDepth = 1, flags = BlockFlags.QUOTE_GROUP_START)
        val q2 = block(11, quoteDepth = 2)
        val q3 = block(12, quoteDepth = 1, flags = BlockFlags.QUOTE_GROUP_START)
        assertEquals(1, proseContinuedQuoteDepth(q1, q2))
        assertEquals(0, proseContinuedQuoteDepth(q2, q3))
        assertEquals(prose.paragraph, proseGapBetween(q2, q3, prose))

        val qInList1 = block(20, quoteDepth = 1, listDepth = 1, marker = ListMarkerKind.Bullet, flags = BlockFlags.QUOTE_INSIDE_LIST)
        val qInList2 = block(21, quoteDepth = 1, listDepth = 1, marker = ListMarkerKind.None, flags = BlockFlags.QUOTE_INSIDE_LIST)
        val qInListNext = block(22, quoteDepth = 1, listDepth = 1, marker = ListMarkerKind.Bullet, flags = BlockFlags.QUOTE_INSIDE_LIST)
        assertEquals(1, proseContinuedQuoteDepth(qInList1, qInList2))
        assertEquals(0, proseContinuedQuoteDepth(qInList2, qInListNext))
    }
}
