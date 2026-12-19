package riffet.ui.composer

import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentMention
import riffet.contracts.NativeSlashCatalog
import riffet.contracts.NativeSlashItem
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.LocalRiffetColors
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.composer_mention_pick_model

/** One non-overlapping inline mark (`@member`, `@Agent`, `/command`, `/skill`) in draft coordinates. */
internal data class ComposerInlineMark(
    val start: Int,
    val end: Int,
    val mentionIndex: Int? = null,
    val hasSlot: Boolean = false,
)

/**
 * Finds committed `/command` (leading token) and inline `/skill` tokens written in [text], mirroring
 * Web's `invokedSlashRanges` so they receive the same soft pill highlight as `@mentions`.
 */
internal fun findInvokedSlashRanges(
    text: String,
    slash: NativeSlashCatalog?,
    extraCommands: List<NativeSlashItem>,
): List<IntRange> {
    if (text.isEmpty() || '/' !in text) return emptyList()
    val leadingNames = buildSet {
        slash?.items?.forEach { add(it.name.lowercase()) }
        extraCommands.forEach { add(it.name.lowercase()) }
    }
    if (leadingNames.isEmpty()) return emptyList()
    val inlineSkillNames = if (slash?.inlineSkills == true) {
        slash.items.filter { it.isSkill }.mapTo(HashSet()) { it.name.lowercase() }
    } else {
        emptySet()
    }
    val out = ArrayList<IntRange>()
    var i = 0
    while (i < text.length) {
        if (text[i] == '/' && (i == 0 || text[i - 1].isWhitespace())) {
            var end = i + 1
            while (end < text.length && !text[end].isWhitespace()) end++
            val name = text.substring(i + 1, end).lowercase()
            if (name.isNotEmpty()) {
                val allowed = if (i == 0) name in leadingNames else name in inlineSkillNames
                // Highlight once the token is known (at end or followed by whitespace).
                if (allowed) out += i until end
            }
            i = end
        } else {
            i++
        }
    }
    return out
}

/** Merges inline `@mention` ranges and invoked `/command`/`/skill` ranges without overlaps. */
internal fun computeComposerInlineMarks(
    text: String,
    mentions: List<AgentMention>,
    extraLabels: List<String>,
    slashRanges: List<IntRange>,
): List<ComposerInlineMark> {
    if (text.isEmpty()) return emptyList()
    val labels = ArrayList<String>(mentions.size + extraLabels.size)
    mentions.forEach { labels += agentMentionLabel(it) }
    val mentionCount = mentions.size
    extraLabels.forEach { label ->
        if (label.isNotEmpty() && label !in labels) labels += label
    }
    val candidates = ArrayList<ComposerInlineMark>()
    if (labels.isNotEmpty()) {
        for (range in mentionRanges(text, labels)) {
            val idx = range.index.takeIf { it < mentionCount }
            candidates += ComposerInlineMark(
                start = range.start,
                end = range.end,
                mentionIndex = idx,
                hasSlot = range.hasSlot && idx != null && mentions[idx].memberId == null,
            )
        }
    }
    for (range in slashRanges) {
        if (range.first <= range.last) {
            candidates += ComposerInlineMark(start = range.first, end = range.last + 1)
        }
    }
    if (candidates.isEmpty()) return emptyList()
    candidates.sortWith(compareBy<ComposerInlineMark> { it.start }.thenByDescending { it.end })
    val merged = ArrayList<ComposerInlineMark>(candidates.size)
    var cursor = 0
    for (mark in candidates) {
        if (mark.start < cursor) continue
        merged += mark
        cursor = mark.end
    }
    return merged
}

/**
 * Draws Web-matching soft rounded pills (`bg-accent-soft`) behind every inline `@mention` and
 * `/command`/`/skill` token using the editor's live [TextLayoutResult], supporting multi-line wraps.
 */
