package riffet.ui.plugins

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.unit.Dp
import coil3.compose.AsyncImagePainter
import coil3.compose.LocalPlatformContext
import coil3.compose.rememberAsyncImagePainter
import coil3.request.CachePolicy
import coil3.request.ImageRequest
import coil3.size.Precision
import coil3.size.Scale
import coil3.svg.SvgDecoder
import kotlinx.coroutines.CancellationException
import org.jetbrains.compose.resources.stringResource
import riffet.i18n.L10n
import riffet.shared.PluginDescriptor
import riffet.shared.PluginGroup
import riffet.shared.placement
import riffet.shared.ViewDeclaration
import riffet.shared.localizedPluginText
import riffet.ui.agents.rememberAgentVector
import riffet.ui.agents.rememberPluginServer
import riffet.ui.agents.rememberPluginViewIcon
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.icons.AgentMarks
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.page.PageBarAction
import riffet.ui.platform.LocalImageScope
import riffet.ui.platform.rememberRiffetImageLoader
import riffet.ui.theme.EmphasisWeight
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.plugin_manage
import riffet_mobile.shared.generated.resources.app_operation_failed
import riffet_mobile.shared.generated.resources.plugin_status_attention
import riffet_mobile.shared.generated.resources.plugin_status_setup
import riffet_mobile.shared.generated.resources.plugin_status_unavailable

/*
 * What the phone's plugin pages share (docs/design/plugin-clients.md §5.2): a plugin's name, its mark, its status in
 * words, and the full page its `main` view opens. Install, upgrade, enable and diagnostics stay on Web.
 */

@Composable
internal fun pluginUrlOpener(): (String) -> Unit {
    val uri = LocalUriHandler.current
    val snackbar = LocalRiffetSnackbar.current
    val failed = stringResource(Res.string.app_operation_failed)
    return { url -> runCatching { uri.openUri(url) }.onFailure { snackbar?.show(failed) } }
}

/** Shared rightmost action on a plugin's Web, declarative or native workspace. */
@Composable
internal fun PluginSettingsAction(onClick: () -> Unit) {
    PageBarAction(RiffetIcons.Puzzle, stringResource(Res.string.plugin_manage), onClick)
}

/** The plugin's name in the reader's language. */
internal val PluginDescriptor.shownTitle: String
    get() = localizedPluginText(title, L10n.locale)?.takeIf { it.isNotBlank() } ?: name.ifBlank { id }

/** The plugin's one line about itself in the reader's language; null when it has none. */
internal val PluginDescriptor.shownDescription: String?
    get() = localizedPluginText(description, L10n.locale)?.trim()?.takeIf { it.isNotEmpty() }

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
    val setup = stringResource(Res.string.plugin_status_setup)
    val attention = stringResource(Res.string.plugin_status_attention)
    val unavailable = stringResource(Res.string.plugin_status_unavailable)
    return status.message?.takeIf { it.isNotBlank() } ?: when (status.state) {
        "setup" -> setup
        "attention" -> attention
        "unavailable" -> unavailable
        else -> null
    }
}

