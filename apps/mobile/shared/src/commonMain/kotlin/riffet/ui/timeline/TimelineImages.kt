package riffet.ui.timeline

import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.design.imagePlaceholder
import coil3.compose.AsyncImagePainter
import riffet.ui.platform.LocalImageScope
import riffet.ui.platform.RiffetImageAuth
import riffet.ui.platform.rememberRiffetPainter
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.PaddingValues
import riffet.ui.design.RiffetTextButton
import riffet.ui.design.RiffetIconButton
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import riffet.ui.design.RiffetProgressIndicator as CircularProgressIndicator
import riffet.ui.icons.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.painter.BitmapPainter
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.isSpecified
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import io.ktor.http.encodedPath
import io.ktor.http.encodeURLParameter
import io.ktor.http.encodeURLPathPart
import riffet.ui.icons.RiffetIcons
import riffet_mobile.shared.generated.resources.*
import org.jetbrains.compose.resources.stringResource

internal class ImageViewerRequest(
    val url: String?,
    val label: String,
    val detail: String?,
    val onDownload: (() -> Unit)? = null,
    val bitmap: ImageBitmap? = null,
    val preview: coil3.Image? = null,
    val dimensions: String? = null,
    val bytes: Long? = null,
    val showActions: Boolean = false,
    val attachmentId: String? = null,
)

private val LocalOpenImageViewer = compositionLocalOf<(ImageViewerRequest) -> Unit> {
    { error("Images must be displayed inside ImageViewerHost") }
}

/** Keep an already decoded picture in the same viewer without a URL or a second decode. */
@Composable
internal fun rememberOpenDiagram(): (ImageBitmap, String) -> Unit {
    val open = LocalOpenImageViewer.current
    return remember(open) { { image, label -> open(ImageViewerRequest(null, label, null, bitmap = image)) } }
}

/** Own the window outside lazy rows, which can leave composition when the IME or transcript moves. */
@Composable
internal fun ImageViewerHost(owner: Any?, content: @Composable () -> Unit) {
    // A new page/session drops its predecessor's preview without replacing the content subtree.
    val scope = LocalImageScope.current
    var request by remember(owner, scope) { mutableStateOf<ImageViewerRequest?>(null) }
    val open: (ImageViewerRequest) -> Unit = remember(owner, scope) { { request = it } }
    CompositionLocalProvider(LocalOpenImageViewer provides open, content = content)
    request?.let { image ->
        val dismiss = { request = null }
        Dialog(onDismissRequest = dismiss, properties = viewerDialogProperties()) {
            androidx.compose.runtime.key(image) { ImageViewerPage(image, dismiss) }
        }
    }
}

private val MARKDOWN_IMAGE_WIDTH = 240.dp
private val MARKDOWN_IMAGE_HEIGHT = 180.dp

/** The renderer already supports paragraph images; reuse the existing Coil/auth transport. */
internal class TranscriptImageTransformer : com.mikepenz.markdown.model.ImageTransformer {
    @Composable
    override fun transform(link: String): com.mikepenz.markdown.model.ImageData? {
        val files = LocalFileAccess.current
        val localPath = localImagePath(link)
        val path = localPath?.let { files?.filePath?.invoke(it) }
        val source = when {
            link.startsWith("data:image/") -> ImageSource.DataUrl(link)
            path != null && files != null -> ImageSource.ProjectFile(files.projectId, path)
            link.startsWith("/api/") -> ImageSource.ServerPath(link)
            localPath == null -> ImageSource.Web(link)
            else -> return null
        }
        val resolved = rememberImageUrl(source)
        val image = resolved as? ResolvedUrl.Ready
        // Decoded at the box it is drawn in, never past the phone display edge.
        val density = LocalDensity.current
        val painter = rememberRiffetPainter(
            image?.preview,
            with(density) { MARKDOWN_IMAGE_WIDTH.roundToPx() },
            with(density) { MARKDOWN_IMAGE_HEIGHT.roundToPx() },
            allowLoad = rememberTimelineLoadAllowed(),
            preview = true,
        )
        val label = localPath ?: stringResource(Res.string.timeline_image)
        val state by key(painter) { painter.state.collectAsState() }
        val download = if (path != null && files?.canDownload == true) ({ files.download(path) }) else null
        return com.mikepenz.markdown.model.ImageData(
            painter,
            modifier = Modifier.size(width = MARKDOWN_IMAGE_WIDTH, height = MARKDOWN_IMAGE_HEIGHT)
                .imagePlaceholder(resolved.needsPlaceholder(state))
                .imageActions(state, painter, source, image?.url, label, onDownload = download),
            contentDescription = label,
            contentScale = ContentScale.Fit,
        )
    }
}

