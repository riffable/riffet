package riffet.ui.design

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import riffet.ui.icons.Icon
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.ParentDataModifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography

/** Grouped cards' corner. */
internal val GroupShape: RoundedCornerShape
    @Composable get() = RoundedCornerShape(LocalInterfaceStyle.current.groupRadius)

/** The page inset of a grouped card, and of its title. */
internal val GroupInset
    @Composable get() = LocalInterfaceStyle.current.metrics.groupInset

/**
 * A group's label above its card, aligned with the rows' text: 13 / 500 in the text colour (mobile.md §1.1), or the
 * third tone where the style marks sections with its accent instead. [value] is a fact about the whole group at the
 * line's end, in the rows' value size and tone (the settings home's server name, mobile.md §2.4).
 */
@Composable
internal fun GroupTitle(text: String, modifier: Modifier = Modifier, value: String? = null, action: (@Composable () -> Unit)? = null) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val heading = !LocalInterfaceStyle.current.components.lists.accentSections
    Row(
        modifier.fillMaxWidth().padding(start = GroupInset + metrics.rowPadding, end = GroupInset + if (action != null) (metrics.controlInset / 4) else metrics.rowPadding, top = metrics.sectionGap, bottom = (metrics.controlInset / 2)),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text, style = LocalRiffetTypography.current.footnote, color = if (heading) colors.fg else colors.fg3,
            fontWeight = if (heading) riffet.ui.theme.EmphasisWeight else null, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
        if (!value.isNullOrEmpty()) Text(value, style = LocalRiffetTypography.current.bodySmall, color = colors.fg3, maxLines = 1,
            overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(start = metrics.controlInset).widthIn(max = metrics.menuMaxWidth * 0.4f))
        action?.invoke()
    }
}

/** A note under a group, for the one fact a reader cannot infer from the rows. */
@Composable
internal fun GroupFootnote(text: String, modifier: Modifier = Modifier) {
    val metrics = LocalInterfaceStyle.current.metrics
    Text(
        text,
        style = LocalRiffetTypography.current.caption,
        color = LocalRiffetColors.current.fg3,
        modifier = modifier.fillMaxWidth().padding(start = GroupInset + metrics.rowPadding, end = GroupInset + metrics.rowPadding, top = (metrics.controlInset / 2)),
    )
}

/**
 * A grouped card: rows on one rounded surface with hairlines between them, each hairline starting
 * where its row's text does (see [GroupRow]'s leading slot). Clips, so a row's press highlight
 * follows the corners.
 */
@Composable
internal fun Group(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    GroupRows(modifier.fillMaxWidth().padding(horizontal = GroupInset).cardEdge(GroupShape).clip(GroupShape)
        .background(materialContentBackground(surfaces.card)), content)
}

/**
 * A [Group]'s rows and the hairlines between them, without the card. A set of rows that has to be one
 * node inside the card (a radio group's `selectableGroup`) is laid out with this, so its rows keep
 * the lines a plain column would drop.
 */
@Composable
internal fun GroupRows(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    val metrics = LocalInterfaceStyle.current.metrics
    val hairline = surfaces.hairline
    val drawDividers = LocalInterfaceStyle.current.components.lists.dividers
    // Row tops and their hairline insets, recorded during layout and drawn right after it.
    val dividers = remember { DividerPlan() }
    Layout(
        content = content,
        modifier = modifier
            .drawWithContent {
                drawContent()
                for (i in 0 until if (drawDividers) dividers.count else 0) {
                    val y = dividers.tops[i].toFloat()
                    drawLine(hairline, Offset(dividers.insets[i].toFloat(), y), Offset(size.width, y), strokeWidth = metrics.hairlineWidth.toPx())
                }
            },
    ) { measurables, constraints ->
        val placeables = measurables.map { it.measure(constraints.copy(minHeight = 0)) }
        val height = placeables.sumOf { it.height }
        layout(constraints.maxWidth, height) {
            // Reset here, not in measure: placement can run again without a remeasure.
            dividers.reset(placeables.size)
            var y = 0
            // Only between rows that take room: a collapsed AnimatedVisibility or a dialog's empty
            // slot must not leave a hairline behind.
            var seen = false
            placeables.forEachIndexed { index, placeable ->
                if (placeable.height > 0) {
                    if (seen) dividers.add(y, ((measurables[index].parentData as? GroupInsetData)?.inset ?: metrics.rowPadding).roundToPx())
                    seen = true
                }
                placeable.place(0, y)
                y += placeable.height
            }
        }
    }
}

