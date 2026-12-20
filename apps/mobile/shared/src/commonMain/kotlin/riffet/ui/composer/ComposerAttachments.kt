package riffet.ui.composer

import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.Attachment
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.*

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

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun AttachmentChips(
    attachments: List<Attachment>,
    thumbnails: Map<String, ImageBitmap>,
    onRemove: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val motion = LocalRiffetMotion.current
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    FlowRow(
        modifier = modifier.fillMaxWidth().animateContentSize(motion.spatial()),
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 3),
        verticalArrangement = Arrangement.spacedBy(metrics.controlInset / 3),
    ) {
        attachments.forEach { attachment ->
            val thumbnail = thumbnails[attachment.id]
            Row(
                modifier = Modifier
                    .background(if (LocalInterfaceStyle.current.components.composer.tonal) LocalRiffetSurfaces.current.card else LocalRiffetSurfaces.current.press, RoundedCornerShape(LocalInterfaceStyle.current.controlRadius))
                    .padding(start = 6.dp, end = 2.dp, top = 2.dp, bottom = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (thumbnail != null) {
                    Image(
                        bitmap = thumbnail,
                        contentDescription = null,
                        modifier = Modifier.size(metrics.iconSize).background(colors.bg, RoundedCornerShape(metrics.controlRadius / 2)),
                    )
                } else {
                    Icon(
                        if (attachment.mimeType.startsWith("image/")) RiffetIcons.Image else RiffetIcons.Message,
                        contentDescription = null,
                        tint = colors.fg3,
                        modifier = Modifier.size(14.dp),
                    )
                }
                Spacer(Modifier.width(6.dp))
                Text(
                    text = attachment.name,
                    style = typography.caption,
                    color = colors.fg2,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.width(120.dp),
                )
                IconAction(
                    icon = RiffetIcons.Close,
                    description = stringResource(Res.string.composer_remove_attachment),
                    enabled = true,
                    onClick = { onRemove(attachment.id) },
                    size = 28.dp,
                )
            }
        }
    }
}