/** What an [AttachmentImage]'s box should draw. */
internal sealed interface ImageSource {
    /** A server attachment, addressed by id. `null` means the receipt had no id, so there is nothing to fetch. */
    data class Remote(val id: String?) : ImageSource

    /** A `data:` URL from the agent's own image block. Coil's `DataUriFetcher` decodes it with no network. */
    data class DataUrl(val url: String) : ImageSource

    /** A file in the project, through the server's read-only image route (the web's `projectImageSource`). */
    data class ProjectFile(val projectId: String, val path: String) : ImageSource

    /** Session blob and other authenticated image paths carried by the timeline. */
    data class ServerPath(val path: String) : ImageSource

    /** An image on the web, linked from markdown. Loaded without credentials. */
    data class Web(val url: String) : ImageSource
}

/** The state of an image's URL: the base URL is read from a suspend store, so it is not instant. */
private sealed interface ResolvedUrl {
    data object Loading : ResolvedUrl
    data object Unavailable : ResolvedUrl
    data class Ready(val url: String, val preview: String = url) : ResolvedUrl
}

@Composable
private fun rememberImageUrl(source: ImageSource): ResolvedUrl {
    when (source) {
        is ImageSource.DataUrl -> return ResolvedUrl.Ready(source.url)
        is ImageSource.Web -> return ResolvedUrl.Ready(source.url)
        is ImageSource.Remote -> if (source.id.isNullOrEmpty()) return ResolvedUrl.Unavailable
        is ImageSource.ProjectFile, is ImageSource.ServerPath -> Unit
    }
    // A known server resolves in the first frame, so a recomposed image finds Coil's memory cache at
    // once instead of showing its empty frame until the effect below runs.
    val scope = LocalImageScope.current
    var state by remember(source, scope) {
        mutableStateOf(RiffetImageAuth.knownBaseUrl()?.let { resolveImageUrl(source, it) } ?: ResolvedUrl.Loading)
    }
    LaunchedEffect(source, scope) {
        state = resolveImageUrl(source, runCatching { RiffetImageAuth.baseUrl() }.getOrNull())
    }
    return state
}

private fun resolveImageUrl(source: ImageSource, server: String?): ResolvedUrl {
    val base = server?.trimEnd('/')
    val url = when {
        base.isNullOrBlank() -> return ResolvedUrl.Unavailable
        // `encodeURLPathPart` is the same percent-encoding `RiffetApi` uses; an id can hold `/`.
        source is ImageSource.Remote -> "$base${RiffetImageAuth.resolvePath("/api/attachments/${source.id.orEmpty().encodeURLPathPart()}")}"
        source is ImageSource.ProjectFile ->
            "$base${RiffetImageAuth.resolvePath("/api/projects/${source.projectId.encodeURLPathPart()}/file/image")}?path=${source.path.encodeURLParameter()}"
        source is ImageSource.ServerPath && source.path.startsWith("/api/") -> "$base${RiffetImageAuth.resolvePath(source.path)}"
        else -> return ResolvedUrl.Unavailable
    }
    // Links supplied by Markdown may contain malformed URL escapes. Keep failures local to the image.
    return try {
        ResolvedUrl.Ready(
            url = if (source is ImageSource.ServerPath) imageUrlWithEdge(url, null) else url,
            preview = imageUrlWithEdge(url, riffet.contracts.IMAGE_DISPLAY_EDGE_PX_PHONE),
        )
    } catch (_: IllegalArgumentException) {
        ResolvedUrl.Unavailable
    }
}

/** Only these Riffet endpoints accept maxEdge. Signed web URLs and inline images stay intact. */
private val resizableImage = Regex("""/api/(?:servers/[^/]+/)?(?:projects/[^/]+/file/image|sessions/[^/]+/media|attachments/[^/]+)""")

