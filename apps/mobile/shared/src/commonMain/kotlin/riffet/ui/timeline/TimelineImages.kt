package riffet.ui.timeline

import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import coil3.compose.AsyncImagePainter
import riffet.ui.platform.LocalImageScope
import riffet.ui.platform.RiffetImageAuth
import riffet.ui.platform.rememberRiffetPainter
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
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
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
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
import io.ktor.http.encodeURLParameter
import io.ktor.http.encodeURLPathPart
import riffet.ui.icons.RiffetIcons
import riffet_mobile.shared.generated.resources.*
import org.jetbrains.compose.resources.stringResource

private data class ImageViewerRequest(
    val url: String?,
    val label: String,
    val detail: String?,
    val onDownload: (() -> Unit)? = null,
    val bitmap: ImageBitmap? = null,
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
        FullScreenImageViewer(
            url = image.url,
            bitmap = image.bitmap,
            label = image.label,
            detail = image.detail,
            onDownload = image.onDownload,
            onDismiss = { request = null },
        )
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
        val url = (rememberImageUrl(source) as? ResolvedUrl.Ready)?.url
        // Decoded at the box it is drawn in, never past the phone display edge.
        val density = LocalDensity.current
        val painter = rememberRiffetPainter(
            url,
            with(density) { MARKDOWN_IMAGE_WIDTH.roundToPx() },
            with(density) { MARKDOWN_IMAGE_HEIGHT.roundToPx() },
        )
        return com.mikepenz.markdown.model.ImageData(
            painter,
            modifier = Modifier.size(width = MARKDOWN_IMAGE_WIDTH, height = MARKDOWN_IMAGE_HEIGHT),
            contentDescription = link,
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
    data class Ready(val url: String) : ResolvedUrl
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
    return when {
        base.isNullOrBlank() -> ResolvedUrl.Unavailable
        // `encodeURLPathPart` is the same percent-encoding `RiffetApi` uses; an id can hold `/`.
        source is ImageSource.Remote -> ResolvedUrl.Ready("$base${RiffetImageAuth.resolvePath("/api/attachments/${source.id.orEmpty().encodeURLPathPart()}")}")
        source is ImageSource.ProjectFile -> ResolvedUrl.Ready(
            "$base${RiffetImageAuth.resolvePath("/api/projects/${source.projectId.encodeURLPathPart()}/file/image")}?path=${source.path.encodeURLParameter()}",
        )
        source is ImageSource.ServerPath && source.path.startsWith("/api/") -> ResolvedUrl.Ready("$base${RiffetImageAuth.resolvePath(source.path)}")
        else -> ResolvedUrl.Unavailable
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
) {
    riffet.ui.page.TraceLifecycle("image")
    val colors = TimelineTheme.colors
    val density = LocalDensity.current

    val resolved = rememberImageUrl(source)
    val url: String? = (resolved as? ResolvedUrl.Ready)?.url
    // Still resolving the base URL, versus genuinely having none: the two must not look the same.
    val resolving = resolved is ResolvedUrl.Loading

    // A decode size of zero is rejected by Coil; the box is at least 1 dp, but a density below 1
    // could still round it down.
    val widthPx = with(density) { box.width.roundToPx() }.coerceAtLeast(1)
    val heightPx = with(density) { box.height.roundToPx() }.coerceAtLeast(1)
    val painter = rememberRiffetPainter(url, widthPx, heightPx, crop = true)
    val state by painter.state.collectAsState()
    val openViewer = LocalOpenImageViewer.current

    val succeeded = state is AsyncImagePainter.State.Success
    val failed = state is AsyncImagePainter.State.Error
    Box(
        modifier = modifier
            .size(box.width, box.height)
            .clip(RoundedCornerShape(LocalInterfaceStyle.current.rowRadius))
            .background(colors.bgMuted)
            .clickable(enabled = succeeded || failed, role = Role.Button) {
                if (succeeded && url != null) openViewer(ImageViewerRequest(url, label, detail))
                // A failure can be transient; a tap retries rather than doing nothing.
                else if (failed) painter.restart()
            },
        contentAlignment = box.alignment,
    ) {
        when {
            resolving -> LoadingBox()
            url == null -> UnavailableBox(label = label)
            state is AsyncImagePainter.State.Error -> FailedBox(label = label, detail = detail)
            else -> {
                Image(
                    painter = painter,
                    contentDescription = label,
                    contentScale = ContentScale.Crop,
                    alignment = box.alignment,
                    modifier = Modifier.fillMaxSize(),
                )
                // Not on `Empty`: a memory-cache hit leaves it within the same frame.
                if (state is AsyncImagePainter.State.Loading) LoadingBox()
            }
        }
    }
}

private const val IMAGE_ASPECT_CACHE_MAX = 256
private val decodedImageAspects = LinkedHashMap<String, Float>()

private fun rememberDecodedImageAspect(url: String?, ratio: Float) {
    if (url.isNullOrEmpty() || !ratio.isFinite() || ratio <= 0f) return
    decodedImageAspects.remove(url)
    decodedImageAspects[url] = ratio
    if (decodedImageAspects.size > IMAGE_ASPECT_CACHE_MAX) {
        val oldest = decodedImageAspects.keys.firstOrNull()
        if (oldest != null) decodedImageAspects.remove(oldest)
    }
}

/**
 * An image whose size is not known up front — a tool's screenshot, a markdown image — sizes cleanly
 * to its decoded natural aspect ratio (reusing producer metadata or an earlier decode for the same
 * URL, falling back to 16:10) with no letterbox strips or harsh borders.
 */
@Composable
internal fun FlexibleImage(
    source: ImageSource,
    label: String,
    maxHeight: Dp,
    modifier: Modifier = Modifier,
    detail: String? = null,
    initialAspectRatio: Float? = null,
    onDownload: (() -> Unit)? = null,
) {
    riffet.ui.page.TraceLifecycle("image")
    val metrics = LocalInterfaceStyle.current.metrics
    val surfaces = LocalRiffetSurfaces.current
    val resolved = rememberImageUrl(source)
    val url = (resolved as? ResolvedUrl.Ready)?.url
    val openViewer = LocalOpenImageViewer.current
    val shape = RoundedCornerShape(metrics.groupRadius)
    val density = LocalDensity.current

    BoxWithConstraints(modifier.fillMaxWidth()) {
        val maxFrameWidth = minOf(maxWidth, 360.dp)
        val maxFrameHeight = minOf(maxHeight, 300.dp)
        val decodeWidth = with(density) { maxFrameWidth.roundToPx() }.coerceAtLeast(1)
        val decodeHeight = with(density) { maxFrameHeight.roundToPx() }.coerceAtLeast(1)
        val painter = rememberRiffetPainter(url, decodeWidth, decodeHeight)
        val state by painter.state.collectAsState()
        val succeeded = state is AsyncImagePainter.State.Success
        val failed = state is AsyncImagePainter.State.Error
        val intrinsic = (state as? AsyncImagePainter.State.Success)?.painter?.intrinsicSize
        val decodedAspect = if (intrinsic != null && intrinsic.isSpecified && intrinsic.width > 0f && intrinsic.height > 0f) {
            intrinsic.width / intrinsic.height
        } else {
            null
        }
        if (url != null && decodedAspect != null) {
            SideEffect { rememberDecodedImageAspect(url, decodedAspect) }
        }
        val aspect = (decodedAspect
            ?: initialAspectRatio?.takeIf { it.isFinite() && it > 0f }
            ?: url?.let { decodedImageAspects[it] }
            ?: (16f / 10f)).coerceIn(0.4f, 3.0f)
        val (frameWidth, frameHeight) = if (maxFrameWidth / aspect <= maxFrameHeight) {
            maxFrameWidth to (maxFrameWidth / aspect)
        } else {
            (maxFrameHeight * aspect) to maxFrameHeight
        }
        Box(
            Modifier
                .size(width = frameWidth, height = frameHeight)
                .clip(shape)
                .then(if (succeeded) Modifier else Modifier.background(surfaces.card))
                .clickable(enabled = succeeded || failed, role = Role.Button) {
                    if (succeeded && url != null) openViewer(ImageViewerRequest(url, label, detail, onDownload))
                    else if (failed) painter.restart()
                },
            contentAlignment = Alignment.Center,
        ) {
            when {
                resolved is ResolvedUrl.Loading -> LoadingBox()
                url == null -> UnavailableBox(label = label)
                state is AsyncImagePainter.State.Error -> FailedBox(label = label, detail = null)
                else -> {
                    Image(painter = painter, contentDescription = label, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
                    if (state is AsyncImagePainter.State.Loading) LoadingBox()
                }
            }
        }
    }
}

/**
 * The viewer's own window: [ImageViewerPage], drawn across the whole screen.
 *
 * Going edge to edge is the point of this wrapper ([viewerDialogProperties], because Android and the
 * skiko targets spell it differently). The page is black and full-bleed on purpose — a photo framed
 * by two strips of the app's own background, with a toolbar over its first row of pixels, was the
 * shape this replaced. With the window's insets off, [ImageViewerInfoBar] is what keeps the buttons
 * clear of the gesture bar.
 *
 * Ported from `apps/web/src/app/session/ImageViewer.tsx`, adapted to touch: pinch to zoom, drag to
 * pan while zoomed, tap the image to dismiss. Project files keep the web's download action; it sits
 * in the info bar with the close action instead of in a toolbar over the image.
 */
@Composable
private fun FullScreenImageViewer(
    url: String?,
    bitmap: ImageBitmap?,
    label: String,
    detail: String? = null,
    onDismiss: () -> Unit,
    onDownload: (() -> Unit)? = null,
) {
    Dialog(
        onDismissRequest = onDismiss,
        // Edge to edge; each platform names that differently, so the platform seam answers.
        properties = viewerDialogProperties(),
    ) {
        ImageViewerPage(url = url, bitmap = bitmap, label = label, detail = detail, onDismiss = onDismiss, onDownload = onDownload)
    }
}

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
 * Shared zoomable image canvas used by both [ImageViewerPage] (full-screen lightbox) and
 * [ZoomableProjectImage] (file preview panel).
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
    onTap: ((succeeded: Boolean, zoomed: Boolean) -> Unit)? = null,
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
        val currentOnTap by rememberUpdatedState(onTap)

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
                            } else {
                                currentOnTap?.invoke(currentSucceeded, scale > 1.01f)
                            }
                        },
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
 * Uses the exact same [ZoomableImage] engine as [ImageViewerPage]; pinch or double-tap zooms
 * directly in place, and a single tap at 1x opens the edge-to-edge full-screen lightbox.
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
    val url = (resolved as? ResolvedUrl.Ready)?.url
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
            url = url,
            label = label,
            detail = detail,
            modifier = modifier,
            indicatorColor = indicatorColor,
            onTap = { succeeded, zoomed ->
                if (succeeded && !zoomed) {
                    openViewer(ImageViewerRequest(url, label, detail, onDownload))
                }
            },
        )
    }
}

