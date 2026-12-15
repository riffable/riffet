package riffet.prose

/**
 * Zero-copy Little-Endian binary wire decoders for `riffet-prose`:
 * - `RPRS` v1 ([decodeProseDocument])
 * - `RPHL` v1 ([decodeHighlightLines])
 * - `RPMT` v1 ([decodeMathScene])
 *
 * Byte layout matches `crates/riffet-prose/src/ir.rs` & `wire.rs` and
 * `packages/timeline/src/prose/wire.ts` byte-for-byte.
 */
object ProseWireReader {
    private const val RPRS_HEADER_BYTES = 52
    private const val RPHL_HEADER_BYTES = 16
    private const val RPMT_HEADER_BYTES = 16
    private const val DISPLAY_BLOCK_HEADER_BYTES = 48
    private const val HEADING_ENTRY_MIN_BYTES = 40
    private const val FOOTNOTE_DEF_MIN_BYTES = 20
    private const val HIGHLIGHT_LINE_MIN_BYTES = 2
    private const val HIGHLIGHT_TOKEN_MIN_BYTES = 3
    private const val MATH_GLYPH_MIN_BYTES = 21
    private const val MATH_RULE_MIN_BYTES = 16
    private const val MATH_PATH_MIN_BYTES = 6
    private const val MATH_POINT_MIN_BYTES = 8
    private const val INLINE_RUN_MIN_BYTES = 26
    private const val DIFF_LINE_MIN_BYTES = 19
    private const val WORD_SPAN_MIN_BYTES = 4
    private const val TABLE_COL_MIN_BYTES = 4
    private const val TABLE_CELL_MIN_BYTES = 5
    private const val TAB_ITEM_MIN_BYTES = 12
    private const val METRIC_ITEM_MIN_BYTES = 25
    private const val STEP_ITEM_MIN_BYTES = 13
    private const val FOOTNOTE_ITEM_MIN_BYTES = 16
    private const val WIRE_VERSION_V1 = 1
    private const val MAX_BLOCK_NESTING_DEPTH = 32

