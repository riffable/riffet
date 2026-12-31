package riffet.shared

import io.ktor.client.HttpClient
import io.ktor.client.request.header
import io.ktor.client.request.prepareRequest
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.request
import io.ktor.client.statement.bodyAsChannel
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.contentLength
import io.ktor.http.contentType
import io.ktor.utils.io.ByteReadChannel
import io.ktor.utils.io.readAvailable
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import riffet.contracts.ArchiveInfo
import riffet.contracts.Attachment
import riffet.contracts.FileEntry
import riffet.contracts.FilePreview
import riffet.contracts.FileVersion
import riffet.contracts.SearchHit
import riffet.i18n.L10n

// RiffetApi endpoints — project files, previews, downloads and attachments. Transport and auth rules: see RiffetApi.kt.

@Throws(Exception::class)
suspend fun RiffetApi.files(
    projectId: String,
    path: String = "",
    limit: Int? = null,
    offset: Int? = null,
): List<FileEntry> = get(
    "/api/projects/${projectId.enc()}/files",
    buildList {
        add("path" to path)
        if (limit != null) add("limit" to limit.toString())
        if (offset != null) add("offset" to offset.toString())
    },
).decode()

/** `workspace.find` returns `FileEntry[]`; api.ts's `FileSearchResult` union is stale. */
@Throws(Exception::class)
suspend fun RiffetApi.find(projectId: String, query: String): List<FileEntry> =
    get("/api/projects/${projectId.enc()}/find", listOf("q" to query)).decode()

@Throws(Exception::class)
suspend fun RiffetApi.search(projectId: String, query: String): List<SearchHit> =
    get("/api/projects/${projectId.enc()}/search", listOf("q" to query)).decode()

@Throws(Exception::class)
suspend fun RiffetApi.preview(projectId: String, path: String): FilePreview =
    get("/api/projects/${projectId.enc()}/file", listOf("path" to path)).decode()

@Serializable
private data class ResolvedFilesResponse(val resolved: Map<String, String?> = emptyMap())

/**
 * Batch-checks which candidate file mentions resolve to existing readable regular files in
 * [projectId], returning each path mapped to its canonical preview path or `null` when unavailable.
 */
@Throws(Exception::class)
suspend fun RiffetApi.resolveFiles(projectId: String, paths: List<String>): Map<String, String?> {
    if (paths.isEmpty()) return emptyMap()
    return post(
        "/api/projects/${projectId.enc()}/file/resolve",
        buildJsonObject { putJsonArray("paths") { paths.forEach { add(it) } } },
    ).decode<ResolvedFilesResponse>().resolved
}

/**
 * Writes [content] over a text file, only if it is still the version [expectedHash] names (the
 * `hash` of the preview the edit started from); otherwise the server refuses with 409
 * `FILE_CHANGED` and nothing is written. Line endings and a byte-order mark stay as the file had
 * them. Needs the `file-write-v1` protocol feature.
 */
@Throws(Exception::class)
suspend fun RiffetApi.saveFile(projectId: String, path: String, content: String, expectedHash: String): FileVersion =
    put("/api/projects/${projectId.enc()}/file", buildJsonObject {
        put("path", path); put("content", content); put("expectedHash", expectedHash)
    }).decode()

/** The server-prepared interactive HTML; authentication stays in the HTTP client. */
@Throws(Exception::class)
suspend fun RiffetApi.visualization(projectId: String, path: String, scheme: String): String {
    require(scheme == "light" || scheme == "dark") { "Visualization scheme must be light or dark" }
    return get(
        "/api/projects/${projectId.enc()}/file/raw",
        listOf("path" to path, "render" to "visualize", "scheme" to scheme),
    ).bodyAsText()
}

/**
 * The address a project HTML file is served at as a site: the server answers the authenticated
 * request with a redirect to a tokenised path, which is returned unfollowed so the device
 * credential never reaches the WebView. The result resolves against the address actually reached.
 */
@Throws(Exception::class)
suspend fun RiffetApi.fileSiteUrl(projectId: String, path: String, page: String? = null): String {
    // `page`, relative to the folder of `path`, reopens another page of the site rooted there.
    val response = getRedirect("/api/projects/${projectId.enc()}/file/raw", listOf("path" to path, "render" to "site") + listOfNotNull(page?.let { "page" to it }))
    val location = response.headers[HttpHeaders.Location]
    if (response.status.value !in 300..399 || location.isNullOrEmpty()) throw RiffetNetworkException("The page could not be opened", IllegalStateException("No redirect location"))
    return resolveLocation(response.request.url.toString(), location)
}

/** A self-contained, server-generated preview. Credentials never enter the rendered document. */
@Throws(Exception::class)
suspend fun RiffetApi.renderedPreview(
    projectId: String,
    path: String,
    scheme: String,
    color: String,
    background: String,
    line: String,
    accent: String,
): String = get(
    "/api/projects/${projectId.enc()}/file/raw",
    listOf("path" to path, "render" to "preview", "scheme" to scheme,
        "color" to color, "background" to background, "line" to line, "accent" to accent),
).bodyAsText()

