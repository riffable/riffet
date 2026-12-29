package riffet.ui.agents

import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.isSpecified
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentIds
import riffet.shared.AgentRoster
import riffet.shared.IconPaths
import riffet.ui.design.agentMarkTint
import riffet.ui.icons.AgentMark
import riffet.ui.icons.AgentMarks
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.plugins.AgentRosterState
import riffet.ui.plugins.PluginHub
import riffet.ui.plugins.PluginServer
import riffet.ui.plugins.rememberPluginSvgPainter
import riffet.ui.session.backendName
import riffet.ui.theme.LocalRiffetColors
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_quick_chat

/*
 * Who an Agent is, for any raw Agent id (docs/design/plugin-clients.md §5.2): its name from the server's roster and
 * its mark. Use normalised paths for line icons and the original SVG for full-colour artwork.
 */

/** The plugin state of every server, made by the host (or by [riffet.ui.app.RiffetApp] when the host has none). */
val LocalPluginHub = compositionLocalOf<PluginHub?> { null }

/** The entry server's Agents; read once at the app's root so a list row only reads a local. */
internal val LocalAgentRoster = compositionLocalOf { AgentRoster() }

private val NoRoster: StateFlow<AgentRosterState> = MutableStateFlow(AgentRosterState())

/** The plugin state of [serverId] (`""` is the entry server), or null without a connection. */
@Composable
internal fun rememberPluginServer(serverId: String = ""): PluginServer? {
    val hub = LocalPluginHub.current
    return remember(hub, serverId) { hub?.server(serverId) }
}

/** The roster of [serverId], read when first asked for and kept up to date by the server's plugin events. */
@Composable
internal fun rememberAgentRosterState(
    serverId: String = "",
    gate: (suspend () -> Unit)? = null,
): AgentRosterState {
    val server = rememberPluginServer(serverId)
    val flow = remember(server) { server?.agents?.state ?: NoRoster }
    val state by flow.collectAsState()
    val currentGate by androidx.compose.runtime.rememberUpdatedState(gate)
    androidx.compose.runtime.LaunchedEffect(server) {
        if (server == null) return@LaunchedEffect
        currentGate?.invoke()
        server.agents.ensureLoaded()
    }
    return state
}

/**
 * The roster of the server an object lives on: the entry server's from [LocalAgentRoster], a linked server's ([serverId],
 * `SessionStoreState.objectServers`) read from that server. A linked server's plugin Agents have their own names and icons.
 */
@Composable
internal fun rememberAgentRoster(serverId: String): AgentRoster {
    val entry = LocalAgentRoster.current
    return if (serverId.isEmpty()) entry else rememberAgentRosterState(serverId).roster
}

/**
 * The name of [agent], a raw id or null (an old session that names none, read as Cursor as before). Built-in Agents keep
 * the short names the app has always shown; any other id takes the name from the roster of [serverId], the server the
 * object lives on ("" for the entry server).
 */
@Composable
internal fun agentName(agent: String?, serverId: String = ""): String {
    val roster = rememberAgentRoster(serverId)
    val quickChat = stringResource(Res.string.session_quick_chat)
    val builtin = agent?.let(AgentIds::builtin)
    return when {
        agent == "chat" -> quickChat
        agent == null || builtin != null -> backendName(builtin)
        else -> roster.label(agent)
    }
}

/** The colour [agent]'s mark is drawn in: its brand colour, the artwork's own, or [fallback]. */
@Composable
internal fun agentTint(agent: String, fallback: Color = LocalRiffetColors.current.fg2): Color =
    LocalRiffetColors.current.agentMarkTint(agent)?.takeIf { it.isSpecified } ?: fallback

@Composable
internal fun AgentGlyph(agent: String?, size: Dp, tint: Color = agentTint(agent.orEmpty()), serverId: String = "") {
    val mark = rememberAgentMark(agent ?: "cursor", size, tint, serverId)
    if (mark != null) mark()
    else Icon(RiffetIcons.Bot, contentDescription = null, modifier = Modifier.size(size), tint = tint)
}

/** Null lets the plugin directory fall back to the view icon or initial instead of a generic Bot. */
@Composable
internal fun rememberAgentMark(id: String, size: Dp, tint: Color, serverId: String): (@Composable () -> Unit)? {
    if (AgentMarks.vector(id) != null) return { AgentMark(id, size = size, tint = tint) }
    if (!AgentIds.isPlugin(id)) return null
    val icons = rememberPluginServer(serverId)?.icons ?: return null
    val artwork by key(icons, id) {
        produceState(icons.cachedAgentArtwork(id)) {
            try {
                value = icons.agentArtwork(id)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // Keep the cached mark when offline.
            }
        }
    }
    val (paths, bytes) = artwork
    val vector = remember(paths?.digest) { paths?.let(::iconPathsVector) }
    if (vector != null) return { Icon(vector, null, Modifier.size(size), tint) }
    if (bytes == null) return null
    val svg = key(icons, id) { rememberPluginSvgPainter(bytes, "agent-icon:$serverId:$id", size, tint) } ?: return null
    return { Image(svg, null, Modifier.size(size)) }
}

/** A plugin view's declared icon as a vector; null while unread and when it has none. */
@Composable
internal fun rememberPluginViewIcon(viewId: String?, serverId: String = ""): ImageVector? {
    val server = rememberPluginServer(serverId)
    val icon by produceState(viewId?.let { server?.icons?.cachedViewIcon(it) }, server, viewId) {
        if (server == null || viewId == null) return@produceState
        value = try {
            server.icons.viewIcon(viewId)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Throwable) {
            null
        }
    }
    return remember(icon?.digest) { icon?.let(::iconPathsVector) }
}

private val WHITESPACE_COMMA_PATTERN = Regex("[\\s,]+")

/**
 * Normalised icon paths as a vector drawn like the app's Lucide glyphs: strokes 1.25 wide, round caps and joins, in
 * black for the call site's tint. The name puts it on [riffet.ui.icons.Icon]'s constant-stroke path (the stroke keeps
 * its dp width at any size, foundations.md §8); no icon pack has a glyph of that name, so none replaces it. A view box
 * that does not start at the origin is moved into place by a group, which draws with a scaling stroke.
 */
internal fun iconPathsVector(icon: IconPaths): ImageVector? = try {
    val box = icon.viewBox.trim().split(WHITESPACE_COMMA_PATTERN).mapNotNull { it.toFloatOrNull() }
    val (x, y, w, h) = if (box.size == 4) box else listOf(0f, 0f, 24f, 24f)
    val builder = ImageVector.Builder("Lucide·plugin/${icon.digest}", 24.dp, 24.dp, w, h)
    val shifted = x != 0f || y != 0f
    if (shifted) builder.addGroup(translationX = -x, translationY = -y)
    icon.paths.forEach { path ->
        builder.addPath(
            pathData = PathParser().parsePathString(path.d).toNodes(),
            fill = if (path.isFill) SolidColor(Color.Black) else null,
            stroke = if (path.isFill) null else SolidColor(Color.Black),
            strokeLineWidth = if (path.isFill) 0f else 1.25f,
            strokeLineCap = StrokeCap.Round,
            strokeLineJoin = StrokeJoin.Round,
            pathFillType = PathFillType.NonZero,
        )
    }
    if (shifted) builder.clearGroup()
    builder.build()
} catch (_: Throwable) {
    null
}

/** [agent]'s name where settings name Agents (a little longer than [agentName]'s for some built-ins). */
internal fun AgentRoster.settingsLabel(agent: String): String = AgentIds.builtin(agent)?.let { riffet.ui.settings.backendLabel(it) } ?: label(agent)