internal fun imageUrlWithEdge(url: String, edge: Int?): String {
    val builder = io.ktor.http.URLBuilder(url)
    if (!resizableImage.matches(builder.encodedPath) || "render" in builder.parameters) return url
    if (edge == null) {
        if ("maxEdge" !in builder.parameters) return url
        builder.parameters.remove("maxEdge")
    } else builder.parameters["maxEdge"] = edge.toString()
    return builder.buildString()
}

@Composable
private fun Modifier.imageActions(
    state: AsyncImagePainter.State,
    painter: AsyncImagePainter,
    source: ImageSource,
    url: String?,
    label: String,
    detail: String? = null,
    onDownload: (() -> Unit)? = null,
    dimensions: String? = null,
    bytes: Long? = null,
): Modifier {
    val open = LocalOpenImageViewer.current
    val preview = (state as? AsyncImagePainter.State.Success)?.result?.image
    fun show(actions: Boolean) {
        if (url == null) return
        open(ImageViewerRequest(
            url, label, detail, onDownload, preview = preview,
            dimensions = dimensions, bytes = bytes, showActions = actions, attachmentId = (source as? ImageSource.Remote)?.id,
        ))
    }
    return combinedClickable(
        enabled = url != null && state !is AsyncImagePainter.State.Empty,
        role = Role.Button,
        onClickLabel = if (state is AsyncImagePainter.State.Error && url != null) stringResource(Res.string.session_retry) else null,
        onLongClick = if (state.painter != null && state !is AsyncImagePainter.State.Error) ({ show(true) }) else null,
        onClick = { if (state is AsyncImagePainter.State.Error) painter.restart() else show(false) },
    )
}

// Empty can go straight to a memory hit in this frame. Only a pending URL or request needs a placeholder.
private fun ResolvedUrl.needsPlaceholder(state: AsyncImagePainter.State): Boolean =
    this is ResolvedUrl.Loading ||
        (this is ResolvedUrl.Ready && state is AsyncImagePainter.State.Loading && state.painter == null)

@Composable
private fun PreviewImage(
    modifier: Modifier,
    resolved: ResolvedUrl,
    shortEdge: Dp,
    painter: AsyncImagePainter,
    state: AsyncImagePainter.State,
    label: String,
    detail: String? = null,
    scale: ContentScale = ContentScale.Fit,
    alignment: Alignment = Alignment.Center,
) {
    Box(modifier, contentAlignment = Alignment.Center) {
        when {
            resolved is ResolvedUrl.Loading -> Unit
            resolved is ResolvedUrl.Unavailable || state is AsyncImagePainter.State.Error -> {
                val unavailable = resolved is ResolvedUrl.Unavailable
                val message = stringResource(if (unavailable) Res.string.timeline_attachment_unavailable else Res.string.timeline_image_load_failed)
                val metrics = LocalInterfaceStyle.current.metrics
                if (shortEdge < metrics.controlHeight * 2) {
                    Icon(
                        if (unavailable) RiffetIcons.CircleAlert else RiffetIcons.Refresh,
                        contentDescription = "$label · $message", tint = TimelineTheme.colors.fg3,
                        modifier = Modifier.size(metrics.smallIconSize),
                    )
                } else StatusBox(label, message, detail)
            }
            else -> Image(
                painter = painter, contentDescription = label, contentScale = scale,
                alignment = alignment, modifier = Modifier.fillMaxSize(),
            )
        }
    }
}

/**
 * A real image in the box [imageBox] computed. This is the replacement for the empty [ImageSlot]:
 * the box, its crop and its alignment are unchanged, the pixels are new.
 *
 * The decode is restricted to the box's pixel size (`ImageRequest.size` + `Scale.FILL`), so a
 * 4000 px phone photo is not decoded at full resolution into a 72 dp tile. `Scale.FILL` rather than
 * `FIT` because the box crops with [ContentScale.Crop]: `FIT` would hand the crop a bitmap that is
 * already too small on one axis.
 */
