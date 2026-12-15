package riffet.ui.plugins

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import org.jetbrains.compose.resources.stringResource
import riffet.i18n.L10n
import riffet.shared.PluginDescriptor
import riffet.shared.PluginGroup
import riffet.shared.placement
import riffet.shared.ViewDeclaration
import riffet.shared.localizedPluginText
import riffet.ui.agents.rememberAgentVector
import riffet.ui.agents.rememberPluginViewIcon
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.icons.AgentMarks
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.theme.EmphasisWeight
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.plugin_status_attention
import riffet_mobile.shared.generated.resources.plugin_status_unavailable

/*
 * What the phone's plugin pages share (docs/design/plugin-clients.md §5.2): a plugin's name, its mark, its status in
 * words, and the full page its `main` view opens. Install, upgrade, enable and diagnostics stay on Web.
 */

/** The plugin's name in the reader's language. */
internal val PluginDescriptor.shownTitle: String
    get() = localizedPluginText(title, L10n.locale)?.takeIf { it.isNotBlank() } ?: name.ifBlank { id }

/** The plugin's one line about itself in the reader's language; null when it has none. */
internal val PluginDescriptor.shownDescription: String?
    get() = localizedPluginText(description, L10n.locale)?.trim()?.takeIf { it.isNotEmpty() }

/** The `main` view drawn as a plugin page (`renderer: { kind: 'page' }`), the plugin's full page on a phone (§4.2). */
internal val PluginDescriptor.mainPage: ViewDeclaration?
    get() = declared?.views?.firstOrNull { view -> view.renderer?.kind == "page" && "main" in view.locations }

/** A view's name in the reader's language. */
internal val ViewDeclaration.shownTitle: String
    get() = localizedPluginText(title, L10n.locale)?.takeIf { it.isNotBlank() } ?: id.substringAfter('/')

/** Whether the plugin's own state is out of the ordinary; `ready` and no status say nothing (mobile.md §1 rule 4). */
internal val PluginDescriptor.statusException: Boolean
    get() = enabled && status.let { it != null && it.state != "ready" }

/** The words for a status that is out of the ordinary: the plugin's own message, else the state's name. */
@Composable
internal fun pluginStatusText(plugin: PluginDescriptor): String? {
    val status = plugin.status ?: return null
    val attention = stringResource(Res.string.plugin_status_attention)
    val unavailable = stringResource(Res.string.plugin_status_unavailable)
    return status.message?.takeIf { it.isNotBlank() } ?: when (status.state) {
        "attention" -> attention
        "unavailable" -> unavailable
        else -> null
    }
}

/** A status's tone: `attention` warns, `unavailable` is the danger colour, `ready` the success one. */
@Composable
internal fun pluginStatusTone(state: String?): Color {
    val colors = LocalRiffetColors.current
    return when (state) {
        "attention" -> colors.warning
        "unavailable" -> colors.danger
        "ready" -> colors.success
        else -> colors.fg3
    }
}

/** The view locations that put a plugin in each group, for the view whose icon stands for it (Web `PluginMark.tsx`). */
private val GROUP_LOCATIONS: Map<PluginGroup, Set<String>> = mapOf(
    PluginGroup.PAGES to setOf("main", "navigation"),
    PluginGroup.PANELS to setOf("sidebar", "panel", "file"),
    PluginGroup.SESSIONS to setOf("session-view"),
)

/**
 * A plugin's mark, as Web's `PluginMark`: in the Agent group its Agent's mark, else the icon of the view that places
 * it, else its name's first letter. One glyph repeated down a list would tell the rows apart no better than nothing
 * (foundations.md §12.5). Drawn at [size]; an icon of the plugin's own takes [tint], a built-in Agent keeps its artwork.
 */
@Composable
internal fun PluginMark(plugin: PluginDescriptor?, size: Dp, tint: Color = LocalRiffetColors.current.fg, serverId: String = "") {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val surfaces = LocalRiffetSurfaces.current
    val declared = plugin?.declared
    val group = remember(plugin) { plugin?.placement ?: PluginGroup.BACKGROUND }
    val agent = if (group == PluginGroup.AGENTS) declared?.agentBackends?.firstOrNull()?.id else null
    val agentVector = rememberAgentVector(agent.orEmpty(), serverId)
    val locations = GROUP_LOCATIONS[group]
    val view = locations?.let { wanted -> declared?.views?.firstOrNull { item -> item.icon?.svg != null && item.locations.any { it in wanted } } }?.id
    val viewIcon = rememberPluginViewIcon(view, serverId)
    when {
        agent != null && AgentMarks.vector(agent) != null -> riffet.ui.agents.AgentGlyph(agent, size = size)
        agent != null && agentVector != RiffetIcons.Bot -> Icon(agentVector, contentDescription = null, tint = tint, modifier = Modifier.size(size))
        viewIcon != null -> Icon(viewIcon, contentDescription = null, tint = tint, modifier = Modifier.size(size))
        else -> {
            val shape = RoundedCornerShape(metrics.iconTileRadius)
            val density = LocalDensity.current
            val glyphSize = with(density) { (size * 0.54f).toSp() }
            val glyphLineHeight = with(density) { (size * 0.64f).toSp() }
            Box(
                Modifier.size(size).clip(shape).background(surfaces.press),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    plugin?.shownTitle?.trim()?.take(1)?.uppercase().orEmpty(),
                    style = LocalRiffetTypography.current.caption.copy(
                        fontSize = glyphSize,
                        lineHeight = glyphLineHeight,
                        fontWeight = EmphasisWeight,
                    ),
                    color = colors.fg2,
                    maxLines = 1,
                    overflow = TextOverflow.Clip,
                )
            }
        }
    }
}
