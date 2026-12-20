package riffet.ui.plugins

import androidx.compose.foundation.layout.Box
import androidx.compose.ui.draw.alpha
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import org.jetbrains.compose.resources.stringResource
import riffet.shared.PluginDescriptor
import riffet.shared.PluginGroup
import riffet.shared.RiffetApi
import riffet.shared.placement
import riffet.ui.design.EmptyState
import riffet.ui.design.GroupRow
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.icons.RiffetIcons
import riffet.ui.mail.MailScreen
import riffet.ui.mail.hasMailProviders
import riffet.ui.page.PageHost
import riffet.ui.page.PageStack
import riffet.ui.settings.extensions.CenteredSpinner
import riffet.ui.settings.PageBanner
import riffet.ui.settings.SettingsGroup
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.settings.SettingsPage
import riffet.ui.theme.LocalRiffetColors
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.app_operation_failed
import riffet_mobile.shared.generated.resources.plugin_group_agents
import riffet_mobile.shared.generated.resources.plugin_group_models
import riffet_mobile.shared.generated.resources.plugin_group_pages
import riffet_mobile.shared.generated.resources.plugin_group_panels
import riffet_mobile.shared.generated.resources.plugin_group_sessions
import riffet_mobile.shared.generated.resources.plugin_group_share
import riffet_mobile.shared.generated.resources.plugin_group_bots
import riffet_mobile.shared.generated.resources.plugin_group_appearance
import riffet_mobile.shared.generated.resources.plugin_group_background
import riffet_mobile.shared.generated.resources.plugins_empty
import riffet_mobile.shared.generated.resources.plugins_empty_title
import riffet_mobile.shared.generated.resources.plugins_title
import riffet_mobile.shared.generated.resources.settings_disabled
import riffet_mobile.shared.generated.resources.settings_retry

/**
 * 设置 › 插件 (plugin-clients.md §5.2, plugins.md §13): a directory of the server's plugins (mobile.md §2.1), grouped
 * by where each shows up in Riffet ([placement]); empty groups are left out and plugins that are off follow under
 * 已停用. One row each: mark, name, one line of description, which a status out of the ordinary replaces in its tone. A
 * row opens the plugin's full page when it has one (`main` with `renderer: page`), else its plugin page. Turning
 * plugins on, installing and the rest are Web's.
 */
@Composable
internal fun PluginListPage(onBack: () -> Unit, onOpen: (PluginDescriptor) -> Unit) {
    PrewarmPluginWebView()
    val server = riffet.ui.agents.rememberPluginServer()
    val directory = server?.plugins
    LaunchedEffect(directory) { directory?.ensureLoaded() }
    val state by remember(directory) { directory?.state ?: NoDirectory }.collectAsState()
    val failed = stringResource(Res.string.app_operation_failed)
    val titles = groupTitles()
    SettingsPage(
        stringResource(Res.string.plugins_title), onBack,
        refreshing = state.loading && state.loaded,
        onRefresh = { directory?.refresh() },
    ) {
        state.error?.let { message ->
            PageBanner(message.ifEmpty { failed }, SettingsNoticeKind.ERROR, stringResource(Res.string.settings_retry)) { directory?.refresh() }
        }
        when {
            !state.loaded -> if (state.error == null) CenteredSpinner()
            state.plugins.isEmpty() -> EmptyState(
                message = stringResource(Res.string.plugins_empty),
                title = stringResource(Res.string.plugins_empty_title),
                icon = RiffetIcons.Puzzle,
                fill = false,
            )
            else -> {
                val grouped = remember(state.plugins) {
                    val (on, off) = state.plugins.partition { it.enabled }
                    val byGroup = on.groupBy { it.placement }
                    PluginGroup.entries.mapNotNull { group -> byGroup[group]?.let { group to it } } to
                        off.sortedBy { it.placement.ordinal }
                }
                grouped.first.forEach { (group, plugins) ->
                    SettingsGroup(titles.getValue(group)) { plugins.forEach { PluginRow(it) { onOpen(it) } } }
                }
                if (grouped.second.isNotEmpty()) SettingsGroup(stringResource(Res.string.settings_disabled)) {
                    grouped.second.forEach { PluginRow(it) { onOpen(it) } }
                }
            }
        }
    }
}

@Composable
private fun groupTitles(): Map<PluginGroup, String> = mapOf(
    PluginGroup.AGENTS to stringResource(Res.string.plugin_group_agents),
    PluginGroup.MODELS to stringResource(Res.string.plugin_group_models),
    PluginGroup.PAGES to stringResource(Res.string.plugin_group_pages),
    PluginGroup.PANELS to stringResource(Res.string.plugin_group_panels),
    PluginGroup.SESSIONS to stringResource(Res.string.plugin_group_sessions),
    PluginGroup.SHARE to stringResource(Res.string.plugin_group_share),
    PluginGroup.BOTS to stringResource(Res.string.plugin_group_bots),
    PluginGroup.APPEARANCE to stringResource(Res.string.plugin_group_appearance),
    PluginGroup.BACKGROUND to stringResource(Res.string.plugin_group_background),
)