internal fun Modifier.drawInlineMarkPills(
    layoutResult: TextLayoutResult?,
    marks: List<ComposerInlineMark>,
    fillColor: Color,
    cornerRadiusPx: Float,
    padXPx: Float,
    padYPx: Float,
): Modifier = drawBehind {
    val layout = layoutResult ?: return@drawBehind
    val length = layout.layoutInput.text.length
    if (length == 0 || marks.isEmpty()) return@drawBehind
    val radius = CornerRadius(cornerRadiusPx, cornerRadiusPx)
    for (mark in marks) {
        val start = mark.start.coerceIn(0, length - 1)
        val endInclusive = (mark.end - 1).coerceIn(start, length - 1)
        val firstLine = layout.getLineForOffset(start)
        val lastLine = layout.getLineForOffset(endInclusive)
        for (line in firstLine..lastLine) {
            val lineStart = if (line == firstLine) start else layout.getLineStart(line)
            val lineEndExclusive = if (line == lastLine) endInclusive + 1 else layout.getLineEnd(line, visibleEnd = true)
            if (lineEndExclusive <= lineStart) continue
            val firstBox = layout.getBoundingBox(lineStart)
            val lastBox = layout.getBoundingBox((lineEndExclusive - 1).coerceAtLeast(lineStart))
            val left = minOf(firstBox.left, lastBox.left) - padXPx
            val right = maxOf(firstBox.right, lastBox.right) + padXPx
            val top = minOf(firstBox.top, lastBox.top) - padYPx
            val bottom = maxOf(firstBox.bottom, lastBox.bottom) + padYPx
            if (right > left && bottom > top) {
                drawRoundRect(
                    color = fillColor,
                    topLeft = Offset(left, top),
                    size = Size(right - left, bottom - top),
                    cornerRadius = radius,
                )
            }
        }
    }
}

/**
 * Clickable chevron badges overlaid onto each raw `@Agent ` mention's 1em picker slot inside the
 * editor's `decorationBox`, mirroring Web's `ComposerMentionLayer` (`agentMentions.tsx:491-515`).
 */
@Composable
internal fun AgentMentionChevronOverlay(
    layoutResult: TextLayoutResult?,
    marks: List<ComposerInlineMark>,
    mentions: List<AgentMention>,
    openMentionIndex: Int?,
    onOpenModelPicker: (Int) -> Unit,
) {
    val layout = layoutResult ?: return
    val length = layout.layoutInput.text.length
    if (length == 0 || marks.isEmpty()) return
    val colors = LocalRiffetColors.current
    val density = LocalDensity.current
    val hitSize = 32.dp
    val hitPx = with(density) { hitSize.toPx() }
    val pickModelLabel = stringResource(Res.string.composer_mention_pick_model)

    for (mark in marks) {
        val index = mark.mentionIndex ?: continue
        if (!mark.hasSlot) continue
        val mention = mentions.getOrNull(index) ?: continue
        if (mention.memberId != null) continue
        val slotOffset = (mark.end - 1).coerceIn(0, length - 1)
        val slotBox = layout.getBoundingBox(slotOffset)
        if (slotBox.width <= 0f || slotBox.height <= 0f) continue
        val hasCustomModel = !mention.model.isNullOrBlank() || !mention.backendProfileId.isNullOrBlank()
        val isOpen = openMentionIndex == index
        val tint = when {
            isOpen || hasCustomModel -> colors.accent
            else -> colors.fg3
        }
        val centerX = (slotBox.left + slotBox.right) / 2f
        val centerY = (slotBox.top + slotBox.bottom) / 2f
        val offsetX = (centerX - hitPx / 2f).roundToInt()
        val offsetY = (centerY - hitPx / 2f).roundToInt()
        Box(
            modifier = Modifier
                .offset { IntOffset(offsetX, offsetY) }
                .size(hitSize)
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    role = Role.Button,
                    onClickLabel = pickModelLabel,
                ) { onOpenModelPicker(index) },
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                RiffetIcons.ChevronDown,
                contentDescription = pickModelLabel,
                tint = tint,
                modifier = Modifier.size(13.dp),
            )
        }
    }
}