private class DividerPlan {
    var tops = IntArray(8); var insets = IntArray(8); var count = 0
    fun reset(capacity: Int) { if (tops.size < capacity) { tops = IntArray(capacity); insets = IntArray(capacity) }; count = 0 }
    fun add(top: Int, inset: Int) { tops[count] = top; insets[count] = inset; count++ }
}

private class GroupInsetData(val inset: Dp) : ParentDataModifier {
    override fun Density.modifyParentData(parentData: Any?): Any = this@GroupInsetData
}

/** Where the hairline above this row starts inside a [Group]. */
internal fun Modifier.groupDividerInset(inset: Dp): Modifier = this.then(GroupInsetData(inset))

/**
 * A white glyph on a small flat coloured tile: the leading mark of a settings or sheet
 * row. [tint] comes from the palette (a semantic, chart or agent colour), never a new colour.
 */
@Composable
internal fun IconTile(icon: ImageVector, tint: Color, modifier: Modifier = Modifier, size: Dp = LocalInterfaceStyle.current.metrics.iconSlot) {
    val metrics = LocalInterfaceStyle.current.metrics
    if (LocalInterfaceStyle.current.variants.settingsIcons == riffet.ui.design.SettingsIconPresentation.PLAIN) {
        Icon(icon, contentDescription = null, tint = tint, modifier = modifier.size(size * 0.8f))
        return
    }
    val shape = RoundedCornerShape(metrics.iconTileRadius)
    Box(
        modifier
            .size(size)
            .clip(shape)
            .background(tint),
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, contentDescription = null, tint = Color.White, modifier = Modifier.size(size * 0.6f))
    }
}

/**
 * One row of a [Group]: an optional leading mark, a title with an optional line under it, then a
 * value, a control or a chevron. A row with [onClick] is pressable across its whole width.
 */
