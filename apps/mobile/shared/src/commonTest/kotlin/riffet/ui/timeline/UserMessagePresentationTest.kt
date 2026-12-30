package riffet.ui.timeline

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class UserMessagePresentationTest {
    @Test
    fun splitLeadingQuotesExtractsSingleAndMultipleBlocks() {
        val single = "> quoted line 1\n> quoted line 2\n\nPlease explain this."
        val (quotes, body) = splitLeadingQuotes(single)
        assertEquals(listOf("quoted line 1\nquoted line 2"), quotes)
        assertEquals("Please explain this.", body)

        val multiple = "> first quote\n>\n> continued\n\n> second quote\n\nCompare both."
        val (multiQuotes, multiBody) = splitLeadingQuotes(multiple)
        assertEquals(listOf("first quote\n\ncontinued", "second quote"), multiQuotes)
        assertEquals("Compare both.", multiBody)
    }

    @Test
    fun splitLeadingQuotesHandlesCrlfAndPreservesQuoteOnlyMessages() {
        val crlf = "> line a\r\n> line b\r\n\r\nBody text"
        val (quotes, body) = splitLeadingQuotes(crlf)
        assertEquals(listOf("line a\nline b"), quotes)
        assertEquals("Body text", body)

        val quoteOnly = "> only a quote\n> nothing after"
        assertEquals(emptyList<String>() to quoteOnly, splitLeadingQuotes(quoteOnly))

        val quoteWithBlankTail = "> only a quote\n\n   "
        assertEquals(emptyList<String>() to quoteWithBlankTail, splitLeadingQuotes(quoteWithBlankTail))

        val midQuote = "Intro\n> quoted later"
        assertEquals(emptyList<String>() to midQuote, splitLeadingQuotes(midQuote))

        val noSpaceAfterGt = ">not-a-quote\n\nBody"
        assertEquals(emptyList<String>() to noSpaceAfterGt, splitLeadingQuotes(noSpaceAfterGt))
    }

    @Test
    fun quoteLabelSkipsCodeFencesAndBlankLines() {
        assertEquals("val x = 1", quoteLabel("```kotlin\nval x = 1\n```"))
        assertEquals("actual summary", quoteLabel("\n  ~~~md  \n\n  actual summary  \nnext line"))
        assertEquals("```", quoteLabel("  ```  "))
    }

    @Test
    fun splitFilenameForDisplayPreservesExtensionAndHandlesEdgeCases() {
        assertEquals("architecture-design-v2" to ".pdf", splitFilenameForDisplay("architecture-design-v2.pdf"))
        assertEquals("report" to ".xlsx", splitFilenameForDisplay("docs/spec/report.xlsx"))
        assertEquals("archive.tar" to ".gz", splitFilenameForDisplay("C:\\tmp\\archive.tar.gz"))
        assertEquals(".gitignore" to "", splitFilenameForDisplay(".gitignore"))
        assertEquals("Makefile" to "", splitFilenameForDisplay("Makefile"))
        assertEquals("trailing." to "", splitFilenameForDisplay("trailing."))
        assertEquals("foo.veryverylongext" to "", splitFilenameForDisplay("foo.veryverylongext"))
    }

    @Test
    fun classifyFileCategoryCoversAllEightCategories() {
        assertEquals(FileCategory.PDF, classifyFileCategory("spec.pdf"))
        assertEquals(FileCategory.PDF, classifyFileCategory("unnamed", "application/pdf"))
        assertEquals(FileCategory.DOC, classifyFileCategory("README.md"))
        assertEquals(FileCategory.DOC, classifyFileCategory("notes.docx"))
        assertEquals(FileCategory.DOC, classifyFileCategory("plain", "text/plain; charset=utf-8"))
        assertEquals(FileCategory.CODE, classifyFileCategory("UserRow.kt"))
        assertEquals(FileCategory.CODE, classifyFileCategory("payload", "application/json"))
        assertEquals(FileCategory.SHEET, classifyFileCategory("metrics.csv"))
        assertEquals(FileCategory.SHEET, classifyFileCategory("budget.xlsx"))
        assertEquals(FileCategory.ARCHIVE, classifyFileCategory("bundle.tar.gz"))
        assertEquals(FileCategory.ARCHIVE, classifyFileCategory("backup", "application/zip"))
        assertEquals(FileCategory.AUDIO, classifyFileCategory("voice.m4a"))
        assertEquals(FileCategory.AUDIO, classifyFileCategory("clip", "audio/mpeg"))
        assertEquals(FileCategory.VIDEO, classifyFileCategory("demo.mp4"))
        assertEquals(FileCategory.VIDEO, classifyFileCategory("recording", "video/webm"))
        assertEquals(FileCategory.GENERIC, classifyFileCategory("firmware.bin", "application/octet-stream"))
    }

    @Test
    fun splitBreakableHelpersPreserveVerbatimText() {
        val url = "https://example.com/api/v2/items?sort=asc&limit=50#top-1_a"
        val urlSegments = splitBreakableUrl(url)
        assertEquals(url, urlSegments.joinToString(""))
        assertTrue(urlSegments.first().startsWith("https://"), "Scheme separator :// should stay intact")
        assertTrue(urlSegments.size > 4)

        val token = "apps/mobile/shared/UserMessagePresentation.kt"
        val tokenSegments = splitBreakableToken(token)
        assertEquals(token, tokenSegments.joinToString(""))
        assertEquals(listOf("apps/", "mobile/", "shared/", "UserMessagePresentation.", "kt"), tokenSegments)
    }

    @Test
    fun classifyUserLinkRecognisesKnownSourcesAndLongUrls() {
        val larkCases = listOf(
            "https://acme.feishu.cn/docx/AbCdEf1234567890" to LinkSourceKind.LARK_DOC,
            "https://acme.larkoffice.com/wiki/WikToken987654" to LinkSourceKind.LARK_WIKI,
            "https://acme.larksuite.com/sheets/ShtToken112233" to LinkSourceKind.LARK_SHEET,
            "https://acme.feishu.cn/base/BasToken445566" to LinkSourceKind.LARK_BASE,
            "https://acme.feishu.cn/board/BrdToken778899" to LinkSourceKind.LARK_BOARD,
            "https://acme.feishu.cn/slides/SldToken001122" to LinkSourceKind.LARK_SLIDES,
            "https://acme.feishu.cn/minutes/MinToken334455" to LinkSourceKind.LARK_MINUTES,
            "https://acme.feishu.cn/drive/folder/DrvToken667788" to LinkSourceKind.LARK_DRIVE,
        )
        for ((url, expectedKind) in larkCases) {
            val result = classifyUserLink(url, url)
            assertEquals(LinkPresentationMode.PILL, result.mode, "Expected pill for $url")
            assertEquals(expectedKind, result.kind, "Unexpected kind for $url")
            assertTrue(result.detail.startsWith("…") && result.detail.length == 7)
        }

        assertEquals(
            LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.GITHUB_PR, "acme/riffet#412"),
            classifyUserLink("https://github.com/acme/riffet/pull/412"),
        )
        assertEquals(
            LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.GITHUB_ISSUE, "acme/riffet#99"),
            classifyUserLink("https://github.com/acme/riffet/issues/99"),
        )
        assertEquals(
            LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.GITHUB_COMMIT, "acme/riffet@abcdef1"),
            classifyUserLink("https://github.com/acme/riffet/commit/abcdef1234567890"),
        )
        val ghDeep = classifyUserLink("https://github.com/acme/riffet/blob/main/apps/mobile/shared/MessageRows.kt")
        assertEquals(LinkPresentationMode.PILL, ghDeep.mode)
        assertEquals(LinkSourceKind.GITHUB_REPO, ghDeep.kind)
        assertTrue(ghDeep.detail.startsWith("acme/riffet/"))

        assertEquals(
            LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.LINEAR, "RIF-128"),
            classifyUserLink("https://linear.app/riffet/issue/RIF-128/user-bubble-polish"),
        )
        assertEquals(
            LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.FIGMA, "Mobile Composer Spec"),
            classifyUserLink("https://www.figma.com/design/abc123/Mobile-Composer-Spec"),
        )
        assertEquals(
            LinkPresentation(LinkPresentationMode.PILL, LinkSourceKind.NOTION, "Release Checklist"),
            classifyUserLink("https://www.notion.so/acme/Release-Checklist-0123456789abcdef0123456789abcdef"),
        )

        val shortUrl = "https://example.com/docs/intro"
        assertEquals(
            LinkPresentation(LinkPresentationMode.INLINE, LinkSourceKind.WEB, shortUrl),
            classifyUserLink(shortUrl),
        )

        val longUrl = "https://docs.example.com/reference/v2/streaming/sessions/events/cursor?from=100&to=200&token=very-long-opaque-value"
        assertTrue(longUrl.length > LONG_URL_PILL_THRESHOLD)
        val longResult = classifyUserLink(longUrl)
        assertEquals(LinkPresentationMode.PILL, longResult.mode)
        assertEquals(LinkSourceKind.WEB, longResult.kind)
        assertTrue(longResult.detail.startsWith("docs.example.com/reference/…"))
        assertTrue(longResult.detail.length < longUrl.length)
    }

    @Test
    fun buildUserMessageTextPreservesHrefAndMapsFindHighlightAcrossPills() {
        val listener = LinkInteractionListener { }
        val larkUrl = "https://acme.feishu.cn/docx/AbCdEf1234567890"
        val shortUrl = "https://example.com/a"
        val source = "参考 $larkUrl 和 $shortUrl，绘制架构图"

        val formatted = buildUserMessageText(
            text = source,
            highlight = FindHighlight(needle = "绘制", nth = 0),
            mark = Color.Yellow,
            linkColor = Color.Blue,
            pillBg = Color.LightGray,
            linkListener = listener,
            larkSourceLabel = { "飞书文档" },
        )

        val rendered = formatted.text.text
        assertTrue(rendered.contains("飞书文档 · …567890"))
        assertTrue(rendered.contains(shortUrl))
        assertFalse(rendered.contains('\u200B'), "Must never inject U+200B into rendered text")

        val links = formatted.text.getLinkAnnotations(0, rendered.length)
        assertEquals(2, links.size)
        assertEquals(larkUrl, (links[0].item as LinkAnnotation.Url).url)
        assertEquals(shortUrl, (links[1].item as LinkAnnotation.Url).url)

        val marked = formatted.markedOffset
        assertNotNull(marked)
        assertEquals("绘制", rendered.substring(marked, marked + 2))

        // Searching inside a shortened L2 URL still locates and highlights the pill.
        val insidePill = buildUserMessageText(
            text = source,
            highlight = FindHighlight(needle = "abcdef", nth = 0),
            mark = Color.Yellow,
            linkColor = Color.Blue,
            pillBg = Color.LightGray,
            linkListener = listener,
            larkSourceLabel = { "飞书文档" },
        )
        assertNotNull(insidePill.markedOffset)
        assertEquals(3, insidePill.markedOffset)

        val noMatch = buildUserMessageText(
            text = source,
            highlight = FindHighlight(needle = "nonexistent", nth = 0),
            mark = Color.Yellow,
            linkColor = Color.Blue,
            pillBg = Color.LightGray,
            linkListener = listener,
        )
        assertNull(noMatch.markedOffset)
    }
}