    /** Decodes an `RPRS` v1 binary buffer into a typed [ProseDocument]. */
    fun decodeProseDocument(buf: ByteArray): ProseDocument {
        if (buf.size < RPRS_HEADER_BYTES) {
            throw ProseWireException("RPRS buffer too short (${buf.size} < $RPRS_HEADER_BYTES)")
        }
        checkMagic(buf, 0x52, 0x50, 0x52, 0x53, "RPRS")

        val version = readU16LE(buf, 4)
        if (version != WIRE_VERSION_V1) {
            throw ProseWireException("Unsupported RPRS version: $version")
        }
        val flags = readU16LE(buf, 6)
        val settledPrefixBlocks = readU32Checked(buf, 8, "settledPrefixBlocks")
        val blockCount = readU32Checked(buf, 12, "blockCount")
        val headingCount = readU32Checked(buf, 16, "headingCount")
        val footnoteCount = readU32Checked(buf, 20, "footnoteCount")
        val visibleTextOff = readU32LongLE(buf, 24)
        val visibleTextLen = readU32LongLE(buf, 28)
        val blocksOff = readU32Checked(buf, 32, "blocksOff")
        val headingsOff = readU32Checked(buf, 36, "headingsOff")
        val footnotesOff = readU32Checked(buf, 40, "footnotesOff")
        val strPoolOff = readU32Checked(buf, 44, "strPoolOff")
        val strPoolLen = readU32Checked(buf, 48, "strPoolLen")

        val sizeLong = buf.size.toLong()
        if (strPoolOff.toLong() > sizeLong || strPoolOff.toLong() + strPoolLen.toLong() > sizeLong) {
            throw ProseWireException("RPRS strPool out of bounds: off=$strPoolOff, len=$strPoolLen, size=${buf.size}")
        }
        if (blocksOff > buf.size || headingsOff > buf.size || footnotesOff > buf.size) {
            throw ProseWireException("RPRS section offset out of bounds")
        }

        val visibleText = if (visibleTextLen == 0L) {
            ""
        } else {
            val visEnd = visibleTextOff + visibleTextLen
            when {
                visibleTextOff >= RPRS_HEADER_BYTES.toLong() && visEnd <= blocksOff.toLong() ->
                    buf.decodeToString(visibleTextOff.toInt(), visEnd.toInt())
                visEnd <= strPoolLen.toLong() -> {
                    val start = strPoolOff + visibleTextOff.toInt()
                    buf.decodeToString(start, start + visibleTextLen.toInt())
                }
                visibleTextOff >= RPRS_HEADER_BYTES.toLong() && visEnd <= sizeLong ->
                    buf.decodeToString(visibleTextOff.toInt(), visEnd.toInt())
                else ->
                    throw ProseWireException("RPRS visibleText out of bounds: off=$visibleTextOff, len=$visibleTextLen")
            }
        }

        val blocksLimit = if (headingsOff >= blocksOff) headingsOff else buf.size
        val blocksCursor = WireCursor(buf, blocksOff, blocksLimit, strPoolOff, strPoolLen)
        val blocks = readDisplayBlocks(buf, blocksCursor, blockCount, 0)

        val headingsLimit = if (footnotesOff >= headingsOff) footnotesOff else buf.size
        val headingsCursor = WireCursor(buf, headingsOff, headingsLimit, strPoolOff, strPoolLen)
        val headings = ArrayList<HeadingEntry>(headingsCursor.clampedCapacity(headingCount, HEADING_ENTRY_MIN_BYTES))
        for (i in 0 until headingCount) {
            val level = headingsCursor.u8()
            headingsCursor.skip(3) // pad[3]
            val ordinal = headingsCursor.u32()
            val blockId = headingsCursor.u64()
            val visUtf16 = headingsCursor.u32()
            val srcUtf16 = headingsCursor.u32()
            val title = headingsCursor.strRef()
            val slug = headingsCursor.strRef()
            headings.add(HeadingEntry(level, ordinal, blockId, visUtf16, srcUtf16, title, slug))
        }

        val footnotesLimit = if (strPoolOff >= footnotesOff) strPoolOff else buf.size
        val footnotesCursor = WireCursor(buf, footnotesOff, footnotesLimit, strPoolOff, strPoolLen)
        val footnotes = ArrayList<FootnoteDef>(footnotesCursor.clampedCapacity(footnoteCount, FOOTNOTE_DEF_MIN_BYTES))
        for (i in 0 until footnoteCount) {
            val index = footnotesCursor.u32()
            val label = footnotesCursor.strRef()
            val text = footnotesCursor.strRef()
            footnotes.add(FootnoteDef(index, label, text))
        }

        return ProseDocument(
            version = version,
            flags = flags,
            settledPrefixBlocks = settledPrefixBlocks,
            visibleText = visibleText,
            blocks = blocks,
            headings = headings,
            footnotes = footnotes,
        )
    }

    /** Decodes an `RPHL` v1 binary buffer into syntax-highlighted lines. */
    fun decodeHighlightLines(buf: ByteArray): HighlightedLines {
        if (buf.size < RPHL_HEADER_BYTES) {
            throw ProseWireException("RPHL buffer too short (${buf.size} < $RPHL_HEADER_BYTES)")
        }
        checkMagic(buf, 0x52, 0x50, 0x48, 0x4C, "RPHL")

        val version = readU16LE(buf, 4)
        if (version != WIRE_VERSION_V1) {
            throw ProseWireException("Unsupported RPHL version: $version")
        }
        val langLen = readU32Checked(buf, 8, "langLen")
        val lineCount = readU32Checked(buf, 12, "lineCount")
        val langEnd = RPHL_HEADER_BYTES.toLong() + langLen.toLong()
        if (langEnd > buf.size.toLong()) {
            throw ProseWireException("RPHL language out of bounds: len=$langLen, size=${buf.size}")
        }

        val language = if (langLen > 0) buf.decodeToString(RPHL_HEADER_BYTES, langEnd.toInt()) else ""
        val cursor = WireCursor(buf, langEnd.toInt(), buf.size, 0, 0)
        val lines = readHighlightLines(cursor, lineCount)
        return HighlightedLines(language = language, lines = lines)
    }