class PreviewMediaResponse internal constructor(
    val status: Int,
    val reason: String,
    val mimeType: String,
    val headers: Map<String, String>,
    val body: ByteReadChannel,
)

/** Streams a project's raw media (or a single player-requested range) inside [read]. */
suspend fun <T> RiffetApi.streamPreviewMedia(projectId: String, path: String, range: String?, read: suspend (PreviewMediaResponse) -> T): T =
    streamGet("/api/projects/${projectId.enc()}/file/raw", listOf("path" to path), seekable = true, range = range) { response ->
        val mimeType = response.headers[HttpHeaders.ContentType]?.substringBefore(';').orEmpty()
        check(mimeType.startsWith("video/") || mimeType.startsWith("audio/"))
        val headers = buildMap {
            for (name in listOf(HttpHeaders.AcceptRanges, HttpHeaders.ContentRange, HttpHeaders.ContentLength)) {
                response.headers[name]?.let { put(name, it) }
            }
        }
        read(PreviewMediaResponse(response.status.value, response.status.description, mimeType, headers, response.bodyAsChannel()))
    }

class SiteResourceResponse internal constructor(
    val status: Int,
    val reason: String,
    val mimeType: String,
    val encoding: String?,
    val headers: Map<String, String>,
    val body: ByteReadChannel,
)

private val forwardedSiteRequestHeaders = setOf("accept", "range", "if-range", "sec-fetch-dest")
private val skippedSiteResponseHeaders = setOf("content-type", "transfer-encoding", "connection", "set-cookie")

/**
 * Credential-free HTTP client for `/api/file-sites/<token>/...` responses: shares the platform's
 * pinned TLS trust ([TransportPins]), `.local` DNS and [ServerRouting] without ever sending the
 * device bearer token.
 */
private val fileSiteHttpClient: HttpClient by lazy {
    createRiffetHttpClient().config { followRedirects = false }
}

/**
 * Fetches one resource from a minted `/api/file-sites/<token>/...` address without device
 * credentials, streaming its body inside [read].
 */
suspend fun <T> streamFileSite(
    url: String,
    method: String = "GET",
    requestHeaders: Map<String, String> = emptyMap(),
    mainFrame: Boolean = false,
    client: HttpClient = fileSiteHttpClient,
    read: suspend (SiteResourceResponse) -> T,
): T {
    require(url.contains("/api/file-sites/")) { "Only /api/file-sites/ URLs may use the file-site transport" }
    val httpMethod = when (method.uppercase()) {
        "GET" -> HttpMethod.Get
        "HEAD" -> HttpMethod.Head
        else -> throw IllegalArgumentException("Unsupported site method: $method")
    }
    var hasFetchDest = false
    val forwarded = ArrayList<Pair<String, String>>(4)
    for ((name, value) in requestHeaders) {
        val lower = name.lowercase()
        if (lower !in forwardedSiteRequestHeaders) continue
        if (lower == "sec-fetch-dest") hasFetchDest = true
        forwarded += name to value
    }
    if (!hasFetchDest && mainFrame) {
        forwarded += "Sec-Fetch-Dest" to "document"
    }
    return client.prepareRequest(url) {
        this.method = httpMethod
        for ((name, value) in forwarded) header(name, value)
    }.execute { response -> read(response.siteResource()) }
}

internal suspend fun HttpResponse.siteResource(): SiteResourceResponse {
    val contentType = this.contentType()
    val mimeType = contentType?.withoutParameters()?.toString() ?: "application/octet-stream"
    val encoding = contentType?.parameter("charset")?.takeIf { it.isNotBlank() }
    val status = this.status.value
    val reason = this.status.description.ifBlank { "OK" }
    val headers = buildMap {
        this@siteResource.headers.forEach { name, values ->
            if (name.lowercase() !in skippedSiteResponseHeaders && values.isNotEmpty()) {
                put(name, values.joinToString(", "))
            }
        }
    }
    return SiteResourceResponse(status, reason, mimeType, encoding, headers, bodyAsChannel())
}

/**
 * The file as stored, named the way the server's `Content-Disposition` names it, written to the
 * [DownloadWriter] that [open] returns for that name and type as the body arrives.
 *
 * The server does not cap this body, so it is never held whole: only one read buffer is in
 * memory at a time. [onProgress] is called as it arrives, with the bytes so far and the server's
 * declared length (null when it declared none) — a download whose size the reader cannot see is
 * the one thing a progress notification cannot fake.
 */
@Throws(Exception::class)
suspend fun RiffetApi.downloadFile(
    projectId: String,
    path: String,
    onProgress: ((received: Long, total: Long?) -> Unit)? = null,
    open: suspend (name: String, mimeType: String?) -> DownloadWriter,
): DownloadedFile = streamGet("/api/projects/${projectId.enc()}/file/raw", listOf("path" to path, "download" to "1")) { response ->
    val name = response.headers[HttpHeaders.ContentDisposition]?.let(::dispositionFileName)
        ?: path.substringAfterLast('/').ifEmpty { "download" }
    val mimeType = response.headers[HttpHeaders.ContentType]?.substringBefore(';')?.trim()
    val size = response.copyBody(open(name, mimeType), onProgress)
    DownloadedFile(name, mimeType, size)
}

