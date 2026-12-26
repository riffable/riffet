package riffet.ui.timeline

import riffet.ui.design.LocalInterfaceStyle
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive

/** Run-common prologue segment count for the rows inside one [ToolRun]; 0 outside a run. */
val LocalRunPrologueSkip = compositionLocalOf { 0 }

internal fun rawToolCommand(data: JsonObject): String? {
    val input = (data["rawInput"] ?: data["input"]) as? JsonObject ?: return null
    return (input["command"] as? JsonPrimitive)?.content
        ?: (input["command"] as? JsonArray)?.joinToString(" ") { (it as? JsonPrimitive)?.content.orEmpty() }
}

/** The list owns the children, so disposing this header never discards their fold choice. */
@Composable
internal fun ToolRun(summary: ToolRunSummary, open: Boolean, onToggle: () -> Unit) {
    val colors = TimelineTheme.colors
    val type = TimelineTheme.type
    val title = summary.title
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = TimelineRhythm.toolRowHeight)
            .clip(RoundedCornerShape(LocalInterfaceStyle.current.rowRadius))
            .clickable(role = Role.Button, onClick = onToggle),
    ) {
        Box(Modifier.size(16.dp), contentAlignment = Alignment.Center) {
            ToolIcon(toolIcon(summary.primaryIcon))
        }
        Spacer(Modifier.width(8.dp))
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier.weight(1f),
        ) {
            Text(
                text = title,
                style = type.rowLabel,
                color = colors.fg3,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            if (summary.totalAdded > 0) {
                Text("+${summary.totalAdded}", style = type.codeSmall, color = colors.success, maxLines = 1, softWrap = false)
            }
            if (summary.totalRemoved > 0) {
                Text("−${summary.totalRemoved}", style = type.codeSmall, color = colors.danger, maxLines = 1, softWrap = false)
            }
            Chevron(open)
        }
    }
}