    /** Decodes an `RPMT` v1 binary buffer into an offline vector [MathScene]. */
    fun decodeMathScene(buf: ByteArray): MathScene {
        if (buf.size < RPMT_HEADER_BYTES) {
            throw ProseWireException("RPMT buffer too short (${buf.size} < $RPMT_HEADER_BYTES)")
        }
        checkMagic(buf, 0x52, 0x50, 0x4D, 0x54, "RPMT")

        val version = readU16LE(buf, 4)
        if (version != WIRE_VERSION_V1) {
            throw ProseWireException("Unsupported RPMT version: $version")
        }
        val strPoolOff = readU32Checked(buf, 8, "strPoolOff")
        val strPoolLen = readU32Checked(buf, 12, "strPoolLen")
        if (
            strPoolOff < RPMT_HEADER_BYTES ||
            strPoolOff > buf.size ||
            strPoolOff.toLong() + strPoolLen.toLong() > buf.size.toLong()
        ) {
            throw ProseWireException("RPMT strPool out of bounds: off=$strPoolOff, len=$strPoolLen, size=${buf.size}")
        }

        val cursor = WireCursor(buf, RPMT_HEADER_BYTES, strPoolOff, strPoolOff, strPoolLen)
        return readMathScenePayload(cursor)
    }

    private fun readHighlightLines(c: WireCursor, lineCount: Int): List<List<HighlightToken>> {
        if (lineCount == 0) return emptyList()
        val lines = ArrayList<List<HighlightToken>>(c.clampedCapacity(lineCount, HIGHLIGHT_LINE_MIN_BYTES))
        for (i in 0 until lineCount) {
            val tokCount = c.u16()
            if (tokCount == 0) {
                lines.add(emptyList())
                continue
            }
            val tokens = ArrayList<HighlightToken>(c.clampedCapacity(tokCount, HIGHLIGHT_TOKEN_MIN_BYTES))
            for (j in 0 until tokCount) {
                val byteLen = c.u16()
                val roleStyle = c.u8()
                tokens.add(
                    HighlightToken(
                        byteLen = byteLen,
                        role = SyntaxRole.fromId(roleStyle and 0x1F),
                        italic = (roleStyle and 0x20) != 0,
                    ),
                )
            }
            lines.add(tokens)
        }
        return lines
    }

    private fun readMathScenePayload(c: WireCursor): MathScene {
        val supported = c.u8() != 0
        val width = c.f32()
        val ascent = c.f32()
        val descent = c.f32()

        val glyphCount = c.u16()
        val glyphs = ArrayList<MathGlyph>(c.clampedCapacity(glyphCount, MATH_GLYPH_MIN_BYTES))
        for (i in 0 until glyphCount) {
            val x = c.f32()
            val y = c.f32()
            val scale = c.f32()
            val styleId = c.u8()
            val text = c.strRef()
            glyphs.add(MathGlyph(x, y, scale, MathGlyphStyle.fromId(styleId), text))
        }

        val ruleCount = c.u16()
        val rules = ArrayList<MathRule>(c.clampedCapacity(ruleCount, MATH_RULE_MIN_BYTES))
        for (i in 0 until ruleCount) {
            rules.add(MathRule(c.f32(), c.f32(), c.f32(), c.f32()))
        }

        val pathCount = c.u16()
        val paths = ArrayList<MathPath>(c.clampedCapacity(pathCount, MATH_PATH_MIN_BYTES))
        for (i in 0 until pathCount) {
            val strokeWidth = c.f32()
            val ptCount = c.u16()
            val points = ArrayList<MathPoint>(c.clampedCapacity(ptCount, MATH_POINT_MIN_BYTES))
            for (j in 0 until ptCount) {
                points.add(MathPoint(c.f32(), c.f32()))
            }
            paths.add(MathPath(strokeWidth, points))
        }

        return MathScene(supported, width, ascent, descent, glyphs, rules, paths)
    }