/**
 * The page itself, with no window around it, so a snapshot probe can render it off-device.
 *
 * The image owns the whole frame and is never cropped ([ContentScale.Fit]). The only chrome is one
 * row of actions at the bottom — the top of the screen is image, all the way up. The name and path
 * are read out to accessibility only: an attachment's name is "image.png" or a temporary path. Tapping the image still dismisses, which is the whole-page gesture the
 * viewer has always had; the bar's own buttons consume their taps, so aiming at 下载 or 关闭 cannot
 * dismiss the page instead.
 */
@Composable
internal fun ImageViewerPage(
    url: String?,
    bitmap: ImageBitmap? = null,
    label: String,
    detail: String? = null,
    onDismiss: () -> Unit,
    onDownload: (() -> Unit)? = null,
) {
    Box(modifier = Modifier.fillMaxSize().background(Color.Black)) {
        ZoomableImage(
            url = url,
            bitmap = bitmap,
            label = label,
            detail = detail,
            modifier = Modifier.fillMaxSize(),
            indicatorColor = Color.White,
            onTap = { _, _ -> onDismiss() },
        )

        ImageViewerInfoBar(
            onDownload = onDownload,
            onDismiss = onDismiss,
            modifier = Modifier.align(Alignment.BottomCenter),
        )
    }
}