/** One plugin: its mark, its name and one line about it; a plugin that is off has both mark and name faded. */
@Composable
private fun PluginRow(plugin: PluginDescriptor, onClick: () -> Unit) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val status = if (plugin.statusException) pluginStatusText(plugin) else null
    val tone = pluginStatusTone(plugin.status?.state)
    GroupRow(
        title = plugin.shownTitle,
        subtitle = status ?: plugin.shownDescription,
        subtitleColor = if (status != null) tone else null,
        titleColor = if (plugin.enabled) null else colors.fg3,
        leading = {
            Box(Modifier.alpha(if (plugin.enabled) 1f else DISABLED_MARK_ALPHA)) {
                PluginMark(plugin, metrics.iconSize, tint = colors.fg)
            }
        },
        chevron = true,
        onClick = onClick,
    )
}

/** How far an off plugin's mark fades, to the weight of its faded name. */
private const val DISABLED_MARK_ALPHA = 0.5f

/** Standalone plugins directory plus its detail, web, and value-edit stack (opened from the drawer). */
@Composable
internal fun PluginsPage(
    api: RiffetApi,
    onBack: () -> Unit,
    onOpenSession: (String) -> Unit,
    sessionTitle: (String) -> String?,
    onOpenAgents: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val server = riffet.ui.agents.rememberPluginServer()
    val controllers = remember(server, scope) { PluginPageControllers(server, scope) }
    val directory by remember(server) { server?.plugins?.state ?: NoDirectory }.collectAsState()
    val pages = remember(api) { PageStack<PluginsRoute>(PluginsRoute.List) }
    val keys = pages.entries.mapNotNull { entry ->
        when (val route = entry.route) {
            is PluginsRoute.Plugin -> PluginPageControllers.key(route.pluginId, route.path, route.main)
            is PluginsRoute.PluginValue -> PluginPageControllers.key(route.pluginId, route.path, route.main)
            else -> null
        }
    }.toSet()
    LaunchedEffect(controllers, keys) { controllers.retain(keys) }
    val openPlugin: (PluginDescriptor) -> Unit = { plugin ->
        when {
            plugin.enabled && plugin.hasMailProviders -> pages.push(PluginsRoute.Mail(plugin.id))
            else -> {
                val webView = plugin.mainWebView.takeIf { plugin.enabled }
                if (webView != null) {
                    pages.push(PluginsRoute.PluginWeb(plugin.id, webView.id))
                } else {
                    val main = plugin.mainPage.takeIf { plugin.enabled }
                    pages.push(PluginsRoute.Plugin(plugin.id, path = main?.renderer?.root, main = main != null))
                }
            }
        }
    }
    PageHost(pages) { route, back ->
        when (route) {
            PluginsRoute.List -> PluginListPage(onBack = onBack, onOpen = openPlugin)
            is PluginsRoute.Mail -> {
                val plugin = directory.plugins.firstOrNull { it.id == route.pluginId }
                MailScreen(
                    api = api,
                    plugin = plugin,
                    pluginId = route.pluginId,
                    onBack = back,
                    onOpenSettings = { pages.push(PluginsRoute.Plugin(route.pluginId)) },
                )
            }
            is PluginsRoute.Plugin -> {
                val plugin = directory.plugins.firstOrNull { it.id == route.pluginId }
                PluginPageScreen(
                    controllers = controllers,
                    plugin = plugin,
                    pluginId = route.pluginId,
                    path = route.path,
                    depth = route.depth,
                    main = route.main,
                    onBack = back,
                    links = PluginPageLinks(
                        openSubpage = { path, depth -> pages.push(PluginsRoute.Plugin(route.pluginId, path, depth, route.main)) },
                        openDetail = { pages.push(PluginsRoute.Plugin(route.pluginId)) },
                        openMain = {
                            val webView = plugin?.mainWebView
                            if (webView != null) pages.push(PluginsRoute.PluginWeb(route.pluginId, webView.id))
                            else plugin?.mainPage?.let { pages.push(PluginsRoute.Plugin(route.pluginId, it.renderer?.root, main = true)) }
                        },
                        openMail = if (plugin?.enabled == true && plugin.hasMailProviders) ({ pages.push(PluginsRoute.Mail(route.pluginId)) }) else null,
                        supportsWebMain = true,
                        mainRoot = plugin?.mainPage?.renderer?.root.takeIf { !route.main },
                        editValue = { path, key -> pages.push(PluginsRoute.PluginValue(route.pluginId, path, key, route.main)) },
                        openSession = onOpenSession,
                        sessionTitle = sessionTitle,
                        openAgents = onOpenAgents,
                        api = api,
                    ),
                )
            }
            is PluginsRoute.PluginWeb -> {
                val plugin = directory.plugins.firstOrNull { it.id == route.pluginId }
                PluginWebScreen(
                    api = api,
                    server = server,
                    plugin = plugin,
                    pluginId = route.pluginId,
                    viewId = route.viewId,
                    onBack = back,
                    onOpenDetail = { pages.push(PluginsRoute.Plugin(route.pluginId)) },
                )
            }
            is PluginsRoute.PluginValue -> PluginValueEditPage(
                controllers, route.pluginId, route.path, route.key, main = route.main, onBack = back,
                onDone = { pages.pop() },
            )
        }
    }
}

private sealed interface PluginsRoute {
    data object List : PluginsRoute
    data class Mail(val pluginId: String) : PluginsRoute
    data class Plugin(val pluginId: String, val path: String? = null, val depth: Int = 0, val main: Boolean = false) : PluginsRoute
    data class PluginWeb(val pluginId: String, val viewId: String) : PluginsRoute
    data class PluginValue(val pluginId: String, val path: String?, val key: String, val main: Boolean) : PluginsRoute
}

private val NoDirectory: StateFlow<PluginDirectoryState> = MutableStateFlow(PluginDirectoryState())