    private fun readInlineRuns(c: WireCursor): List<InlineRun> {
        val count = c.u32Checked("inlineRunCount")
        if (count == 0) return emptyList()
        val runs = ArrayList<InlineRun>(c.clampedCapacity(count, INLINE_RUN_MIN_BYTES))
        for (i in 0 until count) {
            val kind = c.u8()
            val style = c.u8()
            val srcUtf16Start = c.u32()
            val srcUtf16End = c.u32()
            val visUtf16Start = c.u32()
            val visUtf16End = c.u32()
            val text = c.strRef()

            val run: InlineRun = when (kind) {
                0 -> InlineRun.Text(style, srcUtf16Start, srcUtf16End, visUtf16Start, visUtf16End, text)
                1 -> {
                    val hasFile = c.u8() != 0
                    val filePath = c.strRef()
                    val fileLine = c.u32()
                    InlineRun.Code(
                        style = style,
                        srcUtf16Start = srcUtf16Start,
                        srcUtf16End = srcUtf16End,
                        visUtf16Start = visUtf16Start,
                        visUtf16End = visUtf16End,
                        text = text,
                        filePath = if (hasFile) filePath else null,
                        fileLine = fileLine,
                    )
                }
                2 -> {
                    val href = c.strRef()
                    val linkKindId = c.u8()
                    val hasFile = c.u8() != 0
                    val filePath = c.strRef()
                    val fileLine = c.u32()
                    val title = c.strRef()
                    InlineRun.Link(
                        style = style,
                        srcUtf16Start = srcUtf16Start,
                        srcUtf16End = srcUtf16End,
                        visUtf16Start = visUtf16Start,
                        visUtf16End = visUtf16End,
                        text = text,
                        href = href,
                        linkKind = LinkKind.fromId(linkKindId),
                        filePath = if (hasFile) filePath else null,
                        fileLine = fileLine,
                        title = title,
                    )
                }
                3 -> {
                    val tex = c.strRef()
                    val hasScene = c.u8() != 0
                    val scene = if (hasScene) readMathScenePayload(c) else null
                    InlineRun.MathInline(
                        style = style,
                        srcUtf16Start = srcUtf16Start,
                        srcUtf16End = srcUtf16End,
                        visUtf16Start = visUtf16Start,
                        visUtf16End = visUtf16End,
                        text = text,
                        tex = tex,
                        scene = scene,
                    )
                }
                4 -> {
                    val alt = c.strRef()
                    val src = c.strRef()
                    val isLocal = c.u8() != 0
                    val localPath = c.strRef()
                    InlineRun.ImageInline(
                        style = style,
                        srcUtf16Start = srcUtf16Start,
                        srcUtf16End = srcUtf16End,
                        visUtf16Start = visUtf16Start,
                        visUtf16End = visUtf16End,
                        text = text,
                        alt = alt,
                        src = src,
                        isLocal = isLocal,
                        localPath = localPath,
                    )
                }
                5 -> InlineRun.Kbd(style, srcUtf16Start, srcUtf16End, visUtf16Start, visUtf16End, text)
                6 -> InlineRun.Sup(style, srcUtf16Start, srcUtf16End, visUtf16Start, visUtf16End, text)
                7 -> InlineRun.Sub(style, srcUtf16Start, srcUtf16End, visUtf16Start, visUtf16End, text)
                8 -> {
                    val hard = c.u8() != 0
                    InlineRun.Break(style, srcUtf16Start, srcUtf16End, visUtf16Start, visUtf16End, text, hard)
                }
                9 -> {
                    val label = c.strRef()
                    val index = c.u32()
                    InlineRun.FootnoteRef(style, srcUtf16Start, srcUtf16End, visUtf16Start, visUtf16End, text, label, index)
                }
                10 -> {
                    val id = c.strRef()
                    val label = c.strRef()
                    val url = c.strRef()
                    InlineRun.Citation(style, srcUtf16Start, srcUtf16End, visUtf16Start, visUtf16End, text, id, label, url)
                }
                11 -> {
                    val mentionKind = c.u8()
                    val target = c.strRef()
                    InlineRun.Mention(style, srcUtf16Start, srcUtf16End, visUtf16Start, visUtf16End, text, mentionKind, target)
                }
                else -> throw ProseWireException("Unknown InlineRun kind: $kind")
            }
            runs.add(run)
        }
        return runs
    }