/** A status's tone: `setup` is quiet, `attention` warns, `unavailable` is the danger colour, `ready` the success one. */
@Composable
internal fun pluginStatusTone(state: String?): Color {
    val colors = LocalRiffetColors.current
    return when (state) {
        "setup" -> colors.fg3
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
 * A plugin's mark, as Web's `PluginMark`: its package `icon.svg` (full-colour image, skipped when rejected),
 * else in the Agent group its Agent's mark, else the icon of the view that places it, else its name's first
 * letter. One glyph repeated down a list would tell the rows apart no better than nothing (foundations.md §12.5).
 * Drawn at [size]; a package icon keeps its own colours, a view/agent icon of the plugin's own takes [tint],
 * and a built-in Agent keeps its artwork.
 */
@Composable
internal fun PluginMark(plugin: PluginDescriptor?, size: Dp, tint: Color = LocalRiffetColors.current.fg, serverId: String = "") {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val surfaces = LocalRiffetSurfaces.current
    val density = LocalDensity.current
    val context = LocalPlatformContext.current
    val imageScope = LocalImageScope.current
    val pluginServer = rememberPluginServer(serverId)
    val hasPackageIcon = plugin?.icon?.svg != null && !plugin.rejected
    val packageSvg by produceState(
        initialValue = if (hasPackageIcon) pluginServer?.icons?.cachedPluginIcon(plugin.id, plugin.version) else null,
        pluginServer,
        plugin?.id,
        plugin?.version,
        hasPackageIcon,
    ) {
        if (pluginServer == null || plugin == null || !hasPackageIcon) {
            value = null
            return@produceState
        }
        value = try {
            pluginServer.icons.pluginIcon(plugin.id, plugin.version)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Throwable) {
            null
        }
    }
    val sizePx = with(density) { size.roundToPx().coerceAtLeast(1) }
    val packageRequest = remember(context, imageScope, serverId, plugin?.id, plugin?.version, packageSvg, sizePx, tint) {
        val original = packageSvg ?: return@remember null
        // SVG in a standalone image has no inherited foreground. Keep explicit brand colours.
        val svg = original.decodeToString()
        val bytes = if ("currentColor" in svg) svg.replace("currentColor", tint.toCssColor()).encodeToByteArray() else original
        val target = plugin ?: return@remember null
        ImageRequest.Builder(context)
            .data(bytes)
            .decoderFactory(SvgDecoder.Factory())
            .size(sizePx, sizePx)
            .scale(Scale.FIT)
            .precision(Precision.EXACT)
            .memoryCacheKey("plugin-icon:$serverId:${target.id}:${target.version.orEmpty()}:${bytes.contentHashCode()}:$sizePx")
            .memoryCacheKeyExtra("riffet.scope", imageScope)
            .memoryCachePolicy(if (imageScope != null) CachePolicy.ENABLED else CachePolicy.DISABLED)
            .build()
    }
    val packagePainter = rememberAsyncImagePainter(
        model = packageRequest,
        imageLoader = rememberRiffetImageLoader(),
        contentScale = ContentScale.Fit,
    )
    val packageState = packagePainter.state.collectAsState().value
    val showPackage = packageRequest != null && packageState is AsyncImagePainter.State.Success
    val declared = plugin?.declared
    val group = remember(plugin) { plugin?.placement ?: PluginGroup.BACKGROUND }
    val agent = if (!showPackage && group == PluginGroup.AGENTS) declared?.agentBackends?.firstOrNull()?.id else null
    val agentVector = rememberAgentVector(agent.orEmpty(), serverId)
    val locations = GROUP_LOCATIONS[group]
    val view = if (showPackage) null else locations?.let { wanted -> declared?.views?.firstOrNull { item -> item.icon?.svg != null && item.locations.any { it in wanted } } }?.id
    val viewIcon = rememberPluginViewIcon(view, serverId)
    when {
        showPackage -> Image(
            painter = packagePainter,
            contentDescription = null,
            contentScale = ContentScale.Fit,
            modifier = Modifier.size(size),
        )
        agent != null && AgentMarks.vector(agent) != null -> riffet.ui.agents.AgentGlyph(agent, size = size)
        agent != null && agentVector != RiffetIcons.Bot -> Icon(agentVector, contentDescription = null, tint = tint, modifier = Modifier.size(size))
        viewIcon != null -> Icon(viewIcon, contentDescription = null, tint = tint, modifier = Modifier.size(size))
        else -> {
            val shape = RoundedCornerShape(metrics.iconTileRadius)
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

/** Renders a server-generated sign-in QR SVG inside a quiet white square so cameras can scan it in dark or light mode. */
@Composable
internal fun PluginQrImage(svg: String, size: Dp, modifier: Modifier = Modifier) {
    val context = LocalPlatformContext.current
    val density = LocalDensity.current
    val metrics = LocalInterfaceStyle.current.metrics
    val sizePx = with(density) { size.roundToPx().coerceAtLeast(1) }
    val request = remember(context, svg, sizePx) {
        val bytes = svg.encodeToByteArray()
        ImageRequest.Builder(context)
            .data(bytes)
            .decoderFactory(SvgDecoder.Factory())
            .size(sizePx, sizePx)
            .scale(Scale.FIT)
            .precision(Precision.EXACT)
            .memoryCachePolicy(CachePolicy.DISABLED)
            .build()
    }
    val painter = rememberAsyncImagePainter(
        model = request,
        imageLoader = rememberRiffetImageLoader(),
        contentScale = ContentScale.Fit,
    )
    Box(
        modifier = modifier
            .clip(RoundedCornerShape(metrics.iconTileRadius))
            .background(Color.White)
            .padding(metrics.controlInset),
        contentAlignment = Alignment.Center,
    ) {
        Image(painter = painter, contentDescription = null, modifier = Modifier.size(size), contentScale = ContentScale.Fit)
    }
}