@Composable
internal fun AttachmentImage(
    box: ImageBox,
    source: ImageSource,
    label: String,
    detail: String?,
    modifier: Modifier = Modifier,
    onDownload: (() -> Unit)? = null,
    dimensions: String? = null,
    bytes: Long? = null,
    overlayCount: Int? = null,
) {
    riffet.ui.page.TraceLifecycle("image")
    val colors = TimelineTheme.colors
    val density = LocalDensity.current
    val style = LocalInterfaceStyle.current
    val shape = RoundedCornerShape(style.rowRadius)

    val resolved = rememberImageUrl(source)
    val image = resolved as? ResolvedUrl.Ready
    val url = image?.url

    // A decode size of zero is rejected by Coil; the box is at least 1 dp, but a density below 1
    // could still round it down.
    val widthPx = with(density) { box.width.roundToPx() }.coerceAtLeast(1)
    val heightPx = with(density) { box.height.roundToPx() }.coerceAtLeast(1)
    val painter = rememberRiffetPainter(
        image?.preview, widthPx, heightPx, crop = true, allowLoad = rememberTimelineLoadAllowed(), preview = true,
    )
    val state by key(painter) { painter.state.collectAsState() }

    Box(
        modifier = modifier
            .size(box.width, box.height)
            .clip(shape)
            .border(style.metrics.hairlineWidth / 2, colors.line, shape)
            .imagePlaceholder(resolved.needsPlaceholder(state), otherwise = colors.bgMuted)
            .imageActions(state, painter, source, url, label, detail, onDownload, dimensions, bytes),
        contentAlignment = Alignment.Center,
    ) {
        PreviewImage(
            modifier = Modifier.fillMaxSize(),
            resolved = resolved,
            painter = painter,
            state = state,
            label = label,
            detail = detail,
            shortEdge = minOf(box.width, box.height),
            scale = ContentScale.Crop,
            alignment = box.alignment,
        )
        if (overlayCount != null && overlayCount > 0) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Color.Black.copy(alpha = 0.55f)),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = "+$overlayCount",
                    style = TimelineTheme.type.headline.copy(fontFeatureSettings = "tnum"),
                    color = Color.White,
                )
            }
        }
    }
}

/** The slot belongs to the row. A late decode must never resize it or move the reading anchor. */
@Composable
internal fun FlexibleImage(
    source: ImageSource,
    label: String,
    maxHeight: Dp,
    modifier: Modifier = Modifier,
    detail: String? = null,
    initialAspectRatio: Float? = null,
    dimensions: String? = null,
    bytes: Long? = null,
    onDownload: (() -> Unit)? = null,
) {
    riffet.ui.page.TraceLifecycle("image")
    val metrics = LocalInterfaceStyle.current.metrics
    val surfaces = LocalRiffetSurfaces.current
    val resolved = rememberImageUrl(source)
    val image = resolved as? ResolvedUrl.Ready
    val url = image?.url
    val shape = RoundedCornerShape(metrics.groupRadius)
    val density = LocalDensity.current

    BoxWithConstraints(modifier.fillMaxWidth()) {
        val maxFrameWidth = minOf(maxWidth, 360.dp)
        val maxFrameHeight = minOf(maxHeight, 300.dp)
        val decodeWidth = with(density) { maxFrameWidth.roundToPx() }.coerceAtLeast(1)
        val decodeHeight = with(density) { maxFrameHeight.roundToPx() }.coerceAtLeast(1)
        val painter = rememberRiffetPainter(
            image?.preview, decodeWidth, decodeHeight, allowLoad = rememberTimelineLoadAllowed(), preview = true,
        )
        val state by key(painter) { painter.state.collectAsState() }
        val hasPixels = state.painter != null
        // Keep old messages without dimensions in the same frame, even after recycling.
        val aspect = (initialAspectRatio?.takeIf { it.isFinite() && it > 0f } ?: (16f / 10f)).coerceIn(0.4f, 3.0f)
        val (frameWidth, frameHeight) = if (maxFrameWidth / aspect <= maxFrameHeight) {
            maxFrameWidth to (maxFrameWidth / aspect)
        } else {
            (maxFrameHeight * aspect) to maxFrameHeight
        }
        PreviewImage(
            modifier = Modifier.size(width = frameWidth, height = frameHeight)
                .clip(shape)
                .imagePlaceholder(resolved.needsPlaceholder(state), otherwise = if (hasPixels) Color.Transparent else surfaces.card)
                .imageActions(state, painter, source, url, label, detail, onDownload, dimensions, bytes),
            resolved = resolved, shortEdge = minOf(frameWidth, frameHeight),
            painter = painter, state = state, label = label,
        )
    }
}

@Composable
internal expect fun ImageViewerPage(image: ImageViewerRequest, onDismiss: () -> Unit)

internal const val IMAGE_VIEWER_MIN_SCALE = 1f
internal const val IMAGE_VIEWER_MAX_SCALE = 6f
internal const val IMAGE_VIEWER_DOUBLE_TAP_SCALE = 2.5f

