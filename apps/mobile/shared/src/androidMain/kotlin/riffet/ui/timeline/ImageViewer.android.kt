package riffet.ui.timeline

import android.widget.Toast
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.snap
import androidx.compose.foundation.Image
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.painter.BitmapPainter
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import coil3.BitmapImage
import coil3.compose.asPainter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.first
import me.saket.telephoto.zoomable.ZoomSpec
import me.saket.telephoto.ExperimentalTelephotoApi
import me.saket.telephoto.subsamplingimage.SubSamplingImage
import me.saket.telephoto.subsamplingimage.SubSamplingImageErrorReporter
import me.saket.telephoto.subsamplingimage.SubSamplingImageSource
import me.saket.telephoto.subsamplingimage.rememberSubSamplingImageState
import me.saket.telephoto.zoomable.Viewport
import me.saket.telephoto.zoomable.ZoomableContentLocation
import me.saket.telephoto.zoomable.spatial.CoordinateSpace
import me.saket.telephoto.zoomable.zoomable
import me.saket.telephoto.zoomable.rememberZoomableState
import org.jetbrains.compose.resources.stringResource
import riffet.shared.downloadPercent
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetProgressIndicator
import riffet.ui.design.rememberSlowLoading
import riffet.ui.theme.LocalRiffetPageMotion
import riffet.ui.files.formatBytes
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.LocalPickerHost
import riffet.ui.pickers.PickerOverlay
import riffet.ui.pickers.SheetActionRow
import riffet.ui.platform.LocalImageScope
import riffet.ui.platform.rememberRiffetImageLoader
import riffet.ui.platform.OriginalImage
import riffet.ui.platform.AttachmentMetadata
import riffet.ui.platform.fetchAttachmentMetadata
import riffet.ui.platform.withOriginalImage
import riffet.ui.theme.LocalRiffetColors
import riffet_mobile.shared.generated.resources.*

