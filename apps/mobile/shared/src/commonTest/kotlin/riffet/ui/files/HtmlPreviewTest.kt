package riffet.ui.files

import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.test.runTest
import riffet.ui.platform.CacheRegistry
import riffet.ui.preview.PreviewDocument
import riffet.ui.preview.PreviewRenderer
import riffet.ui.preview.htmlPreviewDocument
import riffet.ui.timeline.RendererShells

class HtmlPreviewTest {
    @Test
    fun interactivePagesHaveAnOpaqueSandboxAndNoApplicationAccess() {
        val html = (htmlPreviewDocument("<button onclick=\"this.textContent='done'\">Choose</button>", interactive = true) as PreviewDocument.Inline).html
        assertTrue(html.contains("sandbox=\"allow-scripts\""))
        assertFalse(html.contains("allow-same-origin"))
        assertTrue(html.contains("connect-src 'none'"))
        assertTrue(html.contains("form-action 'none'"))
        assertTrue(html.contains("frame-src 'none'"))
        assertTrue(html.contains("frame-src 'self'"))
        val static = (htmlPreviewDocument("<script>bad()</script>", interactive = false) as PreviewDocument.Inline).html
        assertTrue(static.contains("script-src 'none'"))
        assertFalse(static.contains("allow-scripts"))
    }

    @Test
    fun anUntrustedDocumentCannotEscapeTheFrameAttributeOrPrecedeThePolicy() {
        val source = "\" onload=\"bad()\"><script>bad()</script>&"
        val html = (htmlPreviewDocument(source, interactive = true) as PreviewDocument.Inline).html
        assertFalse(html.contains(source))
        assertTrue(html.indexOf("Content-Security-Policy") < html.indexOf("&lt;script&gt;bad()"))
        assertTrue(html.contains("&amp;"))
    }

    @Test
    fun generatedPreviewsKeepNetworkDisabledWhileAllowingEmbeddedAssetsAndWorkers() {
        val html = (htmlPreviewDocument("<script>render()</script>", interactive = true, generated = true) as PreviewDocument.Generated).prefix.decodeToString()
        assertTrue(html.contains("sandbox=\"allow-scripts\""))
        assertTrue(html.contains("worker-src blob:"))
        assertTrue(html.contains("media-src data: blob:"))
        assertTrue(html.contains("connect-src 'none'"))
        assertFalse(html.contains("allow-same-origin"))
        assertFalse(html.contains("https://"))
        assertFalse(html.contains("'unsafe-eval'"))
    }

    @Test
    fun sharedRendererPreservesTheSandboxedDocumentAndEachBlocksSource() {
        val script = "<script>render('图 & \"😀\"')</script></iframe>"
        val renderer = PreviewRenderer(script)
        for (source in listOf("<script>location.hash='#a&b'</script>", "\" onload=\"bad()>")) {
            val split = htmlPreviewDocument(source, true, generated = true, renderer = renderer) as PreviewDocument.Generated
            val whole = htmlPreviewDocument(source + script, true, generated = true) as PreviewDocument.Generated
            assertSame(renderer, split.renderer)
            assertContentEquals(whole.prefix, split.prefix + checkNotNull(split.renderer).bytes)
        }
    }

    @Test
    fun diagramCodeAndRendererRemainInsideTheOpaqueFrame() {
        val source = "</script><script>bad()</script>"
        val script = "<script>renderer()</script>"
        val renderer = PreviewRenderer(script)
        val diagram = htmlPreviewDocument(source, true, generated = true, renderer = renderer, diagramSource = source)
            as PreviewDocument.Generated
        val page = (diagram.prefix + renderer.bytes).decodeToString()
        val outside = page.substringBefore("srcdoc=\"")
        assertTrue(outside.contains("sandbox=\"allow-scripts\""))
        assertTrue(outside.contains("connect-src 'none'"))
        assertFalse(outside.contains("allow-same-origin"))
        assertFalse(outside.contains("bad()"))
        assertFalse(outside.contains("renderer()"))
        assertFalse(page.contains(source))
        assertFalse(page.contains(script))
        assertTrue(page.contains("&lt;script&gt;renderer()&lt;/script&gt;"))
    }

    @Test
    fun rendererRequestsShareOnlyWithinOneInstallationAndCacheGeneration() = runTest {
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<String>()
        val first = async {
            RendererShells.get("first", "/mermaid") {
                started.complete(Unit)
                release.await()
            }
        }
        started.await()
        val reader = async(start = CoroutineStart.UNDISPATCHED) {
            RendererShells.get("first", "/mermaid") { error("duplicate fetch") }
        }
        first.cancelAndJoin()
        val cache = CacheRegistry.snapshot().single { it.name == "renderer-pages" }
        cache.clear()
        try {
            val fresh = RendererShells.get("first", "/mermaid") { "fresh" }
            val other = RendererShells.get("second", "/mermaid") { "other" }
            release.complete("retired")
            assertContentEquals(PreviewRenderer("retired").bytes, reader.await().bytes)
            assertSame(fresh, RendererShells.get("first", "/mermaid") { error("lost fresh page") })
            assertContentEquals(PreviewRenderer("other").bytes, other.bytes)
            assertEquals((fresh.bytes.size + other.bytes.size).toLong(), cache.sizeBytes())
        } finally {
            release.complete("retired")
            cache.clear()
        }
    }

    @Test
    fun aSitePageMapsToAProjectPathInsideTheEntryFolder() {
        assertEquals("tmp/games/a b/c.html", sitePagePath("tmp/games/index.html", "http://h:1/p/api/file-sites/tok/a%20b/c.html?x=1"))
        assertEquals("/tmp/x/sub/index.html", sitePagePath("/tmp/x/index.html", "http://h/api/file-sites/tok/sub/"))
        assertEquals("index.html", sitePagePath("index.html", "http://h/api/file-sites/tok/"))
        assertEquals(null, sitePagePath("a/index.html", "http://h/api/file-sites/tok/%2E%2E/x.html"))
        assertEquals(null, sitePagePath("a/index.html", "http://h/other/tok/x.html"))
    }
}

class HtmlSiteRoutingTest {
    @Test
    fun completeHtmlDocumentsUseSitePreviewButExplicitArtifactsStayRendered() {
        assertTrue(htmlDocumentUsesSitePreview("/mnt/data/design/page.html", visualization = false))
        assertTrue(htmlDocumentUsesSitePreview("/workspace/index.htm", visualization = false))
        assertFalse(htmlDocumentUsesSitePreview("/mnt/data/design/page.html", visualization = true))
        assertFalse(htmlDocumentUsesSitePreview("/workspace/readme.md", visualization = false))
    }
}
