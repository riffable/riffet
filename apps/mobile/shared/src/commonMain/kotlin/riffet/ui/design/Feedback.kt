package riffet.ui.design

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import riffet.ui.focus.SelectableText
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.EmphasisWeight
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography

/*
 * The three shared states of mobile.md §5: a notice (one fact about the page, in place), an empty
 * state (nothing to show, and what to do about it) and a loading placeholder.
 * Business code uses these; it does not draw its own banner, empty column or grey blocks.
 */

/** How serious a [Notice] is: its icon and the icon's tone. Text stays in the page's ink. */
internal enum class NoticeKind { INFO, SUCCESS, WARNING, ERROR }

/**
 * One fact the reader needs about the page or the object it shows, in place, on a card (mobile.md
 * §5): an icon in the kind's tone, an optional [title], the [message], then at most one [action].
 * Session blockage uses [actions] below the message for the server's available exits.
 * One notice per state: what a card, a row or the top bar already says is not repeated here.
 */
private val NoticeLineHeightStyle = LineHeightStyle(
    alignment = LineHeightStyle.Alignment.Center,
    trim = LineHeightStyle.Trim.None,
)

@Composable
internal fun Notice(
    message: String,
    kind: NoticeKind,
    modifier: Modifier = Modifier,
    title: String? = null,
    action: String? = null,
    onAction: (() -> Unit)? = null,
    actionEnabled: Boolean = true,
    background: Color = Color.Unspecified,
    maxLines: Int = Int.MAX_VALUE,
    onOverflow: ((Boolean) -> Unit)? = null,
    selectable: Boolean = false,
    actions: (@Composable () -> Unit)? = null,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val s = LocalRiffetSurfaces.current
    val type = LocalRiffetTypography.current
    val (icon, tone) = when (kind) {
        NoticeKind.INFO -> RiffetIcons.Info to colors.fg3
        NoticeKind.SUCCESS -> RiffetIcons.Check to colors.accent
        NoticeKind.WARNING -> RiffetIcons.Warning to colors.warning
        NoticeKind.ERROR -> RiffetIcons.Error to colors.danger
    }
    // Whisper-soft semantic tint separates alerts from plain grouped cards without adding borders.
    val surfaceBackground = if (background != Color.Unspecified) background else when (kind) {
        NoticeKind.ERROR -> lerp(s.card, colors.danger, if (s.dark) 0.16f else 0.065f)
        NoticeKind.WARNING -> lerp(s.card, colors.warning, if (s.dark) 0.16f else 0.08f)
        NoticeKind.SUCCESS -> lerp(s.card, colors.accent, if (s.dark) 0.15f else 0.065f)
        NoticeKind.INFO -> s.card
    }
    val actionable = action != null && onAction != null
    val compact = actionable && ((title == null && actions == null) || maxLines == 1)
    val verticalPadding = if (compact) 10.dp else 14.dp
    val titleStyle = remember(type.label) {
        type.label.copy(fontWeight = EmphasisWeight, lineHeightStyle = NoticeLineHeightStyle)
    }
    val messageStyle = remember(type.bodySmall, title != null) {
        type.bodySmall.copy(
            lineHeight = if (title != null) 19.sp else type.bodySmall.lineHeight,
            lineHeightStyle = NoticeLineHeightStyle,
        )
    }
    val firstLineHeight = with(LocalDensity.current) {
        messageStyle.lineHeight.toDp()
    }
    val iconSize = if (title != null) metrics.buttonIconSize else metrics.smallIconSize
    var expanded by remember(message, title) { mutableStateOf(false) }
    var clipped by remember(message, title) { mutableStateOf(false) }
    val effectiveMaxLines = if (expanded) Int.MAX_VALUE else maxLines
    val toggleExpand = onOverflow == null && maxLines < Int.MAX_VALUE && (clipped || expanded)
    val messageContent: @Composable () -> Unit = {
        Text(
            message,
            style = messageStyle,
            color = if (title != null) colors.fg2 else colors.fg,
            maxLines = effectiveMaxLines,
            overflow = TextOverflow.Ellipsis,
            onTextLayout = {
                clipped = it.hasVisualOverflow
                onOverflow?.invoke(it.hasVisualOverflow)
            },
        )
    }
    val containerModifier = modifier
        .fillMaxWidth()
        .clip(RoundedCornerShape(metrics.groupRadius))
        .background(surfaceBackground)
        .then(if (toggleExpand) Modifier.clickable(role = Role.Button) { expanded = !expanded } else Modifier)
        .padding(
            start = metrics.rowPadding,
            end = if (actionable) metrics.controlInset else metrics.rowPadding,
            top = verticalPadding,
            bottom = verticalPadding,
        )
    if (title != null) {
        // Icon shares a CenterVertically row with the title so OEM font metrics and font scaling
        // never push the icon off-center; the body spans the full card width cleanly underneath.
        Row(
            modifier = containerModifier,
            verticalAlignment = if (compact) Alignment.CenterVertically else Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(icon, contentDescription = null, tint = tone, modifier = Modifier.size(iconSize))
                    Text(
                        title,
                        style = titleStyle,
                        color = colors.fg,
                        maxLines = if (expanded) Int.MAX_VALUE else 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (selectable) SelectableText(content = messageContent) else messageContent()
                if (actions != null) actions()
            }
            if (action != null && onAction != null) NoticeActionLink(text = action, enabled = actionEnabled, onClick = onAction)
        }
    } else {
        Row(
            modifier = containerModifier,
            verticalAlignment = if (compact) Alignment.CenterVertically else Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(metrics.controlInset),
        ) {
            Box(Modifier.height(firstLineHeight), contentAlignment = Alignment.Center) {
                Icon(icon, contentDescription = null, tint = tone, modifier = Modifier.size(iconSize))
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                if (selectable) SelectableText(content = messageContent) else messageContent()
                if (actions != null) actions()
            }
            if (action != null && onAction != null) NoticeActionLink(text = action, enabled = actionEnabled, onClick = onAction)
        }
    }
}