@OptIn(ExperimentalTelephotoApi::class)
@Composable
internal actual fun ImageViewerPage(image: ImageViewerRequest, onDismiss: () -> Unit) {
    val context = LocalContext.current
    val loader = rememberRiffetImageLoader()
    val imageScope = LocalImageScope.current
    val preview = remember { image.bitmap?.let(::BitmapPainter) ?: image.preview?.asPainter(context) }
    // SubSamplingImage applies the transform itself. Switching auto-apply in its DisposableEffect
    // would transform the first tiled frame twice and replace the gesture target mid-pinch.
    val zoom = rememberZoomableState(zoomSpec = ZoomSpec(maxZoomFactor = IMAGE_VIEWER_MAX_SCALE), autoApplyTransformations = false)
    var actions by remember { mutableStateOf(image.showActions) }
    var attempt by remember { mutableIntStateOf(if (image.url != null && (preview == null || image.url.startsWith("data:"))) 1 else 0) }
    var original by remember { mutableStateOf<OriginalImage?>(null) }
    var failed by remember { mutableStateOf(false) }
    var progress by remember { mutableStateOf<Pair<Long, Long?>?>(null) }
    var save by remember { mutableStateOf(false) }

    // A zoom gesture is also a request for detail. Do not restart after a failed attempt.
    LaunchedEffect(Unit) {
        if (image.url != null && attempt == 0) {
            snapshotFlow { zoom.zoomFraction }.first { it != null && it > 0f }
            if (attempt == 0) attempt++
        }
    }
    LaunchedEffect(imageScope, attempt) {
        val url = image.url ?: return@LaunchedEffect
        if (attempt == 0) return@LaunchedEffect
        failed = false
        progress = null
        try {
            withOriginalImage(context, loader, url, (image.preview as? BitmapImage)?.bitmap?.asImageBitmap(),
                scope = imageScope, progress = { received, total -> progress = received to total },
            ) {
                original = it
                // A tile decoder can reject a file after its header passed validation.
                // Release and evict that snapshot before a retry opens it again.
                snapshotFlow { original }.first { value -> value == null }
                error("Image decode failed")
            }
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (_: Exception) {
            failed = true
            save = false
        }
    }

    val ready = original
    val saveFailed = stringResource(Res.string.timeline_image_save_failed)
    LaunchedEffect(save, ready) {
        if (!save || ready == null) return@LaunchedEffect
        val message = try {
            ready.save(image.label)
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (_: Exception) {
            saveFailed
        }
        save = false
        Toast.makeText(context, message, Toast.LENGTH_SHORT).show()
    }
    val load: () -> Unit = { attempt++ }
    val canLoad = image.url != null && (attempt == 0 || failed)
    val loading = attempt > 0 && !failed && ready == null
    val loadLabel = stringResource(if (failed) Res.string.timeline_retry else Res.string.timeline_image_original)
    val download: () -> Unit = {
        // Once the viewer has started reading, save those exact bytes. A second GET could
        // pick up a newer version of a project file or fail after the server disconnects.
        if (image.onDownload != null && canLoad) {
            image.onDownload.invoke()
            onDismiss()
        } else {
            save = true
            if (canLoad) load()
        }
    }
    Box(Modifier.fillMaxSize().background(Color.Black)) {
        val gestures = Modifier.fillMaxSize().zoomable(
            state = zoom,
            onClick = { onDismiss() },
            onLongClick = { actions = true },
            onDoubleClick = { state, tap ->
                if (state.contentTransformation.scaleMetadata.userZoom > 1.05f) state.resetZoom()
                else state.zoomBy(IMAGE_VIEWER_DOUBLE_TAP_SCALE, tap)
            },
        )
        Box(gestures) {
            val tiles = ready?.tiles
            val painter = remember(ready) { ready?.decoded?.asPainter(context) ?: preview }
            // Hold the last preview transform while the decoder changes from preview to original
            // pixel coordinates. Only reveal the tiles once the same viewport can be drawn.
            val position = remember(tiles) {
                if (tiles == null || preview == null) null else Snapshot.withoutReadObservation {
                    with(zoom.coordinateSystem) {
                        zoom.contentTransformation to contentBounds(false).rectIn(CoordinateSpace.Viewport).center
                    }
                }
            }
            var aligned by remember(tiles) { mutableStateOf(position == null) }
            val showTiles = tiles != null && aligned
            if (tiles != null) {
                val state = rememberSubSamplingImageState(tiles, zoom, errorReporter = remember(tiles) {
                    object : SubSamplingImageErrorReporter {
                        override fun onImageLoadingFailed(e: java.io.IOException, imageSource: SubSamplingImageSource) {
                            if (original !== ready) return
                            original = null
                            save = false
                        }
                    }
                })
                LaunchedEffect(state) {
                    if (position == null) return@LaunchedEffect
                    snapshotFlow { state.imageSize }.first { it != null }
                    try {
                        val scale = position.first.scaleMetadata.userZoom
                        if (scale > 1f) {
                            val factor = zoom.contentTransformation.scaleMetadata.userZoom
                            if (factor > 0f && factor != scale) zoom.zoomBy(scale / factor, animationSpec = snap())
                            val center = with(zoom.coordinateSystem) { contentBounds(false).rectIn(CoordinateSpace.Viewport).center }
                            zoom.panBy(position.second - center, snap())
                        }
                        // A non-bitmap Coil preview cannot be supplied as Telephoto's base tile.
                        if (image.preview !is BitmapImage) snapshotFlow { state.isImageDisplayedInFullQuality }.first { it }
                    } finally {
                        // A new user gesture can interrupt panBy.
                        aligned = true
                    }
                }
                SubSamplingImage(state, image.label.takeIf { showTiles }, Modifier.fillMaxSize().drawWithContent {
                    if (showTiles) drawContent()
                })
            } else if (painter != null) {
                zoom.setContentLocation(ZoomableContentLocation.scaledInsideAndCenterAligned(painter.intrinsicSize))
            }
            if (painter != null && !showTiles) {
                Image(painter, image.label, Modifier.fillMaxSize().graphicsLayer {
                    val transform = position?.first ?: zoom.contentTransformation
                    scaleX = transform.scale.scaleX
                    scaleY = transform.scale.scaleY
                    translationX = transform.offset.x
                    translationY = transform.offset.y
                    transformOrigin = transform.transformOrigin
                }, contentScale = ContentScale.Inside)
            }
        }
        // Keep the controls and the gesture target stationary. Fast loads never draw an indicator.
        if (loading || save) {
            AnimatedVisibility(
                visible = rememberSlowLoading(active = true),
                modifier = Modifier.align(Alignment.Center),
                enter = LocalRiffetPageMotion.current.reveal(),
            ) {
                val metrics = LocalInterfaceStyle.current.metrics
                val transfer = if (loading) progress else null
                val percent = transfer?.let { downloadPercent(it.first, it.second) }
                val label = percent?.let { "$it%" } ?: transfer?.first?.takeIf { it > 0 }?.let(::formatBytes)
                Box(
                    Modifier.background(Color.Black.copy(alpha = 0.65f), CircleShape).padding(metrics.controlInset),
                    contentAlignment = Alignment.Center,
                ) {
                    if (percent != null) {
                        RiffetProgressIndicator(Modifier.size(metrics.controlHeight), color = Color.White,
                            strokeWidth = metrics.focusWidth, progress = percent / 100f)
                        Text(label.orEmpty(), style = TimelineTheme.type.caption, color = Color.White)
                    } else {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.controlInset)) {
                            RiffetProgressIndicator(Modifier.size(metrics.iconSize), color = Color.White, strokeWidth = metrics.focusWidth)
                            if (label != null) Text(label, style = TimelineTheme.type.caption, color = Color.White)
                        }
                    }
                }
            }
        }
        ImageViewerInfoBar(onDismiss, Modifier.align(Alignment.BottomCenter)) {
            Box(Modifier.weight(1f)) {
                if (canLoad) ViewerAction(loadLabel, load)
            }
            if (image.url != null) ViewerAction(stringResource(Res.string.timeline_download), download, RiffetIcons.Download, enabled = !save)
            ViewerAction(stringResource(Res.string.timeline_more_actions), { actions = true }, RiffetIcons.Ellipsis)
        }
        if (failed && preview == null) Text(stringResource(Res.string.timeline_image_load_failed),
            Modifier.align(Alignment.Center), color = Color.White, style = TimelineTheme.type.caption)
    }
    if (actions) {
        var metadata by remember { mutableStateOf<AttachmentMetadata?>(null) }
        LaunchedEffect(image.attachmentId, ready) {
            val id = image.attachmentId ?: return@LaunchedEffect
            if (ready == null && (image.bytes == null || image.dimensions == null)) metadata = fetchAttachmentMetadata(id)
        }
        val dimensions = ready?.dimensions ?: image.dimensions ?: imageDimensions(metadata?.width, metadata?.height)
            ?: image.bitmap?.let { "${it.width} × ${it.height}" }
        val facts = listOfNotNull(dimensions, ready?.mime ?: metadata?.mimeType ?: image.detail,
            (ready?.bytes ?: metadata?.size ?: image.bytes)?.let(::formatBytes))
        ImageActions(
            info = listOf(image.label, facts.joinToString(" · ")).filter { it.isNotBlank() }.joinToString("\n"),
            loadLabel = loadLabel,
            onLoad = if (canLoad) load else null,
            onDownload = if (image.url != null && !save) download else null,
            onDismiss = { actions = false },
        )
    }
}

@Suppress("DEPRECATION")
@Composable
private fun ImageActions(
    info: String,
    loadLabel: String,
    onLoad: (() -> Unit)?,
    onDownload: (() -> Unit)?,
    onDismiss: () -> Unit,
) {
    val clipboard = LocalClipboardManager.current
    PickerOverlay(title = stringResource(Res.string.timeline_image_info), onDismiss = onDismiss) {
        val host = LocalPickerHost.current
        val metrics = LocalInterfaceStyle.current.metrics
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState())) {
            Text(info, modifier = Modifier.padding(horizontal = metrics.pageInset, vertical = metrics.controlInset),
                style = TimelineTheme.type.body, color = LocalRiffetColors.current.fg)
            if (onLoad != null) SheetActionRow(loadLabel, RiffetIcons.Image, onClick = { host?.dismiss?.invoke(); onLoad() })
            if (onDownload != null) SheetActionRow(stringResource(Res.string.timeline_download), RiffetIcons.Download,
                onClick = { host?.dismiss?.invoke(); onDownload() })
            SheetActionRow(stringResource(Res.string.timeline_image_copy_info), RiffetIcons.Copy,
                onClick = { clipboard.setText(AnnotatedString(info)); host?.dismiss?.invoke() })
        }
    }
}