/** An uploaded attachment, using the same bounded streaming download as project files. */
@Throws(Exception::class)
suspend fun RiffetApi.downloadAttachment(
    attachmentId: String,
    suggestedName: String,
    onProgress: ((received: Long, total: Long?) -> Unit)? = null,
    open: suspend (name: String, mimeType: String?) -> DownloadWriter,
): DownloadedFile = streamGet("/api/attachments/${attachmentId.enc()}", emptyList()) { response ->
    val name = response.headers[HttpHeaders.ContentDisposition]?.let(::dispositionFileName)
        ?: suggestedName.ifEmpty { L10n.uiText("downloads.attachmentFallback") }
    val mimeType = response.headers[HttpHeaders.ContentType]?.substringBefore(';')?.trim()
    DownloadedFile(name, mimeType, response.copyBody(open(name, mimeType), onProgress))
}

/** A file a team member left in its `files/` folder (docs/TEAM.md), with the same bounded streaming download. */
@Throws(Exception::class)
suspend fun RiffetApi.downloadMemberFile(
    memberId: String,
    path: String,
    onProgress: ((received: Long, total: Long?) -> Unit)? = null,
    open: suspend (name: String, mimeType: String?) -> DownloadWriter,
): DownloadedFile = streamGet("/api/team/members/${memberId.enc()}/file", listOf("path" to path)) { response ->
    val name = response.headers[HttpHeaders.ContentDisposition]?.let(::dispositionFileName)
        ?: path.substringAfterLast('/').ifEmpty { "download" }
    val mimeType = response.headers[HttpHeaders.ContentType]?.substringBefore(';')?.trim()
        ?.takeUnless { it == "application/octet-stream" }
    DownloadedFile(name, mimeType, response.copyBody(open(name, mimeType), onProgress))
}

/** Copies the body into [writer] one read at a time, reporting as it goes; returns the byte count. */
suspend fun HttpResponse.copyBody(writer: DownloadWriter, onProgress: ((Long, Long?) -> Unit)?): Long {
    val total = contentLength()
    val channel = bodyAsChannel()
    val buffer = ByteArray(8 * 1024)
    var received = 0L
    onProgress?.invoke(0L, total)
    while (true) {
        val read = channel.readAvailable(buffer, 0, buffer.size)
        if (read < 0) break
        if (read == 0) continue
        writer.write(buffer, 0, read)
        received += read
        onProgress?.invoke(received, total)
    }
    return received
}

@Throws(Exception::class)
suspend fun RiffetApi.attachmentMetadata(attachmentId: String): Attachment =
    get("/api/attachments/${attachmentId.enc()}/metadata").decode()

internal fun attachmentPath(projectId: String?) =
    projectId?.let { "/api/projects/${it.enc()}/attachments" } ?: "/api/attachments"

@Throws(Exception::class)
suspend fun RiffetApi.uploadAttachment(projectId: String?, body: UploadAttachmentRequest): Attachment {
    val target = targetServerId ?: projectId?.let(locator::serverOf)
    return forServer(target).post(attachmentPath(projectId), wireBody(body))
        .decode<Attachment>()
        .also { locator.locateOne(it.id, target) }
}

@Throws(Exception::class)
suspend fun RiffetApi.archiveInfo(projectId: String, path: String): ArchiveInfo =
    get("/api/projects/${projectId.enc()}/archive", listOf("path" to path, "check" to "1")).decode()

private val URI_SCHEME_PATTERN = Regex("^[a-zA-Z][a-zA-Z0-9+.-]*:")
private val URI_ORIGIN_PATTERN = Regex("^[a-zA-Z][a-zA-Z0-9+.-]*://[^/?#]*")

/** [location] against [base], dot segments removed (RFC 3986 §5.2); the server answers with `../` paths. */
internal fun resolveLocation(base: String, location: String): String {
    if (URI_SCHEME_PATTERN.containsMatchIn(location)) return location
    val origin = URI_ORIGIN_PATTERN.find(base)?.value ?: return location
    val basePath = base.removePrefix(origin).substringBefore('#').substringBefore('?')
    val tail = location.indexOfFirst { it == '?' || it == '#' }.let { if (it < 0) "" else location.substring(it) }
    val ref = if (tail.isEmpty()) location else location.substring(0, location.length - tail.length)
    val merged = if (ref.startsWith("/")) ref else basePath.substringBeforeLast('/', "") + "/" + ref
    val out = ArrayList<String>()
    val segments = merged.split('/')
    segments.forEachIndexed { index, segment ->
        when (segment) {
            "." -> {}
            ".." -> { if (out.size > 1) out.removeAt(out.lastIndex) }
            else -> if (segment.isNotEmpty() || index == segments.lastIndex || out.isEmpty()) out.add(segment)
        }
    }
    val last = segments.last()
    if (last == "." || last == "..") out.add("")
    return origin + out.joinToString("/") + tail
}
