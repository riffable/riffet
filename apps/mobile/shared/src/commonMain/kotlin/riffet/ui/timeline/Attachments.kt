package riffet.ui.timeline

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import io.ktor.http.encodeURLPathPart
import org.jetbrains.compose.resources.stringResource
import riffet.core.UserAttachment
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.platform.AttachmentMetadata
import riffet.ui.platform.RiffetImageAuth
import riffet.ui.platform.fetchAttachmentMetadata
import riffet.ui.preview.PlatformPdfPreview
import riffet.ui.preview.htmlPreviewSupported
import riffet.ui.preview.nativePdfSupported
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.timeline_attachment
import riffet_mobile.shared.generated.resources.timeline_close
import riffet_mobile.shared.generated.resources.timeline_collapse
import riffet_mobile.shared.generated.resources.timeline_download
import riffet_mobile.shared.generated.resources.timeline_image
import riffet_mobile.shared.generated.resources.timeline_more_files
import riffet_mobile.shared.generated.resources.timeline_preview_failed
import riffet_mobile.shared.generated.resources.timeline_unknown_type

/*
 * Layered attachment gallery for sent user messages (`docs/design/user-message-and-composer.md` §5.1–§5.2).
 *
 * Images and non-image files are always partitioned into separate rows so thumbnails never mix on
 * the same baseline as 44dp file cards.
 */

/** Uniform square tile size for 2–3 images. */
private const val GALLERY_MEDIUM_TILE = 96

/** Compact 3-column grid tile sizes for 4+ images. */
private const val GALLERY_COMPACT_TILE = 80
private const val GALLERY_COMPACT_TILE_NARROW = 72

/** Maximum visible image tiles before the 6th tile shows `+N`. */
private const val MAX_VISIBLE_IMAGES = 6

/** Maximum visible file cards before collapsing behind an expand button. */
private const val MAX_VISIBLE_FILES = 4

/** Long edge of a lone image: extreme ratios are cropped, never squeezed. */
private const val SINGLE_LONG_EDGE = 240

/** Aspect ratios outside this band are cropped to keep a usable box. */
private const val MIN_RATIO = 0.25
private const val MAX_RATIO = 4.0

private const val METADATA_CACHE_LIMIT = 200
private val attachmentMetadataCache = LinkedHashMap<String, AttachmentMetadata>()

private fun cachedAttachmentMetadata(id: String): AttachmentMetadata? = attachmentMetadataCache[id]

private fun rememberAttachmentMetadata(id: String, value: AttachmentMetadata) {
    if (attachmentMetadataCache.size >= METADATA_CACHE_LIMIT) {
        val oldest = attachmentMetadataCache.keys.firstOrNull()
        if (oldest != null) attachmentMetadataCache.remove(oldest)
    }
    attachmentMetadataCache[id] = value
}

/** Where the crop keeps the content: the top of a tall image, the left of a wide one. */
internal data class ImageBox(val width: Dp, val height: Dp, val alignment: Alignment)

/**
 * One image's box: [tile] crops to a square of [tileSize], otherwise the natural ratio is honoured
 * inside the clamp band.
 */
internal fun imageBox(
    tile: Boolean,
    width: Long?,
    height: Long?,
    tileSize: Dp = GALLERY_MEDIUM_TILE.dp,
): ImageBox {
    if (tile) return ImageBox(tileSize, tileSize, Alignment.Center)
    val declaredWidth = pixelEdge(width)
    val declaredHeight = pixelEdge(height)
    if (declaredWidth == null || declaredHeight == null) {
        return ImageBox(SINGLE_LONG_EDGE.dp, SINGLE_LONG_EDGE.dp, Alignment.Center)
    }
    val natural = declaredWidth.toDouble() / declaredHeight.toDouble()
    val ratio = natural.coerceIn(MIN_RATIO, MAX_RATIO)
    val boxWidth = if (ratio >= 1.0) SINGLE_LONG_EDGE.toDouble() else SINGLE_LONG_EDGE * ratio
    val boxHeight = if (ratio >= 1.0) SINGLE_LONG_EDGE / ratio else SINGLE_LONG_EDGE.toDouble()
    // Never upscale past the original pixels; a small screenshot stays small and crisp.
    val scale = minOf(1.0, declaredWidth / boxWidth, declaredHeight / boxHeight)
    return ImageBox(
        width = maxOf(1L, kotlin.math.round(boxWidth * scale).toLong()).toInt().dp,
        height = maxOf(1L, kotlin.math.round(boxHeight * scale).toLong()).toInt().dp,
        alignment = when {
            natural < MIN_RATIO -> Alignment.TopCenter
            natural > MAX_RATIO -> Alignment.CenterStart
            else -> Alignment.Center
        },
    )
}

internal fun isImageAttachmentReceipt(attachment: UserAttachment): Boolean {
    val mime = attachment.mimeType
    if (mime != null) return mime.startsWith("image/", ignoreCase = true)
    if (attachment.type == "image") return true
    return attachment.type != "file" && !attachment.id.isNullOrEmpty()
}

