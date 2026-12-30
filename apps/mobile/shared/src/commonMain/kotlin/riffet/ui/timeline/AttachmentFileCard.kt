package riffet.ui.timeline

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.theme.RiffetColors
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.files.formatBytes
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.composer_remove_attachment
import riffet_mobile.shared.generated.resources.timeline_file

// design-rules: allow §5.2 specifies fixed 148–220dp structured file card width bounds
private val FileCardMinWidth = 148.dp
// design-rules: allow §5.2 specifies fixed 148–220dp structured file card width bounds
private val FileCardMaxWidth = 220.dp

/**
 * Shared 44dp two-line structured file card for both Composer and UserMessage
 * (`docs/design/user-message-and-composer.md` §5.2).
 */
@Composable
internal fun AttachmentFileCard(
    name: String,
    mimeType: String? = null,
    sizeBytes: Long? = null,
    subtitle: String? = null,
    onClick: (() -> Unit)? = null,
    onRemove: (() -> Unit)? = null,
    removeLabel: String? = null,
    modifier: Modifier = Modifier,
) {
    val colors = LocalRiffetColors.current
    val surfaces = LocalRiffetSurfaces.current
    val type = LocalRiffetTypography.current
    val style = LocalInterfaceStyle.current
    val metrics = style.metrics
    val shape = RoundedCornerShape(style.rowRadius)
    val badgeShape = RoundedCornerShape(metrics.iconTileRadius)
    val compactGap = metrics.controlInset / 2

    val category = remember(name, mimeType) { classifyFileCategory(name, mimeType) }
    val (stem, ext) = remember(name) { splitFilenameForDisplay(name) }
    val extBadge = remember(ext) { if (ext.isNotEmpty()) ext.substring(1).uppercase() else "" }
    val fallbackKind = stringResource(Res.string.timeline_file)
    val metaLine = subtitle ?: remember(extBadge, sizeBytes, fallbackKind) {
        buildList {
            add(extBadge.ifEmpty { fallbackKind })
            if (sizeBytes != null && sizeBytes >= 0L) add(formatBytes(sizeBytes))
        }.joinToString(" · ")
    }
    val (badgeBg, badgeTint) = fileCategoryBadgeColors(colors)
    val badgeIcon = fileCategoryIcon(category)

    val titleStyle = type.caption.copy(fontWeight = FontWeight.Medium)
    val metaStyle = type.caption.copy(fontFeatureSettings = "tnum")

    Row(
        modifier = modifier
            .heightIn(min = metrics.controlHeight)
            .widthIn(min = FileCardMinWidth, max = FileCardMaxWidth)
            .clip(shape)
            .background(surfaces.card)
            .border(1.dp, colors.line, shape),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            modifier = Modifier
                .weight(1f, fill = false)
                .then(
                    if (onClick != null) {
                        Modifier.clickable(role = Role.Button, onClickLabel = name, onClick = onClick)
                    } else {
                        Modifier
                    },
                )
                .padding(
                    start = metrics.controlInset,
                    end = if (onRemove != null) compactGap else metrics.controlInset,
                    top = compactGap,
                    bottom = compactGap,
                ),
            horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                modifier = Modifier
                    .size(metrics.inlineControlHeight)
                    .clip(badgeShape)
                    .background(badgeBg),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = badgeIcon,
                    contentDescription = null,
                    tint = badgeTint,
                    modifier = Modifier.size(metrics.smallIconSize),
                )
            }
            Column(
                modifier = Modifier.weight(1f, fill = false),
                verticalArrangement = Arrangement.Center,
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = stem,
                        style = titleStyle,
                        color = colors.fg,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (ext.isNotEmpty()) {
                        Text(
                            text = ext,
                            style = titleStyle,
                            color = colors.fg,
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                }
                Text(
                    text = metaLine,
                    style = metaStyle,
                    color = colors.fg3,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (onRemove != null) {
            val resolvedRemoveLabel = removeLabel ?: stringResource(Res.string.composer_remove_attachment)
            Box(
                modifier = Modifier
                    .size(metrics.controlHeight)
                    .clickable(
                        role = Role.Button,
                        onClickLabel = resolvedRemoveLabel,
                        onClick = onRemove,
                    ),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = RiffetIcons.Close,
                    contentDescription = resolvedRemoveLabel,
                    tint = colors.fg3,
                    modifier = Modifier.size(metrics.smallIconSize),
                )
            }
        }
    }
}

private fun fileCategoryIcon(category: FileCategory): ImageVector = when (category) {
    FileCategory.PDF -> RiffetIcons.FileText
    FileCategory.DOC -> RiffetIcons.FilePenLine
    FileCategory.CODE -> RiffetIcons.Terminal
    FileCategory.SHEET -> RiffetIcons.LayoutGrid
    FileCategory.ARCHIVE -> RiffetIcons.Archive
    FileCategory.AUDIO -> RiffetIcons.Mic
    FileCategory.VIDEO -> RiffetIcons.Eye
    FileCategory.GENERIC -> RiffetIcons.Layers
}

private fun fileCategoryBadgeColors(colors: RiffetColors): Pair<Color, Color> =
    colors.bgMuted to colors.fg3