/** Compact inline action inside [Notice] (mobile.md §1.2, §5): keeps visual height compact without bloating the banner to 48dp. */
@Composable
internal fun NoticeActionLink(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val metrics = LocalInterfaceStyle.current.metrics
    Box(
        modifier = modifier
            .clip(RoundedCornerShape(metrics.selectionRadius))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 6.dp, vertical = 4.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = text,
            style = type.label.copy(fontWeight = FontWeight.Medium),
            color = if (enabled) colors.accent else colors.fg3,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/**
 * Nothing to show (mobile.md §5): an optional [icon], an optional [title], one sentence, then the
 * next step in [actions] (a [RiffetButton] or two). [fill] centres it in the page's remaining
 * height; off, it sits in a list's place with room above and below. A search with no results is
 * its own case: say what was searched, offer no action.
 */
@Composable
internal fun EmptyState(
    message: String?,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    title: String? = null,
    fill: Boolean = true,
    actions: (@Composable RowScope.() -> Unit)? = null,
) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    Column(
        modifier
            .then(if (fill) Modifier.fillMaxSize() else Modifier.fillMaxWidth())
            .padding(horizontal = metrics.pageInset * 2, vertical = metrics.sectionGap * 2),
        verticalArrangement = if (fill) Arrangement.Center else Arrangement.Top,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        if (icon != null) {
            Icon(icon, contentDescription = null, tint = colors.fg3, modifier = Modifier.size(metrics.iconSize * 4 / 3))
            Spacer(Modifier.height(metrics.controlInset))
        }
        if (title != null) {
            Text(title, style = type.headline, color = colors.fg, textAlign = TextAlign.Center)
            Spacer(Modifier.height(metrics.hairlineWidth * 4))
        }
        if (!message.isNullOrBlank()) Text(message, style = type.bodySmall, color = colors.fg3, textAlign = TextAlign.Center)
        if (actions != null) {
            Spacer(Modifier.height(metrics.rowPadding))
            Row(horizontalArrangement = Arrangement.spacedBy(metrics.controlInset), verticalAlignment = Alignment.CenterVertically, content = actions)
        }
    }
}

/** Static fills share their parent's reveal and progress semantics. */
@Composable
internal fun SkeletonBlock(modifier: Modifier, color: Color = LocalRiffetColors.current.fg.copy(alpha = 0.065f)) {
    Spacer(modifier.background(color, RoundedCornerShape(LocalInterfaceStyle.current.groupRadius)))
}

@Composable
internal fun TranscriptLoading(modifier: Modifier) {
    Box(modifier, contentAlignment = Alignment.Center) {
        Spinner(LocalInterfaceStyle.current.metrics.iconSize)
    }
}

/** Keep the panel's space with one progress indicator, independent of the expected row count. */
@Composable
internal fun ListPlaceholder(count: Int, modifier: Modifier = Modifier, subtitle: Boolean = true) {
    val metrics = LocalInterfaceStyle.current.metrics
    val row = if (subtitle) metrics.rowSubtitleHeight else metrics.rowHeight
    Box(modifier.fillMaxWidth().height(row * count), contentAlignment = Alignment.Center) {
        Spinner(metrics.smallIconSize)
    }
}

/** The same draw node stays attached from URL resolution through decode and display. */
@Composable
internal fun Modifier.imagePlaceholder(visible: Boolean, otherwise: Color = Color.Transparent): Modifier {
    val colors = LocalRiffetColors.current
    return drawWithCache {
        val wash = if (visible) Brush.linearGradient(listOf(
            colors.accent.copy(alpha = 0.12f), colors.fg.copy(alpha = 0.045f), colors.accent.copy(alpha = 0.055f),
        )) else null
        onDrawBehind {
            if (wash != null) drawRect(wash)
            else if (otherwise != Color.Transparent) drawRect(otherwise)
        }
    }
}