internal fun imageAttachmentCount(attachments: List<UserAttachment>): Int =
    attachments.count(::isImageAttachmentReceipt)

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun MessageAttachments(attachments: List<UserAttachment>) {
    if (attachments.isEmpty()) return
    val metrics = LocalInterfaceStyle.current.metrics
    val layerGap = metrics.controlInset
    val files = LocalFileAccess.current
    val (imageAttachments, fileAttachments) = remember(attachments, files != null) {
        attachments.partition { attachment ->
            isImageAttachmentReceipt(attachment) &&
                (!attachment.id.isNullOrEmpty() || (attachment.path != null && files != null))
        }
    }

    Column(
        modifier = Modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.End,
        verticalArrangement = Arrangement.spacedBy(layerGap),
    ) {
        if (imageAttachments.isNotEmpty()) {
            ImageAttachmentGallery(imageAttachments)
        }
        if (fileAttachments.isNotEmpty()) {
            FileAttachmentGroup(fileAttachments)
        }
    }
}

// design-rules: allow §5.1 gallery compact-grid narrow screen breakpoint
private val GalleryNarrowBreakpoint = 260.dp

@Composable
private fun ImageAttachmentGallery(images: List<UserAttachment>) {
    val metrics = LocalInterfaceStyle.current.metrics
    val tileGap = metrics.controlInset
    val compactGap = metrics.controlInset / 2
    val count = images.size
    when {
        count == 1 -> {
            AttachmentView(attachment = images.first(), tile = false, tileSize = SINGLE_LONG_EDGE.dp)
        }
        count <= 3 -> {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(tileGap, Alignment.End),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                images.forEach { attachment ->
                    AttachmentView(attachment = attachment, tile = true, tileSize = GALLERY_MEDIUM_TILE.dp)
                }
            }
        }
        else -> {
            val visible = remember(images) { images.take(MAX_VISIBLE_IMAGES) }
            val overflow = (count - MAX_VISIBLE_IMAGES).takeIf { it > 0 }
            BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
                val tileSize = if (maxWidth < GalleryNarrowBreakpoint) GALLERY_COMPACT_TILE_NARROW.dp else GALLERY_COMPACT_TILE.dp
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalAlignment = Alignment.End,
                    verticalArrangement = Arrangement.spacedBy(compactGap),
                ) {
                    visible.chunked(3).forEachIndexed { rowIndex, rowItems ->
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(compactGap, Alignment.End),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            rowItems.forEachIndexed { colIndex, attachment ->
                                val flatIndex = rowIndex * 3 + colIndex
                                val tileOverlay = if (flatIndex == MAX_VISIBLE_IMAGES - 1) overflow else null
                                AttachmentView(
                                    attachment = attachment,
                                    tile = true,
                                    tileSize = tileSize,
                                    overlayCount = tileOverlay,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun FileAttachmentGroup(fileAttachments: List<UserAttachment>) {
    val keySeed = remember(fileAttachments) {
        fileAttachments.joinToString("|") { it.id ?: it.path ?: it.name }
    }
    var expanded by rememberSaveable(keySeed) { mutableStateOf(false) }
    val hiddenCount = (fileAttachments.size - MAX_VISIBLE_FILES).coerceAtLeast(0)
    val visible = if (expanded || hiddenCount == 0) fileAttachments else fileAttachments.take(MAX_VISIBLE_FILES)
    val colors = TimelineTheme.colors
    val surfaces = LocalRiffetSurfaces.current
    val style = LocalInterfaceStyle.current
    val metrics = style.metrics
    val shape = RoundedCornerShape(style.controlRadius)
    val cardGap = metrics.controlInset
    val compactGap = metrics.controlInset / 2

    Column(
        modifier = Modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.End,
        verticalArrangement = Arrangement.spacedBy(cardGap),
    ) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(cardGap, Alignment.End),
            verticalArrangement = Arrangement.spacedBy(cardGap),
            modifier = Modifier.fillMaxWidth(),
        ) {
            visible.forEach { attachment ->
                AttachmentView(attachment = attachment, tile = false, tileSize = GALLERY_MEDIUM_TILE.dp)
            }
        }
        if (hiddenCount > 0) {
            val label = if (expanded) {
                stringResource(Res.string.timeline_collapse)
            } else {
                stringResource(Res.string.timeline_more_files, hiddenCount)
            }
            Box(
                modifier = Modifier
                    .heightIn(min = metrics.chipHeight)
                    .clip(shape)
                    .background(surfaces.card)
                    .border(1.dp, colors.line, shape)
                    .clickable(role = Role.Button, onClickLabel = label) { expanded = !expanded }
                    .padding(horizontal = metrics.controlInset, vertical = compactGap),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = label,
                    style = TimelineTheme.type.caption.copy(fontFeatureSettings = "tnum"),
                    color = colors.fg2,
                )
            }
        }
    }
}

@Composable
private fun AttachmentView(
    attachment: UserAttachment,
    tile: Boolean,
    tileSize: Dp,
    overlayCount: Int? = null,
) {
    val designMetrics = LocalInterfaceStyle.current.metrics
    val id = attachment.id
    var metadata by remember(attachment, id) {
        mutableStateOf(id?.let(::cachedAttachmentMetadata))
    }
    val needsType = attachment.mimeType == null && attachment.type != "image" && !id.isNullOrEmpty()
    val wantsFileSize = !isImageAttachmentReceipt(attachment) && !id.isNullOrEmpty() && metadata == null
    LaunchedEffect(attachment, id) {
        if ((!needsType && !wantsFileSize) || id.isNullOrEmpty()) return@LaunchedEffect
        cachedAttachmentMetadata(id)?.let {
            metadata = it
            return@LaunchedEffect
        }
        val fetched = fetchAttachmentMetadata(id)
        if (fetched != null) {
            rememberAttachmentMetadata(id, fetched)
            metadata = fetched
        }
    }
    val mimeType = metadata?.mimeType ?: attachment.mimeType
    // The web shows "附件" when the metadata name is just the id.
    val rawName = metadata?.name ?: attachment.name
    val name = if (rawName == id) stringResource(Res.string.timeline_attachment) else rawName

    val files = LocalFileAccess.current
    val path = attachment.path
    val isImage = mimeType?.startsWith("image/", ignoreCase = true)
        ?: (attachment.type == "image" || (needsType && attachment.type != "file"))
    // Uploaded images keep their stable id; a native CLI path is read through the project route.
    val imageSource = when {
        !id.isNullOrEmpty() -> ImageSource.Remote(id)
        path != null && files != null -> ImageSource.ProjectFile(files.projectId, path)
        else -> null
    }
    val download = files?.downloadAttachment?.takeIf { files.canDownload && !id.isNullOrEmpty() }
    val pdf = mimeType?.substringBefore(';').equals("application/pdf", ignoreCase = true) || rawName.endsWith(".pdf", ignoreCase = true)
    val pdfApi = if (pdf && nativePdfSupported) RiffetImageAuth.activeApi() else null
    val canPreview = if (pdf) pdfApi != null else htmlPreviewSupported
    var preview by remember(id) { mutableStateOf(false) }
    var pdfFailed by remember(id, preview) { mutableStateOf(false) }

    if (imageSource != null && isImage) {
        // Image geometry comes from the receipt, so delayed pixel dimensions do not resize a thumbnail.
        val box = remember(attachment, tile, tileSize) { imageBox(tile, attachment.width, attachment.height, tileSize) }
        AttachmentImage(
            box = box,
            source = imageSource,
            label = name,
            detail = mimeType ?: attachment.type.orEmpty(),
            dimensions = imageDimensions(metadata?.width ?: attachment.width, metadata?.height ?: attachment.height),
            bytes = metadata?.size,
            onDownload = when {
                download != null && id != null -> ({ download(id, name) })
                imageSource is ImageSource.ProjectFile && files?.canDownload == true -> ({ files.download(imageSource.path) })
                else -> null
            },
            overlayCount = overlayCount,
        )
    } else {
        val openAction: (() -> Unit)? = when {
            canPreview && !id.isNullOrEmpty() -> ({ preview = true })
            download != null && !id.isNullOrEmpty() -> ({ download(id, name) })
            else -> null
        }
        AttachmentFileCard(
            name = name,
            mimeType = mimeType,
            sizeBytes = metadata?.size,
            onClick = openAction,
        )
    }
    if (preview && !id.isNullOrEmpty()) {
        Dialog(onDismissRequest = { preview = false }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
            Column(Modifier.fillMaxSize().background(TimelineTheme.colors.bg).padding(designMetrics.rowPadding), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    Text(name, Modifier.weight(1f), style = TimelineTheme.type.body, color = TimelineTheme.colors.fg, maxLines = 1)
                    Chip(stringResource(Res.string.timeline_close), onClick = { preview = false })
                }
                Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                    if (pdfApi != null && !pdfFailed) {
                        PlatformPdfPreview(pdfApi, projectId = null, path = id, version = id, modifier = Modifier.fillMaxSize()) { pdfFailed = true }
                    } else if (pdf) {
                        Text(stringResource(Res.string.timeline_preview_failed), color = TimelineTheme.colors.fg)
                    } else {
                        ServerContentPreview("/api/attachments/${id.encodeURLPathPart()}", modifier = Modifier.fillMaxSize())
                    }
                }
                if (download != null) Chip(stringResource(Res.string.timeline_download), onClick = { download(id, name) })
            }
        }
    }
}

/** The agent's own image block: inline data or the server's session blob path. */
@Composable
internal fun ImageRow(src: String) {
    val mimeType = src.substringAfter("data:", "").substringBefore(";").takeIf { it.startsWith("image/") }
    val source = when {
        src.startsWith("/api/") -> ImageSource.ServerPath(src)
        src.startsWith("http://", ignoreCase = true) || src.startsWith("https://", ignoreCase = true) -> ImageSource.Web(src)
        else -> ImageSource.DataUrl(src)
    }
    AttachmentImage(
        box = imageBox(tile = false, width = null, height = null),
        source = source,
        label = stringResource(Res.string.timeline_image),
        detail = mimeType ?: stringResource(Res.string.timeline_unknown_type),
    )
}