    private fun readDisplayBlocks(buf: ByteArray, c: WireCursor, count: Int, depth: Int): List<DisplayBlock> {
        if (depth > MAX_BLOCK_NESTING_DEPTH) {
            throw ProseWireException("DisplayBlock nesting exceeded maximum depth ($MAX_BLOCK_NESTING_DEPTH)")
        }
        if (count == 0) return emptyList()
        val blocks = ArrayList<DisplayBlock>(c.clampedCapacity(count, DISPLAY_BLOCK_HEADER_BYTES))
        for (i in 0 until count) {
            if (c.pos.toLong() + DISPLAY_BLOCK_HEADER_BYTES.toLong() > c.limit.toLong()) {
                throw ProseWireException("Truncated DisplayBlock header at offset ${c.pos}")
            }
            val id = c.u64()
            val hash = c.u64()
            val kind = c.u8()
            val widthClass = WidthClass.fromId(c.u8())
            val quoteDepth = c.u8()
            val listDepth = c.u8()
            val listMarkerKind = ListMarkerKind.fromId(c.u8())
            val flags = c.u8()
            c.skip(2) // reserved: u16
            val listOrder = c.u32()
            val srcUtf16Start = c.u32()
            val srcUtf16End = c.u32()
            val visUtf16Start = c.u32()
            val visUtf16End = c.u32()
            val payloadLen = c.u32Checked("payloadLen")

            val payloadStart = c.pos
            val payloadEndLong = payloadStart.toLong() + payloadLen.toLong()
            if (payloadEndLong > c.limit.toLong()) {
                throw ProseWireException(
                    "DisplayBlock payload out of bounds at offset $payloadStart (len=$payloadLen, limit=${c.limit})",
                )
            }
            val payloadEnd = payloadEndLong.toInt()

            val meta = BlockMeta(
                id = id,
                hash = hash,
                widthClass = widthClass,
                quoteDepth = quoteDepth,
                listDepth = listDepth,
                listMarkerKind = listMarkerKind,
                listOrder = listOrder,
                flags = flags,
                srcUtf16Start = srcUtf16Start,
                srcUtf16End = srcUtf16End,
                visUtf16Start = visUtf16Start,
                visUtf16End = visUtf16End,
            )

            val p = WireCursor(buf, payloadStart, payloadEnd, c.strPoolOff, c.strPoolLen)
            val block: DisplayBlock? = when (kind) {
                0 -> DisplayBlock.Prose(meta, readInlineRuns(p))
                1 -> {
                    val level = p.u8()
                    val ordinal = p.u32()
                    val slug = p.strRef()
                    val runs = readInlineRuns(p)
                    DisplayBlock.Heading(meta, level, ordinal, slug, runs)
                }
                2 -> {
                    val lang = p.strRef()
                    val info = p.strRef()
                    val code = p.strRef()
                    val hasCite = p.u8() != 0
                    val citeStart = p.u32()
                    val citeEnd = p.u32()
                    val citePath = p.strRef()
                    val codeFlags = p.u8()
                    val hlLineCount = p.u32Checked("hlLineCount")
                    val highlightLines = readHighlightLines(p, hlLineCount)
                    DisplayBlock.Code(
                        meta = meta,
                        lang = lang,
                        info = info,
                        code = code,
                        citePath = if (hasCite) citePath else null,
                        citeStart = citeStart,
                        citeEnd = citeEnd,
                        codeFlags = codeFlags,
                        highlightLines = highlightLines,
                    )
                }
                3 -> {
                    val path = p.strRef()
                    val added = p.u32()
                    val removed = p.u32()
                    val lineCount = p.u32Checked("diffLineCount")
                    val lines = ArrayList<ProseDiffLine>(p.clampedCapacity(lineCount, DIFF_LINE_MIN_BYTES))
                    for (l in 0 until lineCount) {
                        val lineKind = ProseDiffLineKind.fromId(p.u8())
                        val oldNo = p.u32()
                        val newNo = p.u32()
                        val text = p.strRef()
                        val spanCount = p.u16()
                        val wordSpans = if (spanCount == 0) {
                            emptyList()
                        } else {
                            ArrayList<WordSpan>(p.clampedCapacity(spanCount, WORD_SPAN_MIN_BYTES)).apply {
                                for (s in 0 until spanCount) add(WordSpan(p.u16(), p.u16()))
                            }
                        }
                        lines.add(ProseDiffLine(lineKind, oldNo, newNo, text, wordSpans))
                    }
                    DisplayBlock.Diff(meta, path, added, removed, lines)
                }
                4 -> {
                    val colCount = p.u16()
                    val rowCount = p.u32Checked("tableRowCount")
                    if (colCount == 0 && rowCount > 0) {
                        throw ProseWireException("Table declares $rowCount rows with 0 columns")
                    }
                    val columns = ArrayList<TableColumnSpec>(p.clampedCapacity(colCount, TABLE_COL_MIN_BYTES))
                    for (col in 0 until colCount) {
                        val align = TableAlign.fromId(p.u8())
                        val isShort = p.u8() != 0
                        val minEmX10 = p.u16()
                        columns.add(TableColumnSpec(align, isShort, minEmX10))
                    }
                    val rowMinBytes = colCount * TABLE_CELL_MIN_BYTES
                    val rows = ArrayList<List<TableCell>>(p.clampedCapacity(rowCount, rowMinBytes))
                    for (r in 0 until rowCount) {
                        val cells = ArrayList<TableCell>(p.clampedCapacity(colCount, TABLE_CELL_MIN_BYTES))
                        for (col in 0 until colCount) {
                            val isShort = p.u8() != 0
                            val runs = readInlineRuns(p)
                            cells.add(TableCell(isShort, runs))
                        }
                        rows.add(cells)
                    }
                    DisplayBlock.Table(meta, columns, rows)
                }
                5 -> {
                    val tex = p.strRef()
                    val hasScene = p.u8() != 0
                    val scene = if (hasScene) readMathScenePayload(p) else null
                    DisplayBlock.MathBlock(meta, tex, scene)
                }
                6 -> {
                    val engine = p.strRef()
                    val source = p.strRef()
                    DisplayBlock.Diagram(meta, engine, source)
                }
                7 -> {
                    val alt = p.strRef()
                    val src = p.strRef()
                    val title = p.strRef()
                    val isLocal = p.u8() != 0
                    val localPath = p.strRef()
                    DisplayBlock.Image(meta, alt, src, title, isLocal, localPath)
                }
                8 -> {
                    val tone = CalloutTone.fromId(p.u8())
                    val title = p.strRef()
                    val childCount = p.u32Checked("calloutChildCount")
                    val children = readDisplayBlocks(buf, p, childCount, depth + 1)
                    DisplayBlock.Callout(meta, tone, title, children)
                }
                9 -> {
                    val openDefault = p.u8() != 0
                    val summary = readInlineRuns(p)
                    val childCount = p.u32Checked("detailsChildCount")
                    val children = readDisplayBlocks(buf, p, childCount, depth + 1)
                    DisplayBlock.Details(meta, openDefault, summary, children)
                }
                10 -> {
                    val tabCount = p.u16()
                    val tabs = ArrayList<TabItem>(p.clampedCapacity(tabCount, TAB_ITEM_MIN_BYTES))
                    for (t in 0 until tabCount) {
                        val label = p.strRef()
                        val childCount = p.u32Checked("tabChildCount")
                        val children = readDisplayBlocks(buf, p, childCount, depth + 1)
                        tabs.add(TabItem(label, children))
                    }
                    DisplayBlock.Tabs(meta, tabs)
                }
                11 -> {
                    val title = p.strRef()
                    val itemCount = p.u16()
                    val items = ArrayList<MetricItem>(p.clampedCapacity(itemCount, METRIC_ITEM_MIN_BYTES))
                    for (m in 0 until itemCount) {
                        val label = p.strRef()
                        val value = p.strRef()
                        val delta = p.strRef()
                        val tone = MetricTone.fromId(p.u8())
                        items.add(MetricItem(label, value, delta, tone))
                    }
                    DisplayBlock.Metrics(meta, title, items)
                }
                12 -> {
                    val itemCount = p.u16()
                    val items = ArrayList<StepItem>(p.clampedCapacity(itemCount, STEP_ITEM_MIN_BYTES))
                    for (s in 0 until itemCount) {
                        val status = StepStatus.fromId(p.u8())
                        val title = p.strRef()
                        val detail = readInlineRuns(p)
                        items.add(StepItem(status, title, detail))
                    }
                    DisplayBlock.Steps(meta, items)
                }
                13 -> {
                    val path = p.strRef()
                    val title = p.strRef()
                    val wide = p.u8() != 0
                    val href = p.strRef()
                    DisplayBlock.Artifact(meta, path, title, wide, href)
                }
                14 -> {
                    val preview = p.strRef()
                    val fullText = p.strRef()
                    val runs = readInlineRuns(p)
                    DisplayBlock.QuoteChip(meta, preview, fullText, runs)
                }
                15 -> DisplayBlock.Rule(meta)
                16 -> {
                    val itemCount = p.u16()
                    val items = ArrayList<FootnoteItem>(p.clampedCapacity(itemCount, FOOTNOTE_ITEM_MIN_BYTES))
                    for (f in 0 until itemCount) {
                        val label = p.strRef()
                        val index = p.u32()
                        val runs = readInlineRuns(p)
                        items.add(FootnoteItem(label, index, runs))
                    }
                    DisplayBlock.FootnoteSection(meta, items)
                }
                else -> {
                    // Forward-compatible skip: advance past unknown block payload via payloadLen.
                    null
                }
            }

            c.pos = payloadEnd
            if (block != null) blocks.add(block)
        }
        return blocks
    }