/**
 * The viewer's only chrome: the two things that can be done with the image, centred at the bottom.
 *
 * A gradient rather than an opaque bar, so the image keeps the full height of the screen. The bottom
 * system inset is this bar's own business because the window draws under the gesture bar
 * ([viewerDialogProperties]); [WindowInsets.safeDrawing] is the portable way to ask for it and is
 * zero on a platform that has no such bar.
 */
@Composable
private fun ImageViewerInfoBar(
    onDownload: (() -> Unit)?,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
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
        if (onDownload != null) {
            ViewerAction(stringResource(Res.string.timeline_download), RiffetIcons.Download, primary = true, onClick = onDownload)
        }
        ViewerAction(stringResource(Res.string.timeline_close), RiffetIcons.Close, primary = false, onClick = onDismiss)
    }
}

/** A pill in the info bar: filled white for the action that saves a copy, glass for closing. */
@Composable
private fun ViewerAction(text: String, icon: ImageVector, primary: Boolean, onClick: () -> Unit) {
    Row(
        modifier = Modifier
            .clip(CircleShape)
            .background(if (primary) Color.White else Color.White.copy(alpha = 0.14f))
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(
            icon,
            contentDescription = null,
            tint = if (primary) Color.Black else Color.White,
            modifier = Modifier.size(15.dp),
        )
        Text(text, style = TimelineTheme.type.label, color = if (primary) Color.Black else Color.White, maxLines = 1)
    }
}

@Composable
private fun LoadingBox() {
    val designMetrics = LocalInterfaceStyle.current.metrics
    Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        CircularProgressIndicator(
            modifier = Modifier.size(designMetrics.smallIconSize),
            color = TimelineTheme.colors.fg4,
            strokeWidth = 2.dp,
        )
    }
}

/** The bytes are known to exist but the app cannot address them. Honest, not an empty box. */
@Composable
private fun UnavailableBox(label: String) {
    StatusBox(label = label, message = stringResource(Res.string.timeline_attachment_unavailable))
}

/** The request was made and failed. Says so, rather than looking like a rendering bug. */
@Composable
private fun FailedBox(label: String, detail: String?) {
    StatusBox(label = label, message = stringResource(Res.string.timeline_image_load_failed), detail = detail)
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