internal fun clampZoomOffset(
    offset: Offset,
    scale: Float,
    containerWidth: Float,
    containerHeight: Float,
    intrinsicWidth: Float = 0f,
    intrinsicHeight: Float = 0f,
): Offset {
    if (scale <= IMAGE_VIEWER_MIN_SCALE || containerWidth <= 0f || containerHeight <= 0f) return Offset.Zero
    val (fitWidth, fitHeight) = if (intrinsicWidth > 0f && intrinsicHeight > 0f) {
        val imageAspect = intrinsicWidth / intrinsicHeight
        val boxAspect = containerWidth / containerHeight
        if (imageAspect > boxAspect) containerWidth to (containerWidth / imageAspect)
        else (containerHeight * imageAspect) to containerHeight
    } else {
        containerWidth to containerHeight
    }
    val maxX = ((fitWidth * scale - containerWidth) / 2f).coerceAtLeast(0f)
    val maxY = ((fitHeight * scale - containerHeight) / 2f).coerceAtLeast(0f)
    return Offset(
        x = if (maxX == 0f) 0f else offset.x.coerceIn(-maxX, maxX),
        y = if (maxY == 0f) 0f else offset.y.coerceIn(-maxY, maxY),
    )
}

internal fun doubleTapZoom(
    currentScale: Float,
    tap: Offset,
    containerWidth: Float,
    containerHeight: Float,
    intrinsicWidth: Float = 0f,
    intrinsicHeight: Float = 0f,
): Pair<Float, Offset> {
    if (currentScale > 1.05f) return IMAGE_VIEWER_MIN_SCALE to Offset.Zero
    val target = IMAGE_VIEWER_DOUBLE_TAP_SCALE
    val center = Offset(containerWidth / 2f, containerHeight / 2f)
    val raw = (center - tap) * (target - 1f)
    return target to clampZoomOffset(raw, target, containerWidth, containerHeight, intrinsicWidth, intrinsicHeight)
}

/**
 * Zoomable project preview and fallback canvas for targets without Android region decoding.
 *
 * Supports pinch-to-zoom (1x–6x), bounded drag-to-pan while zoomed, and double-tap to toggle
 * zoom around the tapped point. Single-finger panning is only claimed when zoomed (`canPan = { scale > 1f }`),
 * so horizontal swipe-back on an embedded page continues to work at 1x.
 */
