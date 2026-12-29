package riffet.ui.files

import riffet.ui.preview.PlatformHtmlPreview
import riffet.ui.preview.PreviewDocument
import riffet.ui.preview.PlatformSitePreview
import riffet.ui.preview.htmlPreviewDocument
import riffet.ui.preview.isVideoPreview
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.jetbrains.compose.resources.getString
import org.jetbrains.compose.resources.stringResource
import riffet_mobile.shared.generated.resources.*
import riffet.shared.RiffetApi
import riffet.ui.settings.SettingsButton
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.settings.SettingsMessageBanner
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.design.Spinner
import riffet.shared.visualization
import riffet.shared.renderedPreview
import riffet.shared.fileSiteUrl
import riffet.ui.preview.previewColorHex

internal fun isHtmlPreviewPath(path: String): Boolean =
    path.substringAfterLast('.').lowercase() in setOf("html", "htm")

/**
 * Complete HTML documents open through the authenticated site preview (the same route web uses),
 * which streams the file and its folder and keeps the page's own scripts. Explicit visualization
 * artifacts ([visualization] = true, opened from a `riffet-visualize:` reference) stay on the
 * sandboxed rendered-preview pipeline with its smaller size budget.
 */
internal fun htmlDocumentUsesSitePreview(path: String, visualization: Boolean): Boolean =
    !visualization && isHtmlPreviewPath(path)

/** The existing authenticated transport fetches the page; no credential reaches the WebView. */
@Composable
internal fun HtmlFilePreview(
    api: RiffetApi,
    projectId: String,
    path: String,
    interactive: Boolean,
    modifier: Modifier,
    generated: Boolean = false,
    media: Boolean = false,
    version: String? = null,
) {
    val designMetrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val pageBg = LocalRiffetSurfaces.current.page
    // The video player has its own black canvas. Changing the app palette must not restart playback.
    val documentColors = if (media && isVideoPreview(path)) null else colors
    val scheme = if (colors.bg.luminance() < 0.5f) "dark" else "light"
    var html by remember(api, projectId, path, documentColors, interactive, generated, media, version) { mutableStateOf<PreviewDocument?>(null) }
    var failure by remember(api, projectId, path, documentColors, interactive, generated, media, version) { mutableStateOf<String?>(null) }
    var retry by remember { mutableStateOf(0) }
    LaunchedEffect(api, projectId, path, documentColors, interactive, generated, media, version, retry) {
        html = null
        failure = null
        try {
            html = if (media) {
                PreviewDocument.Media(api, projectId, path, previewColorHex(colors.bg))
            } else {
                val source = if (generated) api.renderedPreview(projectId, path, scheme, previewColorHex(colors.fg),
                    previewColorHex(colors.bg), previewColorHex(colors.line), previewColorHex(colors.accent))
                else api.visualization(projectId, path, scheme)
                withContext(Dispatchers.Default) { htmlPreviewDocument(source, interactive || generated, generated) }
            }
        }
        catch (cancellation: CancellationException) { throw cancellation }
        catch (error: Throwable) { failure = error.message ?: getString(Res.string.files_html_read_failed) }
    }
    val error = failure
    val content = html
    when {
        error != null -> Column(modifier.padding(designMetrics.rowPadding), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            SettingsMessageBanner(error, SettingsNoticeKind.ERROR)
            SettingsButton(stringResource(Res.string.files_retry), onClick = { retry++ })
        }
        content != null -> Box(modifier.background(pageBg)) {
            PlatformHtmlPreview(content, Modifier.fillMaxSize(), onError = { failure = it })
        }
        else -> Box(modifier.background(pageBg), contentAlignment = Alignment.Center) { Spinner(size = 20.dp) }
    }
}

/** The path segment after the token of `/api/file-sites/<token>/…`, wherever the server's base path puts it. */
private val sitePage = Regex("/api/file-sites/[^/]+/([^?#]*)")

/**
 * The project path of the page a site's main frame shows, for a site opened from [entry]; the
 * server resolves a folder to its index.html the same way. Mirrors `sitePagePath` on the Web.
 */