@Composable
fun GroupRow(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    /** A description or a result can run longer than a summary. */
    subtitleLines: Int = 1,
    /** The line under the title is code (a branch and a path): monospaced, a long one keeping its end. */
    subtitleMono: Boolean = false,
    /**
     * Titles stay on one line and truncate (mobile.md §3). More only for a row whose title is prose the reader has to
     * see whole (a long setting's explanation used as its title).
     */
    titleLines: Int = 1,
    leading: (@Composable () -> Unit)? = null,
    value: String? = null,
    chevron: Boolean = false,
    /** The chevron's glyph: › opens a next page; a choice row (picked in place) passes [RiffetIcons.ChevronsUpDown]. */
    chevronIcon: ImageVector = RiffetIcons.ChevronRight,
    trailing: (@Composable () -> Unit)? = null,
    enabled: Boolean = true,
    onClickLabel: String? = null,
    role: Role? = null,
    /** An action row's title is its verb, in the accent (or danger) colour. */
    titleColor: Color? = null,
    /** A status that stands in for the line under the title (a warning, a failure) takes its tone. */
    subtitleColor: Color? = null,
    /** A second action on a long press (a running subagent's 停止), named by [onLongClickLabel] for accessibility. */
    onLongClick: (() -> Unit)? = null,
    onLongClickLabel: String? = null,
    /** Short metadata beside the title, independent of the right-aligned value. */
    annotation: (@Composable () -> Unit)? = null,
    onClick: (() -> Unit)? = null,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val press = if (onClick != null || onLongClick != null) Modifier.combinedClickable(
        enabled = enabled, onClickLabel = onClickLabel, role = role ?: Role.Button,
        onLongClickLabel = onLongClickLabel, onLongClick = onLongClick, onClick = onClick ?: {},
    ) else Modifier
    if (!LocalInterfaceStyle.current.components.lists.grouped) {
        ListItem(
            headlineContent = { GroupRowTitle(title, titleLines, LocalRiffetTypography.current.body, annotation) },
            supportingContent = subtitle?.let { { Text(it, style = LocalRiffetTypography.current.bodySmall, color = subtitleColor ?: Color.Unspecified, maxLines = subtitleLines, overflow = TextOverflow.Ellipsis) } },
            leadingContent = leading,
            trailingContent = if (value != null || trailing != null || chevron) ({
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy((metrics.controlInset / 2))) {
                    // Capped like the grouped row's value: a long value ellipsizes rather than squeezing the title.
                    // Material's trailing text is Label Small (11sp), too small beside a 16sp title for a
                    // value people read (a mode, a figure); the secondary 14 keeps the row one scale.
                    if (value != null) Text(value, style = LocalRiffetTypography.current.bodySmall.copy(fontFeatureSettings = "tnum"), color = LocalRiffetColors.current.fg3,
                        maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = metrics.menuMaxWidth * 0.4f))
                    trailing?.invoke()
                    if (chevron) Icon(chevronIcon, null, Modifier.size(metrics.smallIconSize))
                }
            }) else null,
            colors = ListItemDefaults.colors(
                containerColor = Color.Transparent,
                headlineColor = if (enabled) titleColor ?: LocalRiffetColors.current.fg else surfaces.disabledContent,
            ),
            modifier = modifier.heightIn(min = maxOf(metrics.controlHeight, if (subtitle != null) metrics.rowSubtitleHeight else metrics.rowHeight)).then(press),
        )
        return
    }
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    Row(
        modifier
            .groupDividerInset(if (leading != null) metrics.rowPadding + metrics.iconSlot + metrics.controlInset else metrics.rowPadding)
            .fillMaxWidth()
            .then(press)
            .heightIn(min = maxOf(metrics.controlHeight, if (subtitle != null) metrics.rowSubtitleHeight else metrics.rowHeight))
            .padding(start = metrics.rowPadding, end = metrics.rowPadding),
        verticalAlignment = Alignment.CenterVertically,
        // A 28 mark and a control's inset: the text starts at 56 (mobile.md §3).
        horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
    ) {
        if (leading != null) Box(Modifier.width(metrics.iconSlot), contentAlignment = Alignment.Center) { leading() }
        Column(Modifier.weight(1f).padding(vertical = (metrics.rowPadding / 2))) {
            GroupRowTitle(title, titleLines, type.row, annotation,
                color = if (enabled) titleColor ?: colors.fg else surfaces.disabledContent)
            if (subtitle != null) Text(subtitle, style = if (subtitleMono) type.monoSmall else type.bodySmall, color = subtitleColor ?: colors.fg3, maxLines = subtitleLines,
                overflow = if (subtitleMono) TextOverflow.StartEllipsis else TextOverflow.Ellipsis, modifier = Modifier.padding(top = metrics.hairlineWidth * 2))
        }
        // A step below the title in size as well as ink: at the title's own size the two read as one line of text.
        if (value != null) Text(value, style = type.bodySmall.copy(fontFeatureSettings = "tnum"), color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = metrics.menuMaxWidth * 0.4f))
        trailing?.invoke()
        if (chevron) Icon(chevronIcon, contentDescription = null, tint = colors.fg4, modifier = Modifier.size(metrics.smallIconSize))
    }
}

@Composable
private fun GroupRowTitle(
    title: String,
    lines: Int,
    style: TextStyle,
    annotation: (@Composable () -> Unit)?,
    color: Color = Color.Unspecified,
) {
    if (annotation == null) {
        Text(title, style = style, color = color, maxLines = lines, overflow = TextOverflow.Ellipsis)
    } else {
        Row(verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(LocalInterfaceStyle.current.metrics.controlInset / 2)) {
            Text(title, Modifier.weight(1f, fill = false), style = style, color = color,
                maxLines = lines, overflow = TextOverflow.Ellipsis)
            annotation()
        }
    }
}

/** Vertical rhythm between groups on a grouped page. */
@Composable
internal fun GroupSpacer() = Spacer(Modifier.heightIn(min = LocalInterfaceStyle.current.metrics.sectionGap))