@Composable
internal fun ZoomableImage(
    url: String?,
    bitmap: ImageBitmap? = null,
    label: String,
    detail: String? = null,
    modifier: Modifier = Modifier,
    indicatorColor: Color = Color.White,
    onOpen: ((preview: coil3.Image?, actions: Boolean) -> Unit)? = null,
    onDismiss: (() -> Unit)? = null,
) {
    var scale by remember(url, bitmap) { mutableStateOf(IMAGE_VIEWER_MIN_SCALE) }
    var offset by remember(url, bitmap) { mutableStateOf(Offset.Zero) }

    // BoxWithConstraints, not WindowInfo.containerSize: the latter is a skiko-only default and
    // does not exist on the Android target this app actually ships. The layout's own constraints
    // are the portable, and more honest, answer.
    BoxWithConstraints(modifier = modifier.clipToBounds()) {
        val widthPx = constraints.maxWidth
        val heightPx = constraints.maxHeight
        val boxWidth = widthPx.toFloat()
        val boxHeight = heightPx.toFloat()
        // Decode at twice the viewport for pinch zoom. Unbounded axes use the current display.
        val remote = if (bitmap == null && url != null) rememberRiffetPainter(
            url,
            widthPx.takeIf { it in 1..20_000 }?.times(2) ?: riffet.contracts.IMAGE_DISPLAY_EDGE_PX_PHONE,
            heightPx.takeIf { it in 1..20_000 }?.times(2) ?: riffet.contracts.IMAGE_DISPLAY_EDGE_PX_PHONE,
            viewer = true,
        ) else null
        val painter = remote ?: bitmap?.let { remember(it) { BitmapPainter(it) } }
        val state = remote?.state?.collectAsState()?.value
        val succeeded = bitmap != null || state is AsyncImagePainter.State.Success
        val failed = bitmap == null && state is AsyncImagePainter.State.Error
        val intrinsic = when {
            bitmap != null -> androidx.compose.ui.geometry.Size(bitmap.width.toFloat(), bitmap.height.toFloat())
            state is AsyncImagePainter.State.Success -> state.painter.intrinsicSize
            else -> androidx.compose.ui.geometry.Size.Unspecified
        }
        val intrinsicW by rememberUpdatedState(if (intrinsic.isSpecified && intrinsic.width > 0f) intrinsic.width else 0f)
        val intrinsicH by rememberUpdatedState(if (intrinsic.isSpecified && intrinsic.height > 0f) intrinsic.height else 0f)
        val currentBoxW by rememberUpdatedState(boxWidth)
        val currentBoxH by rememberUpdatedState(boxHeight)
        val currentSucceeded by rememberUpdatedState(succeeded)
        val currentFailed by rememberUpdatedState(failed)
        val currentRemote by rememberUpdatedState(remote)
        val currentOpen by rememberUpdatedState(onOpen)
        val currentPreview by rememberUpdatedState((state as? AsyncImagePainter.State.Success)?.result?.image)
        val currentDismiss by rememberUpdatedState(onDismiss)

        val transformState = rememberTransformableState { zoomChange, panChange, _ ->
            if (!currentSucceeded) return@rememberTransformableState
            val previousScale = scale
            val nextScale = (previousScale * zoomChange).coerceIn(IMAGE_VIEWER_MIN_SCALE, IMAGE_VIEWER_MAX_SCALE)
            val ratio = if (previousScale > 0f) nextScale / previousScale else 1f
            scale = nextScale
            offset = clampZoomOffset(
                offset = offset * ratio + panChange,
                scale = nextScale,
                containerWidth = currentBoxW,
                containerHeight = currentBoxH,
                intrinsicWidth = intrinsicW,
                intrinsicHeight = intrinsicH,
            )
        }

        Box(
            modifier = Modifier
                .fillMaxSize()
                .transformable(
                    state = transformState,
                    canPan = { scale > 1.01f },
                    lockRotationOnZoomPan = true,
                )
                .pointerInput(url, bitmap) {
                    detectTapGestures(
                        onTap = {
                            if (currentFailed) {
                                currentRemote?.restart()
                            } else if (currentDismiss != null) {
                                currentDismiss?.invoke()
                            } else if (scale <= 1.01f) {
                                currentOpen?.invoke(currentPreview, false)
                            }
                        },
                        onLongPress = if (onOpen == null) null else { _ -> currentOpen?.invoke(currentPreview, true) },
                        onDoubleTap = { tap ->
                            if (!currentSucceeded) return@detectTapGestures
                            val (nextScale, nextOffset) = doubleTapZoom(
                                currentScale = scale,
                                tap = tap,
                                containerWidth = currentBoxW,
                                containerHeight = currentBoxH,
                                intrinsicWidth = intrinsicW,
                                intrinsicHeight = intrinsicH,
                            )
                            scale = nextScale
                            offset = nextOffset
                        },
                    )
                },
            contentAlignment = Alignment.Center,
        ) {
            if (painter != null) {
                Image(
                    painter = painter,
                    contentDescription = listOfNotNull(label, detail).joinToString(" · "),
                    contentScale = ContentScale.Fit,
                    modifier = Modifier
                        .fillMaxSize()
                        .graphicsLayer {
                            scaleX = scale
                            scaleY = scale
                            translationX = offset.x
                            translationY = offset.y
                        },
                )
            }
            when {
                painter == null -> Text(
                    text = stringResource(Res.string.timeline_image_load_failed),
                    style = TimelineTheme.type.caption,
                    color = indicatorColor.copy(alpha = 0.85f),
                )
                state == null || state is AsyncImagePainter.State.Success -> Unit
                // A spinner that never resolves is the dishonest failure this viewer must not
                // have; say the image could not be loaded instead.
                state is AsyncImagePainter.State.Error -> Text(
                    text = stringResource(Res.string.timeline_image_load_failed),
                    style = TimelineTheme.type.caption,
                    color = indicatorColor.copy(alpha = 0.85f),
                )
                else -> CircularProgressIndicator(
                    modifier = Modifier.size(28.dp),
                    color = indicatorColor.copy(alpha = 0.7f),
                    strokeWidth = 2.dp,
                )
            }
        }
    }
}