internal fun sitePagePath(entry: String, url: String): String? {
    val raw = sitePage.find(url)?.groupValues?.get(1) ?: return null
    val parts = raw.split('/').map { segment -> percentDecode(segment)?.takeIf { it != "." && it != ".." && '/' !in it && '\\' !in it } }
    if (parts.any { it == null }) return null
    var relative = parts.joinToString("/")
    if (relative.isEmpty() || relative.endsWith("/")) relative += "index.html"
    val slash = entry.lastIndexOf('/')
    return if (slash < 0) relative else entry.substring(0, slash) + "/" + relative
}

private fun percentDecode(segment: String): String? {
    if ('%' !in segment) return segment
    val bytes = ArrayList<Byte>()
    var i = 0
    while (i < segment.length) {
        val c = segment[i]
        if (c == '%') {
            val code = segment.substring(i + 1, minOf(i + 3, segment.length)).takeIf { it.length == 2 }?.toIntOrNull(16) ?: return null
            bytes.add(code.toByte())
            i += 3
        } else {
            bytes.addAll(c.toString().encodeToByteArray().toList())
            i++
        }
    }
    return runCatching { bytes.toByteArray().decodeToString(throwOnInvalidSequence = true) }.getOrNull()
}

private class SiteLoad(val page: String, val count: Int)

private class SiteState(var showing: String, var renewed: String? = null, var version: String?)

/**
 * A project HTML file served with its folder as the site, so links, styles and scripts resolve as
 * in a browser. The authenticated request only mints the address; the WebView never holds the
 * device credential. [onPage] reports the project path of the page shown; the page reloads when
 * [version] changes, and re-mints once when its token has expired.
 */
@Composable
internal fun HtmlSitePreview(api: RiffetApi, projectId: String, entry: String, version: String?, onPage: (String) -> Unit, modifier: Modifier) {
    val designMetrics = LocalInterfaceStyle.current.metrics
    val pageBg = LocalRiffetSurfaces.current.page
    val readFailed = stringResource(Res.string.files_html_read_failed)
    val state = remember(api, projectId, entry) { SiteState(entry, version = version) }
    var load by remember(api, projectId, entry) { mutableStateOf(SiteLoad(entry, 0)) }
    var url by remember(api, projectId, entry) { mutableStateOf<String?>(null) }
    var failure by remember(api, projectId, entry) { mutableStateOf<String?>(null) }
    var pageReady by remember(api, projectId, entry, load) { mutableStateOf(false) }
    LaunchedEffect(version) {
        if (state.version == version) return@LaunchedEffect
        state.version = version
        load = SiteLoad(state.showing, load.count + 1)
    }
    LaunchedEffect(api, projectId, load) {
        failure = null
        // Cleared first: a token minted within the same hour is the same address, which the WebView would not load again.
        url = null
        // The site stays rooted at the folder of [entry]; another page is reopened inside it, keeping its `../` links.
        val folder = entry.substringBeforeLast('/', "")
        val relative = when {
            load.page == entry -> null
            folder.isEmpty() -> load.page
            else -> load.page.removePrefix("$folder/").takeIf { it != load.page }
        }
        try { url = api.fileSiteUrl(projectId, entry, relative) }
        catch (cancellation: CancellationException) { throw cancellation }
        catch (error: Throwable) { failure = error.message ?: getString(Res.string.files_html_read_failed) }
    }
    val error = failure
    val reportPage: (String, Int) -> Unit = { shown, status ->
        val page = sitePagePath(entry, shown)
        if (page != null && status == 401 && state.renewed != page) {
            state.renewed = page
            state.showing = page
            load = SiteLoad(page, load.count + 1)
        } else {
            if (page != null && status == 200) {
                state.renewed = null
                state.showing = page
                onPage(page)
            }
            pageReady = true
        }
    }
    if (error != null) Column(modifier.padding(designMetrics.rowPadding), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        SettingsMessageBanner(error, SettingsNoticeKind.ERROR)
        SettingsButton(stringResource(Res.string.files_retry), onClick = { load = SiteLoad(load.page, load.count + 1) })
    } else Box(modifier.background(pageBg)) {
        // Keep the WebView covered with the page surface until its first main-frame load completes,
        // avoiding Android's default white WebView flash before page content paints.
        if (url != null) PlatformSitePreview(url, Modifier.fillMaxSize(), onPage = reportPage, onError = { failure = it.ifBlank { readFailed } })
        if (url == null || !pageReady) Box(
            Modifier.matchParentSize().background(pageBg),
            contentAlignment = Alignment.Center,
        ) { Spinner(size = 20.dp) }
    }
}