    private fun checkMagic(buf: ByteArray, m0: Int, m1: Int, m2: Int, m3: Int, label: String) {
        if (
            (buf[0].toInt() and 0xFF) != m0 ||
            (buf[1].toInt() and 0xFF) != m1 ||
            (buf[2].toInt() and 0xFF) != m2 ||
            (buf[3].toInt() and 0xFF) != m3
        ) {
            throw ProseWireException("Invalid $label magic header")
        }
    }

    private fun readU16LE(buf: ByteArray, off: Int): Int =
        (buf[off].toInt() and 0xFF) or ((buf[off + 1].toInt() and 0xFF) shl 8)

    private fun readU32LongLE(buf: ByteArray, off: Int): Long =
        (buf[off].toLong() and 0xFFL) or
            ((buf[off + 1].toLong() and 0xFFL) shl 8) or
            ((buf[off + 2].toLong() and 0xFFL) shl 16) or
            ((buf[off + 3].toLong() and 0xFFL) shl 24)

    private fun readU32Checked(buf: ByteArray, off: Int, field: String): Int {
        val v = readU32LongLE(buf, off)
        if (v > Int.MAX_VALUE.toLong()) {
            throw ProseWireException("Field $field exceeds Int.MAX_VALUE: $v")
        }
        return v.toInt()
    }
}