/**
 * Full-viewport zoomable preview for a project image file inside `FilesPanel`.
 *
 * Pinch or double-tap zooms in place. A single tap at 1x opens the full-screen viewer.
 */
@Composable
internal fun ZoomableProjectImage(
    source: ImageSource,
    label: String,
    detail: String? = null,
    onDownload: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val resolved = rememberImageUrl(source)
    val image = resolved as? ResolvedUrl.Ready
    val url = image?.url
    val openViewer = LocalOpenImageViewer.current
    val indicatorColor = riffet.ui.theme.LocalRiffetColors.current.fg3
    when {
        resolved is ResolvedUrl.Loading -> Box(modifier, contentAlignment = Alignment.Center) {
            CircularProgressIndicator(
                modifier = Modifier.size(28.dp),
                color = indicatorColor.copy(alpha = 0.7f),
                strokeWidth = 2.dp,
            )
        }
        url == null -> Box(modifier, contentAlignment = Alignment.Center) {
            UnavailableBox(label = label)
        }
        else -> ZoomableImage(
            url = image.preview,
            label = label,
            detail = detail,
            modifier = modifier,
            indicatorColor = indicatorColor,
            onOpen = { preview, actions ->
                openViewer(ImageViewerRequest(url, label, detail, onDownload, preview = preview, showActions = actions))
            },
        )
    }
}

@Composable
internal fun BasicImageViewer(image: ImageViewerRequest, onDismiss: () -> Unit) {
    Box(modifier = Modifier.fillMaxSize().background(Color.Black)) {
        ZoomableImage(image.url, image.bitmap, image.label, image.detail, Modifier.fillMaxSize(), onDismiss = onDismiss)
        ImageViewerInfoBar(onDismiss, Modifier.align(Alignment.BottomCenter)) {
            image.onDownload?.let { ViewerAction(stringResource(Res.string.timeline_download), it, RiffetIcons.Download) }
        }
    }
}

@Composable
internal fun ImageViewerInfoBar(
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
    actions: @Composable RowScope.() -> Unit,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .background(
                Brush.verticalGradient(
                    0f to Color.Transparent,
                    0.5f to Color.Black.copy(alpha = 0.16f),
                    1f to Color.Black.copy(alpha = 0.38f),
                ),
            )
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom + WindowInsetsSides.Horizontal))
            .padding(start = 20.dp, end = 20.dp, top = 24.dp, bottom = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally),
    ) {
        actions()
        ViewerAction(stringResource(Res.string.timeline_close), onDismiss, RiffetIcons.Close)
    }
}

@Composable
internal fun ViewerAction(text: String, onClick: () -> Unit, icon: ImageVector? = null, enabled: Boolean = true) {
    val metrics = LocalInterfaceStyle.current.metrics
    // Only the content needs contrast over bright photos. The button owns the larger touch target.
    val backdrop = Modifier.background(Color.Black.copy(alpha = 0.65f), CircleShape)
    if (icon == null) {
        RiffetTextButton(onClick, enabled = enabled, contentPadding = PaddingValues()) {
            Text(
                text, modifier = backdrop.padding(horizontal = metrics.controlInset, vertical = metrics.controlInset / 2),
                style = TimelineTheme.type.caption, color = Color.White, maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
        }
    } else {
        RiffetIconButton(onClick, enabled = enabled) {
            Icon(
                icon, contentDescription = text, tint = if (enabled) Color.White else Color.White.copy(alpha = 0.5f),
                modifier = backdrop.padding(metrics.controlInset / 2).size(metrics.iconSize),
            )
        }
    }
}

/** The bytes are known to exist but the app cannot address them. Honest, not an empty box. */
@Composable
private fun UnavailableBox(label: String) {
    StatusBox(label = label, message = stringResource(Res.string.timeline_attachment_unavailable))
}

@Composable
private fun StatusBox(label: String, message: String, detail: String? = null) {
    val colors = TimelineTheme.colors
    Column(
        modifier = Modifier.fillMaxSize().padding(8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Text(
            text = message,
            style = TimelineTheme.type.caption,
            color = colors.fg3,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            textAlign = TextAlign.Center,
        )
        Text(
            text = detail ?: label,
            style = TimelineTheme.type.caption,
            color = colors.fg4,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

internal fun imageDimensions(width: Long?, height: Long?): String? =
    if (width != null && height != null && width > 0 && height > 0) "$width × $height" else null
