package riffet.ui.composer

import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil3.compose.AsyncImagePainter
import io.ktor.http.encodeURLPathPart
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.Attachment
import riffet.contracts.IMAGE_DISPLAY_EDGE_PX_PHONE
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.gesture.riffetHorizontalScroll
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.platform.LocalImageScope
import riffet.ui.platform.RiffetImageAuth
import riffet.ui.platform.rememberRiffetPainter
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.timeline.AttachmentFileCard
import riffet.ui.timeline.imageUrlWithEdge
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.composer_attachment_upload_failed
import riffet_mobile.shared.generated.resources.composer_remove_attachment
import riffet_mobile.shared.generated.resources.session_cancel
import riffet_mobile.shared.generated.resources.session_retry

@Composable
internal fun UploadRow(batch: UploadBatch) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val item = batch.current
    Row(
        Modifier.fillMaxWidth().padding(horizontal = metrics.controlInset),
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(item.name, color = colors.fg2, style = type.caption, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (batch.failed) Text(stringResource(Res.string.composer_attachment_upload_failed), style = type.caption, color = colors.danger)
        }
        if (batch.failed) {
            IconAction(RiffetIcons.Refresh, stringResource(Res.string.session_retry), true, { batch.failed = false })
        } else if (item is ChatPick.File && item.size > 0) {
            Text("${batch.sent * 100 / item.size}%", style = type.caption, color = colors.fg2)
        }
        IconAction(RiffetIcons.Close, stringResource(Res.string.session_cancel), true, batch.cancel)
    }
}

// design-rules: allow §5.1 specifies 64dp draft image tile
internal val ComposerImageTileSize = 64.dp
// design-rules: allow §5.2 caps draft file rail to two card rows (96dp)
private val ComposerFileRailMaxHeight = 96.dp

/**
 * Layered draft attachment tray (`docs/design/user-message-and-composer.md` §5.1–§5.2):
 * - Row 1: horizontal scrollable 64dp image thumbnail rail with >= 44dp close hit target;
 * - Row 2: non-image files rendered as shared 44dp [AttachmentFileCard] items.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun AttachmentChips(
    attachments: List<Attachment>,
    thumbnails: Map<String, ImageBitmap>,
    onRemove: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val motion = LocalRiffetMotion.current
    val colors = LocalRiffetColors.current
    val surfaces = LocalRiffetSurfaces.current
    val style = LocalInterfaceStyle.current
    val metrics = style.metrics
    val imageShape = RoundedCornerShape(style.rowRadius)
    val itemGap = metrics.controlInset
    val tightGap = metrics.controlInset / 2
    val removeLabel = stringResource(Res.string.composer_remove_attachment)
    val (images, files) = remember(attachments) {
        attachments.partition { it.mimeType.startsWith("image/", ignoreCase = true) }
    }

    Column(
        modifier = modifier.fillMaxWidth().animateContentSize(motion.spatial()),
        verticalArrangement = Arrangement.spacedBy(itemGap),
    ) {
        if (images.isNotEmpty()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .riffetHorizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(itemGap),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                images.forEach { attachment ->
                    val thumbnail = thumbnails[attachment.id]
                    Box(modifier = Modifier.size(ComposerImageTileSize)) {
                        Box(
                            modifier = Modifier
                                .fillMaxSize()
                                .clip(imageShape)
                                .background(surfaces.card)
                                .border(metrics.hairlineWidth / 2, colors.line, imageShape),
                            contentAlignment = Alignment.Center,
                        ) {
                            if (thumbnail != null) {
                                Image(
                                    bitmap = thumbnail,
                                    contentDescription = attachment.name,
                                    contentScale = ContentScale.Crop,
                                    modifier = Modifier.fillMaxSize(),
                                )
                            } else {
                                ComposerRemoteThumbnail(
                                    attachmentId = attachment.id,
                                    name = attachment.name,
                                )
                            }
                        }
                        // >= 44dp touch target anchored to top-right over a compact visible badge.
                        Box(
                            modifier = Modifier
                                .align(Alignment.TopEnd)
                                .size(metrics.controlHeight)
                                .clickable(
                                    role = Role.Button,
                                    onClickLabel = removeLabel,
                                ) { onRemove(attachment.id) },
                            contentAlignment = Alignment.TopEnd,
                        ) {
                            Box(
                                modifier = Modifier
                                    .padding(tightGap)
                                    .size(metrics.iconSize)
                                    .clip(CircleShape)
                                    .background(Color.Black.copy(alpha = 0.65f)),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    imageVector = RiffetIcons.Close,
                                    contentDescription = removeLabel,
                                    tint = Color.White,
                                    modifier = Modifier.size(metrics.smallIconSize),
                                )
                            }
                        }
                    }
                }
            }
        }
        if (files.isNotEmpty()) {
            FlowRow(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = ComposerFileRailMaxHeight)
                    .verticalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(itemGap),
                verticalArrangement = Arrangement.spacedBy(itemGap),
            ) {
                files.forEach { attachment ->
                    AttachmentFileCard(
                        name = attachment.name,
                        mimeType = attachment.mimeType,
                        sizeBytes = attachment.size,
                        onRemove = { onRemove(attachment.id) },
                        removeLabel = removeLabel,
                    )
                }
            }
        }
    }
}

/**
 * Fallback thumbnail for restored drafts whose in-memory local [ImageBitmap] is gone:
 * fetches the uploaded attachment preview at the 64dp cropped tile resolution via Coil.
 */
@Composable
private fun ComposerRemoteThumbnail(
    attachmentId: String,
    name: String,
) {
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    val scope = LocalImageScope.current
    val tilePx = with(LocalDensity.current) { ComposerImageTileSize.roundToPx().coerceAtLeast(1) }
    var base by remember(scope) { mutableStateOf(RiffetImageAuth.knownBaseUrl()) }
    LaunchedEffect(scope) {
        base = runCatching { RiffetImageAuth.baseUrl() }.getOrNull()
    }
    val url = remember(base, attachmentId) {
        if (attachmentId.isBlank()) return@remember null
        val origin = base?.trimEnd('/')?.takeIf { it.isNotBlank() } ?: return@remember null
        val path = RiffetImageAuth.resolvePath("/api/attachments/${attachmentId.encodeURLPathPart()}")
        runCatching { imageUrlWithEdge("$origin$path", IMAGE_DISPLAY_EDGE_PX_PHONE) }.getOrNull()
    }
    val painter = rememberRiffetPainter(url, tilePx, tilePx, crop = true, preview = true)
    val state by key(painter) { painter.state.collectAsState() }
    if (state.painter != null && state !is AsyncImagePainter.State.Error) {
        Image(
            painter = painter,
            contentDescription = name,
            contentScale = ContentScale.Crop,
            modifier = Modifier.fillMaxSize(),
        )
    } else {
        Icon(
            imageVector = RiffetIcons.Image,
            contentDescription = name,
            tint = colors.fg3,
            modifier = Modifier.size(metrics.iconSize),
        )
    }
}