/** Zero-copy sequential Little-Endian reader over a shared [ByteArray] and its embedded string pool. */
private class WireCursor(
    private val buf: ByteArray,
    var pos: Int,
    val limit: Int,
    val strPoolOff: Int,
    val strPoolLen: Int,
) {
    /** Clamps a declared item count against remaining buffer bytes to prevent OOM on corrupted wire packets. */
    fun clampedCapacity(count: Int, minItemBytes: Int): Int {
        if (count <= 0) return 0
        val remaining = (limit - pos).coerceAtLeast(0)
        val maxByBytes = if (minItemBytes <= 0) remaining else remaining / minItemBytes
        if (count > maxByBytes) {
            throw ProseWireException(
                "Declared item count ($count) exceeds remaining buffer ($remaining bytes, min $minItemBytes B/item)",
            )
        }
        return minOf(count, maxByBytes)
    }

    private fun ensure(bytes: Int) {
        if (bytes < 0 || pos.toLong() + bytes.toLong() > limit.toLong()) {
            throw ProseWireException("Unexpected end of buffer at offset $pos (need $bytes, limit $limit)")
        }
    }

    fun skip(bytes: Int) {
        ensure(bytes)
        pos += bytes
    }

    fun u8(): Int {
        ensure(1)
        val v = buf[pos].toInt() and 0xFF
        pos += 1
        return v
    }

    fun u16(): Int {
        ensure(2)
        val v = (buf[pos].toInt() and 0xFF) or ((buf[pos + 1].toInt() and 0xFF) shl 8)
        pos += 2
        return v
    }

    fun u32(): Int {
        ensure(4)
        val v = (buf[pos].toInt() and 0xFF) or
            ((buf[pos + 1].toInt() and 0xFF) shl 8) or
            ((buf[pos + 2].toInt() and 0xFF) shl 16) or
            ((buf[pos + 3].toInt() and 0xFF) shl 24)
        pos += 4
        return v
    }

    fun u32Checked(field: String): Int {
        val raw = u32().toLong() and 0xFFFF_FFFFL
        if (raw > Int.MAX_VALUE.toLong()) {
            throw ProseWireException("Field $field exceeds Int.MAX_VALUE: $raw")
        }
        return raw.toInt()
    }

    fun u64(): Long {
        ensure(8)
        val lo = (buf[pos].toLong() and 0xFFL) or
            ((buf[pos + 1].toLong() and 0xFFL) shl 8) or
            ((buf[pos + 2].toLong() and 0xFFL) shl 16) or
            ((buf[pos + 3].toLong() and 0xFFL) shl 24)
        val hi = (buf[pos + 4].toLong() and 0xFFL) or
            ((buf[pos + 5].toLong() and 0xFFL) shl 8) or
            ((buf[pos + 6].toLong() and 0xFFL) shl 16) or
            ((buf[pos + 7].toLong() and 0xFFL) shl 24)
        pos += 8
        return lo or (hi shl 32)
    }

    fun f32(): Float = Float.fromBits(u32())

    fun strRef(): String {
        val off = u32().toLong() and 0xFFFF_FFFFL
        val len = u32().toLong() and 0xFFFF_FFFFL
        if (len == 0L) return ""
        if (off + len > strPoolLen.toLong()) {
            throw ProseWireException("StrRef out of bounds: off=$off, len=$len, pool=$strPoolLen")
        }
        val start = strPoolOff + off.toInt()
        return buf.decodeToString(start, start + len.toInt())
    }
}
