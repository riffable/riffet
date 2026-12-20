package riffet.ui.settings

import riffet.ui.design.LocalInterfaceStyle
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import riffet.ui.design.groupDividerInset
import riffet.ui.design.AlertDialog
import riffet.ui.design.GroupRow
import riffet.ui.design.GroupRows
import riffet.ui.design.SelectionMark
import riffet.ui.icons.Icon
import riffet.ui.design.RiffetIconButton
import riffet.ui.design.RiffetSlider
import androidx.compose.material3.Text
import riffet.ui.design.RiffetTextButton
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.getString
import org.jetbrains.compose.resources.rememberResourceEnvironment
import org.jetbrains.compose.resources.stringResource
import riffet_mobile.shared.generated.resources.*
import kotlin.math.roundToInt
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import riffet.contracts.AGENT_PROCESS_BUDGET_IDLE_MINUTES
import riffet.contracts.AGENT_PROCESS_BUDGET_MEMORY_BYTES
import riffet.contracts.AppSettingsUpdate
import riffet.contracts.NativeBackendId
import riffet.i18n.L10n
import riffet.shared.*
import riffet.ui.page.PageLeaveGuard
import riffet.ui.page.LocalTabletSettingsDismiss
import riffet.ui.design.AdaptiveSettingsCategoryWidth
import riffet.ui.design.LocalRiffetSurfaces
import riffet.ui.page.PageBackHandler
import riffet.ui.page.PageHost
import riffet.ui.page.PageStack
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.page.SnackbarNotice
import riffet.ui.icons.BrandMark
import riffet.ui.icons.RiffetIcons
import riffet.ui.pickers.RiffetDropdownMenu
import riffet.ui.pickers.RiffetMenuItem
import riffet.ui.pickers.RiffetMenuSeparator
import riffet.ui.pickers.RiffetMenuText
import riffet.ui.platform.ApprovalVerification
import riffet.ui.platform.KeepAliveNotice
import riffet.ui.platform.KeepAlivePage
import riffet.ui.platform.KeepAliveVendor
import riffet.ui.platform.VerificationAvailability
import riffet.ui.platform.approvalVerificationAvailability
import riffet.ui.platform.openKeepAlivePage
import riffet.ui.platform.redactLog
import riffet.ui.platform.rememberKeepAliveStatus
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.ThemeEntry
import riffet.ui.theme.ThemeSwatch
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.theme.LocalRiffetMotion
import riffet.ui.theme.collectAsStateWhileShown
import riffet.ui.design.Spinner
import riffet.ui.terminal.TerminalBenchScreen
import riffet.ui.settings.appearance.AppearancePage
import riffet.ui.plugins.mainPage
import riffet.ui.plugins.mainWebView
import riffet.ui.mail.MailScreen
import riffet.ui.mail.hasMailProviders
import riffet.ui.settings.diagnostics.DiagnosticsPage

private sealed interface SettingsPageRoute {
    data object Home : SettingsPageRoute
    data class Section(val section: SettingsSection, val searchTargetId: String? = null) : SettingsPageRoute
    data class Profile(val backend: NativeBackendId, val id: String, val launchOnly: Boolean = false) : SettingsPageRoute
    data class Add(val backend: NativeBackendId) : SettingsPageRoute
    data object TeamProfile : SettingsPageRoute
    data object Owner : SettingsPageRoute
    data object TerminalBench : SettingsPageRoute
    data object PairDevice : SettingsPageRoute
    data object WirelessDebugging : SettingsPageRoute
    data object EditorCommand : SettingsPageRoute
    /** One Agent's page under 「Agent」 or 「模型提供商」: the directory lists the Agents, each opens here. */
    data class Backend(val backend: NativeBackendId, val agentSettings: Boolean) : SettingsPageRoute
    /**
     * A plugin's page (plugin-clients.md §5.2): [path] the subpage, [depth] how far below where it started; [main]
     * draws it as the plugin's full page (its `main` view), which starts at the view's `root`.
     */
    data class Plugin(val pluginId: String, val path: String? = null, val depth: Int = 0, val main: Boolean = false) : SettingsPageRoute
    /** A plugin's isolated L3 responsive `main` web view hosted inside native page chrome. */
    data class PluginWeb(val pluginId: String, val viewId: String) : SettingsPageRoute
    /** A mail provider plugin's native mailbox screen (`/api/mail`). */
    data class Mail(val pluginId: String) : SettingsPageRoute
    /** One text or list value of a plugin page, edited on its own page. */
    data class PluginValue(val pluginId: String, val path: String?, val key: String, val main: Boolean = false) : SettingsPageRoute
    /** An optional client-side network channel (registered via `:features:netcap-api`). */
    data class NetworkChannel(val channelId: String) : SettingsPageRoute
}

private val LocalSettingsCategoryRoot = compositionLocalOf { false }

@Composable
internal fun AgentRecoverySettings(
    api: RiffetApi,
    session: riffet.contracts.Session,
    agentSettings: Boolean,
    onBack: () -> Unit,
    onSettingsSaved: (riffet.contracts.AppSettings) -> Unit,
    onProfilesChanged: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val controller = remember(api, session.projectId) { SettingsController(api, scope, session.projectId, onSettingsSaved, onProfilesChanged) }
    val section = if (agentSettings) SettingsSection.BACKENDS else SettingsSection.PROVIDERS
    // Recovery opens on the session's own Agent; back from it reaches the directory of all of them.
    val pages = remember { PageStack<SettingsPageRoute>(SettingsPageRoute.Section(section)).also { stack -> session.agent?.let(riffet.contracts.AgentIds::builtin)?.let { stack.push(SettingsPageRoute.Backend(it, agentSettings)) } } }
    PageHost(pages) { route, back ->
        when (route) {
            is SettingsPageRoute.Section -> BackendSettingsPage(controller, onBack, agentSettings) { pages.push(SettingsPageRoute.Backend(it, agentSettings)) }
            is SettingsPageRoute.Backend -> BackendProfilesPage(
                controller, route.backend, back, agentSettings = route.agentSettings,
                onEdit = { id -> pages.push(SettingsPageRoute.Profile(route.backend, id, launchOnly = route.agentSettings)) },
                onAdd = { pages.push(SettingsPageRoute.Add(route.backend)) },
            )
            is SettingsPageRoute.Profile -> BackendProfilePage(controller, route.backend, route.id, back, onDeleted = { pages.pop() }, launchOnly = route.launchOnly)
            is SettingsPageRoute.Add -> AddProfilePage(controller, route.backend, back, onCreated = { pages.pop() })
            else -> Unit
        }
    }
}

/** Local preferences remain usable when server settings fail to load. Each visit retains its state. */
@Composable
internal fun SettingsScreen(
    api: RiffetApi,
    /** Shared with the drawer's header; refreshed by the app. */
    owner: OwnerController,
    /** Set while the drawer asked for the owner page; cleared once pushed. */
    ownerRequested: Boolean,
    onOwnerRequestHandled: () -> Unit,
    projectId: String?,
    themeMode: ThemeMode,
    onThemeModeChange: (ThemeMode) -> Unit,
    iconPacks: riffet.ui.icons.IconPackState,
    themes: List<ThemeEntry>,
    themeId: String,
    onThemeIdChange: (String) -> Unit,
    onBack: () -> Unit,
    connection: RiffetConnection,
    onPaired: (RiffetApi) -> Unit,
    onRepair: (String?) -> Unit,
    onDisconnected: () -> Unit,
    operationScope: CoroutineScope? = null,
    connectionOperation: MutableState<String?> = remember { mutableStateOf<String?>(null) },
    /** What the home's cover names: the connected server and whether it answers. */
    cover: SettingsCoverInfo = SettingsCoverInfo.None,
    modifier: Modifier = Modifier,
    onSettingsSaved: (riffet.contracts.AppSettings) -> Unit = {},
    onProfilesChanged: () -> Unit = {},
    /** Opens a conversation a plugin page refers to (`ref: session`). */
    onOpenSession: (String) -> Unit = {},
    /** The current name of a conversation, or null when this device does not know it. */
    sessionTitle: (String) -> String? = { null },
) {
    val scope = rememberCoroutineScope()
    PageBackHandler(enabled = connectionOperation.value != null) { }
    PageLeaveGuard { connectionOperation.value == null }
    val settingsSaved by rememberUpdatedState(onSettingsSaved)
    val profilesChanged by rememberUpdatedState(onProfilesChanged)
    val controller = remember(api, projectId) { SettingsController(api, scope, projectId, { settingsSaved(it) }, { profilesChanged() }) }
    val state by controller.state.collectAsStateWhileShown()
    val tabletDismiss = LocalTabletSettingsDismiss.current
    val tablet = tabletDismiss != null
    val pages = remember {
        PageStack<SettingsPageRoute>(SettingsPageRoute.Home).apply {
            if (tablet) push(SettingsPageRoute.Section(SettingsSection.BACKENDS))
        }
    }
    val pluginServer = riffet.ui.agents.rememberPluginServer()
    val pluginControllers = remember(pluginServer, scope) { riffet.ui.plugins.PluginPageControllers(pluginServer, scope) }
    val pluginDirectory by remember(pluginServer) { pluginServer?.plugins?.state ?: kotlinx.coroutines.flow.MutableStateFlow(riffet.ui.plugins.PluginDirectoryState()) }.collectAsStateWhileShown()
    // A plugin page's state lives while one of its pages is on the stack.
    val pluginKeys = pages.entries.mapNotNull { entry ->
        when (val route = entry.route) {
            is SettingsPageRoute.Plugin -> riffet.ui.plugins.PluginPageControllers.key(route.pluginId, route.path, route.main)
            is SettingsPageRoute.PluginValue -> riffet.ui.plugins.PluginPageControllers.key(route.pluginId, route.path, route.main)
            else -> null
        }
    }.toSet()
    LaunchedEffect(pluginControllers, pluginKeys) { pluginControllers.retain(pluginKeys) }
    val openPlugin: (riffet.shared.PluginDescriptor) -> Unit = { plugin ->
        when {
            plugin.enabled && plugin.hasMailProviders -> pages.push(SettingsPageRoute.Mail(plugin.id))
            else -> {
                val webView = plugin.mainWebView.takeIf { plugin.enabled }
                if (webView != null) {
                    pages.push(SettingsPageRoute.PluginWeb(plugin.id, webView.id))
                } else {
                    val main = plugin.mainPage.takeIf { plugin.enabled }
                    pages.push(SettingsPageRoute.Plugin(plugin.id, path = main?.renderer?.root, main = main != null))
                }
            }
        }
    }
    LaunchedEffect(ownerRequested) {
        if (!ownerRequested) return@LaunchedEffect
        if (pages.current != SettingsPageRoute.Owner) {
            pages.popToRoot()
            pages.push(SettingsPageRoute.Owner)
        }
        onOwnerRequestHandled()
    }
    var searchQuery by rememberSaveable { mutableStateOf("") }
    // Search opens from the bar's key only: the cover leaves no room for a field pulled down above the list (mobile.md §4).
    var searching by rememberSaveable { mutableStateOf(false) }
    // A search result that is a row of the home itself (a choice with no page) opens that row's choice there.
    var openChoice by remember { mutableStateOf<SettingsSection?>(null) }
    val focusManager = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val detail: @Composable (Modifier) -> Unit = { pageModifier ->
    PageHost(pages, pageModifier) { route, back ->
        CompositionLocalProvider(LocalSettingsCategoryRoot provides (tablet && route is SettingsPageRoute.Section)) {
        when (route) {
            SettingsPageRoute.Home -> if (searching) SettingsPage(stringResource(Res.string.settings_title), onBack, large = true,
                search = riffet.ui.page.PageSearch(searchQuery, { searchQuery = it }, stringResource(Res.string.settings_search),
                    open = true, onClose = {
                        searching = false
                        if (tablet) pages.push(SettingsPageRoute.Section(SettingsSection.BACKENDS))
                    })) {
                SettingsSearchResults(searchQuery) { entry ->
                    focusManager.clearFocus()
                    keyboard?.hide()
                    if (entry.section.choice) {
                        searchQuery = ""
                        searching = false
                        openChoice = entry.section
                        if (tablet) pages.push(SettingsPageRoute.Section(SettingsSection.BACKENDS))
                    } else pages.push(SettingsPageRoute.Section(entry.section, entry.id))
                }
            } else SettingsHomePage(
                owner, cover, onBack,
                onOwner = { pages.push(SettingsPageRoute.Owner) },
                onServer = { pages.push(SettingsPageRoute.Section(SettingsSection.CONNECTION)) },
                onSearch = { searching = true },
                openChoice = openChoice,
            ) {
                sectionListItems(
                    themeMode, onThemeModeChange, themes, themeId, cover.server, iconPacks,
                    openChoice = openChoice, onChoiceOpened = { openChoice = null },
                ) { pages.push(SettingsPageRoute.Section(it)) }
            }
            // A section with pages of its own beneath it owns its whole page, top bar included.
            is SettingsPageRoute.Section -> if (route.section == SettingsSection.EXTENSIONS) ExtensionsPage(api, projectId, route.section.label, back)
            else if (route.section == SettingsSection.PLUGINS) riffet.ui.plugins.PluginListPage(back, openPlugin)
            else if (route.section == SettingsSection.PROVIDERS || route.section == SettingsSection.BACKENDS) {
                val agentSettings = route.section == SettingsSection.BACKENDS
                BackendSettingsPage(controller, back, agentSettings, onOpenPlugin = { id -> pluginDirectory.plugins.firstOrNull { it.id == id }?.let(openPlugin) }) {
                    pages.push(SettingsPageRoute.Backend(it, agentSettings))
                }
            } else if (route.section == SettingsSection.APPEARANCE) AppearancePage(
                route.section.label, back, sectionSearchTarget(route.searchTargetId),
                themes, themeId, onThemeIdChange,
            ) else if (route.section == SettingsSection.ABOUT) AppAboutPage(
                route.section.label, back, sectionSearchTarget(route.searchTargetId),
            ) else if (route.section == SettingsSection.DIAGNOSTICS) DiagnosticsPage(
                api, controller, route.section.label, back, sectionSearchTarget(route.searchTargetId),
                onOpenBenchmark = { pages.push(SettingsPageRoute.TerminalBench) },
            ) else if (route.section == SettingsSection.SERVICE) ServiceStatusPage(
                api, controller, route.section.label, back, sectionSearchTarget(route.searchTargetId),
            ) else if (route.section == SettingsSection.NETWORK_CHANNELS) NetworkChannelsPage(back) {
                pages.push(SettingsPageRoute.NetworkChannel(it.id))
            } else {
                val section = route.section
                val auxiliaryOptions = if (section == SettingsSection.AUXILIARY) {
                    rememberAuxiliaryModelOptions(api)
                } else null to null
                LaunchedEffect(controller, section) {
                    // The service page reads settings too, for its reclaim group, without gating on them.
                    if ((section.serverSettings || section == SettingsSection.SERVICE || section == SettingsSection.DEVICES) && controller.state.value.settings == null) controller.load()
                }
                SettingsPage(section.label, back, searchTarget = sectionSearchTarget(route.searchTargetId)) {
                    if (section.serverSettings) ControllerMessages(controller)
                    if (section.serverSettings && state.settings == null) {
                        ServerSettingsLoad(controller)
                    } else when (section) {
                        SettingsSection.THEME_MODE, SettingsSection.LANGUAGE, SettingsSection.LAUNCH_TAB -> Unit
                        SettingsSection.STYLE -> InterfaceStylePicker()
                        SettingsSection.MOTION -> MotionSection()
                        SettingsSection.GESTURES -> GesturesSection()
                        SettingsSection.APPEARANCE -> Unit
                        SettingsSection.TYPOGRAPHY -> TypographySection()
                        SettingsSection.ICONS -> {
                            if (appIconSupported) {
                                SettingsGroup(stringResource(Res.string.settings_app_icon)) { AppIconPicker() }
                                SettingsFootnote(stringResource(Res.string.settings_app_icon_footnote))
                            }
                            IconPackPicker(iconPacks)
                        }
                        SettingsSection.AUXILIARY -> AuxiliaryModelsSection(controller, auxiliaryOptions.first, auxiliaryOptions.second)
                        SettingsSection.NOTIFICATIONS -> NotificationsSection()
                        SettingsSection.INTERACTION -> InteractionSection(controller)
                        SettingsSection.ASSISTANT -> AssistantSettingsSection(api) { pages.push(SettingsPageRoute.TeamProfile) }
                        SettingsSection.TASK_BOARD -> TaskBoardSettingsSection(api, controller)
                        SettingsSection.BACKENDS -> Unit
                        SettingsSection.PROVIDERS -> Unit
                        SettingsSection.FILES -> FilesSettingsSection(controller) { pages.push(SettingsPageRoute.EditorCommand) }
                        SettingsSection.EXTENSIONS -> Unit
                        SettingsSection.PLUGINS -> Unit
                        SettingsSection.DEVICES -> DevicesSection(api) { pages.push(SettingsPageRoute.WirelessDebugging) }
                        SettingsSection.CONNECTION -> {
                            PairedServersSection(
                                connection = connection,
                                onPaired = onPaired,
                                onPair = onRepair,
                                onDisconnected = onDisconnected,
                                operationScope = operationScope,
                                connectionOperation = connectionOperation,
                                selfName = cover.server.takeIf { it.isNotBlank() },
                            )
                            LinkedServersSection(api)
                            ConnectedDevicesSection(api) { pages.push(SettingsPageRoute.PairDevice) }
                        }
                        SettingsSection.NETWORK_CHANNELS -> Unit
                        SettingsSection.SERVICE -> Unit
                        SettingsSection.DIAGNOSTICS -> Unit
                        SettingsSection.ABOUT -> Unit
                    }
                }
            }
            is SettingsPageRoute.Profile -> BackendProfilePage(controller, route.backend, route.id, back, onDeleted = { pages.pop() }, launchOnly = route.launchOnly)
            is SettingsPageRoute.Add -> AddProfilePage(controller, route.backend, back, onCreated = { pages.pop() })
            SettingsPageRoute.TeamProfile -> TeamProfilePage(api, back)
            SettingsPageRoute.Owner -> OwnerProfilePages(owner, back)
            SettingsPageRoute.PairDevice -> SettingsPage(stringResource(Res.string.settings_pair_device), back) { PairDeviceSection(api) }
            SettingsPageRoute.WirelessDebugging -> SettingsPage(stringResource(Res.string.settings_device_wireless_setup), back) { WirelessDebuggingSection() }
            SettingsPageRoute.TerminalBench -> TerminalBenchScreen(onBack = back)
            SettingsPageRoute.EditorCommand -> EditorCommandPage(controller, back)
            is SettingsPageRoute.Mail -> {
                val plugin = pluginDirectory.plugins.firstOrNull { it.id == route.pluginId }
                MailScreen(
                    api = api,
                    plugin = plugin,
                    pluginId = route.pluginId,
                    onBack = back,
                    onOpenSettings = { pages.push(SettingsPageRoute.Plugin(route.pluginId)) },
                )
            }
            is SettingsPageRoute.Plugin -> {
                val plugin = pluginDirectory.plugins.firstOrNull { it.id == route.pluginId }
                riffet.ui.plugins.PluginPageScreen(
                    controllers = pluginControllers, plugin = plugin, pluginId = route.pluginId,
                    path = route.path, depth = route.depth, main = route.main, onBack = back,
                    links = riffet.ui.plugins.PluginPageLinks(
                        openSubpage = { path, depth -> pages.push(SettingsPageRoute.Plugin(route.pluginId, path, depth, route.main)) },
                        openDetail = { pages.push(SettingsPageRoute.Plugin(route.pluginId)) },
                        openMain = {
                            val webView = plugin?.mainWebView
                            if (webView != null) pages.push(SettingsPageRoute.PluginWeb(route.pluginId, webView.id))
                            else plugin?.mainPage?.let { pages.push(SettingsPageRoute.Plugin(route.pluginId, it.renderer?.root, main = true)) }
                        },
                        openMail = if (plugin?.enabled == true && plugin.hasMailProviders) ({ pages.push(SettingsPageRoute.Mail(route.pluginId)) }) else null,
                        supportsWebMain = true,
                        mainRoot = plugin?.mainPage?.renderer?.root.takeIf { !route.main },
                        editValue = { path, key -> pages.push(SettingsPageRoute.PluginValue(route.pluginId, path, key, route.main)) },
                        openSession = onOpenSession,
                        sessionTitle = sessionTitle,
                        openAgents = { pages.push(SettingsPageRoute.Section(SettingsSection.BACKENDS)) },
                        api = api,
                    ),
                )
            }
            is SettingsPageRoute.PluginWeb -> {
                val plugin = pluginDirectory.plugins.firstOrNull { it.id == route.pluginId }
                riffet.ui.plugins.PluginWebScreen(
                    api = api,
                    server = pluginServer,
                    plugin = plugin,
                    pluginId = route.pluginId,
                    viewId = route.viewId,
                    onBack = back,
                    onOpenDetail = { pages.push(SettingsPageRoute.Plugin(route.pluginId)) },
                )
            }
            is SettingsPageRoute.PluginValue -> riffet.ui.plugins.PluginValueEditPage(
                pluginControllers, route.pluginId, route.path, route.key, main = route.main, onBack = back,
                onDone = { pages.pop() },
            )
            is SettingsPageRoute.Backend -> BackendProfilesPage(
                controller, route.backend, back, agentSettings = route.agentSettings,
                onEdit = { id -> pages.push(SettingsPageRoute.Profile(route.backend, id, launchOnly = route.agentSettings)) },
                onAdd = { pages.push(SettingsPageRoute.Add(route.backend)) },
            )
            is SettingsPageRoute.NetworkChannel -> {
                val channel = riffet.netcap.NetworkChannels.find(route.channelId)
                if (channel != null) {
                    SettingsPage(channel.title, back) {
                        channel.Content(onBack = back)
                    }
                } else {
                    LaunchedEffect(route.channelId) { back() }
                }
            }
        }
        }
    }
    }
    if (tabletDismiss != null) {
        val selected = pages.entries.lastOrNull { it.route is SettingsPageRoute.Section }?.route as? SettingsPageRoute.Section
        Row(modifier.fillMaxSize()) {
            Box(Modifier.width(AdaptiveSettingsCategoryWidth).fillMaxHeight()) {
                SettingsHomePage(
                    owner, cover, onBack = tabletDismiss,
                    onOwner = { pages.popToRoot(); pages.push(SettingsPageRoute.Owner) },
                    onServer = { pages.popToRoot(); pages.push(SettingsPageRoute.Section(SettingsSection.CONNECTION)) },
                    onSearch = { pages.popToRoot(); searching = true },
                    openChoice = openChoice,
                ) {
                    sectionListItems(
                        themeMode, onThemeModeChange, themes, themeId, cover.server, iconPacks,
                        openChoice = openChoice, onChoiceOpened = { openChoice = null },
                        tablet = true, selected = selected?.section,
                    ) { section ->
                        searching = false
                        pages.popToRoot()
                        pages.push(SettingsPageRoute.Section(section))
                    }
                }
            }
            detail(Modifier.weight(1f).fillMaxHeight().background(LocalRiffetSurfaces.current.groupedPage))
        }
    } else detail(modifier)
}

@Composable
private fun sectionSearchTarget(id: String?): SettingsSearchTarget? {
    val entry = settingsSearchCatalogue.firstOrNull { it.id == id } ?: return null
    return entry.anchor?.let { SettingsSearchTarget(entry.id, stringResource(entry.title), it) }
}

/** Material supporting labels or Cupertino trailing values, with the same destination. */
@Composable
internal fun SettingsNavigationRow(title: String, summary: String, icon: ImageVector? = null, muted: Boolean = false, onClick: () -> Unit) {
    val style = LocalInterfaceStyle.current
    val metrics = style.metrics
    val colors = LocalRiffetColors.current
    val leading: (@Composable () -> Unit)? = icon?.let { glyph -> { SettingsRowIcon(glyph) } }
    if (style.components.lists.grouped) {
        val textStyle = LocalRiffetTypography.current.row
        val measurer = androidx.compose.ui.text.rememberTextMeasurer()
        val density = androidx.compose.ui.platform.LocalDensity.current
        val leadingInset = metrics.pageInset + if (icon != null) metrics.iconSlot + metrics.controlInset else 0.dp
        androidx.compose.foundation.layout.BoxWithConstraints(Modifier.fillMaxWidth().groupDividerInset(leadingInset)) {
            val needed = with(density) {
                (measurer.measure(title, textStyle, maxLines = 1).size.width +
                    measurer.measure(summary, textStyle, maxLines = 1).size.width).toDp()
            }
            val below = !muted && summary.isNotEmpty() && needed > maxWidth - leadingInset - metrics.pageInset - metrics.controlHeight
            riffet.ui.design.GroupRow(
                title = title, subtitle = summary.takeIf { below },
                value = summary.takeIf { it.isNotEmpty() && !below && !muted },
                // A server-backed row while unconnected: the state reads quieter than a value.
                trailing = if (muted && summary.isNotEmpty()) ({ Text(summary, style = textStyle, color = colors.fg4, maxLines = 1) }) else null,
                leading = leading, chevron = true, onClick = onClick, modifier = Modifier.settingsSearchAnchor(title),
            )
        }
        return
    }
    SettingsLinkRow(title = title, subtitle = summary.takeIf { it.isNotEmpty() }, leading = leading, onClick = onClick)
}

/**
 * Settings share the same scrollable chrome and style scope as the rest of the app. Search, add and
 * the page's tools go in the bar ([search], [actions]; see mobile.md §4), not above the content.
 */
@Composable
internal fun SettingsPage(
    title: String, onBack: () -> Unit, large: Boolean = false,
    searchTarget: SettingsSearchTarget? = null,
    navigation: riffet.ui.page.PageNavigation = riffet.ui.page.PageNavigation.BACK,
    search: riffet.ui.page.PageSearch? = null,
    refreshing: Boolean = false,
    onRefresh: (() -> Unit)? = null,
    actions: @Composable androidx.compose.foundation.layout.RowScope.() -> Unit = {},
    content: @Composable ColumnScope.() -> Unit,
) {
    val typography = LocalRiffetTypography.current
    CompositionLocalProvider(
        LocalRiffetTypography provides typography.copy(subhead = typography.bodySmall, caption = typography.bodySmall),
        LocalSettingsSearchTarget provides searchTarget,
    ) {
        riffet.ui.design.GroupedSurfaces {
            val barNavigation = if (LocalSettingsCategoryRoot.current) riffet.ui.page.PageNavigation.NONE else navigation
            riffet.ui.page.ScrollablePage(title, onBack, large, compactTitle = true, navigation = barNavigation, search = search,
                refreshing = refreshing, onRefresh = onRefresh, actions = actions, content = content)
        }
    }
}

/**
 * An edit or new page (mobile.md §2.3): cancel at the start of the bar, [saveLabel] at the end,
 * enabled only with a change that can be saved. Leaving with unsaved changes, by cancel or by
 * either back, asks first. [onSave] is the caller's: it pops the page when the save succeeds and
 * keeps the page (and shows why) when it fails.
 */
@Composable
internal fun EditPage(
    title: String,
    onBack: () -> Unit,
    dirty: Boolean,
    busy: Boolean,
    onSave: () -> Unit,
    canSave: Boolean = dirty,
    saveLabel: String = stringResource(Res.string.settings_save),
    /** Off when the page sits at the root of a stack inside the page that owns the guard. */
    guard: Boolean = true,
    content: @Composable ColumnScope.() -> Unit,
) {
    if (guard) UnsavedSettingsGuard(dirty = dirty, busy = busy)
    SettingsPage(title, onBack, navigation = riffet.ui.page.PageNavigation.CLOSE, actions = {
        if (busy) riffet.ui.page.PageBarProgress()
        else riffet.ui.design.RiffetTextButton(onClick = onSave, enabled = canSave) { Text(saveLabel) }
    }, content = content)
}

@Composable
internal fun ControllerMessages(controller: SettingsController) {
    val state by controller.state.collectAsStateWhileShown()
    SnackbarNotice(state.notice, controller::consumeNotice)
    state.error?.let { PageBanner(it, SettingsNoticeKind.ERROR); Spacer(Modifier.height(12.dp)) }
    if (LocalRiffetSnackbar.current == null) {
        state.notice?.let { PageBanner(it, SettingsNoticeKind.SUCCESS); Spacer(Modifier.height(12.dp)) }
    }
}

@Composable
internal fun ServerSettingsLoad(controller: SettingsController) {
    val state by controller.state.collectAsStateWhileShown()
    if (state.loading) {
        Box(Modifier.fillMaxWidth().padding(vertical = 40.dp), contentAlignment = Alignment.Center) { Spinner(size = 20.dp) }
    } else {
        PageBanner(stringResource(Res.string.settings_load_failed_title), SettingsNoticeKind.ERROR)
        SettingsGroup(stringResource(Res.string.settings_server_settings)) {
            SettingsActionRow(stringResource(Res.string.settings_retry), controller::load)
        }
        SettingsFootnote(stringResource(Res.string.settings_load_failed_desc))
    }
}

/**
 * Enum labels are Compose resources rather than properties on the shared enums: the stored value
 * stays an id, and the displayed copy follows the app language with everything else in this screen.
 */
@Composable
internal fun textSizeLabel(value: TextSize): String = stringResource(
    when (value) {
        TextSize.SMALL -> Res.string.settings_text_size_small
        TextSize.DEFAULT -> Res.string.settings_text_size_default
        TextSize.LARGE -> Res.string.settings_text_size_large
        TextSize.LARGER -> Res.string.settings_text_size_larger
    },
)

@Composable
internal fun spacingLabel(value: Spacing): String = stringResource(
    when (value) {
        Spacing.COMPACT -> Res.string.settings_spacing_compact
        Spacing.DEFAULT -> Res.string.settings_spacing_default
        Spacing.RELAXED -> Res.string.settings_spacing_relaxed
    },
)

@Composable
internal fun pageAnimationLabel(value: PageAnimation): String = stringResource(
    when (value) {
        PageAnimation.SLIDE -> Res.string.settings_page_animation_slide
        PageAnimation.FADE -> Res.string.settings_page_animation_fade
        PageAnimation.SCALE -> Res.string.settings_page_animation_scale
        PageAnimation.NONE -> Res.string.settings_page_animation_none
    },
)

@Composable
private fun appIconLabel(value: AppIcon): String {
    val color = when (value) {
        AppIcon.BLUE, AppIcon.LIGHT_BLUE -> Res.string.settings_app_icon_blue
        AppIcon.PURPLE, AppIcon.LIGHT_PURPLE -> Res.string.settings_app_icon_purple
        AppIcon.MAGENTA, AppIcon.LIGHT_MAGENTA -> Res.string.settings_app_icon_magenta
        AppIcon.PINK, AppIcon.LIGHT_PINK -> Res.string.settings_app_icon_pink
        AppIcon.RED, AppIcon.LIGHT_RED -> Res.string.settings_app_icon_red
        AppIcon.ORANGE, AppIcon.LIGHT_ORANGE -> Res.string.settings_app_icon_orange
        AppIcon.YELLOW, AppIcon.LIGHT_YELLOW -> Res.string.settings_app_icon_yellow
        AppIcon.LIME, AppIcon.LIGHT_LIME -> Res.string.settings_app_icon_lime
        AppIcon.GREEN, AppIcon.LIGHT_GREEN -> Res.string.settings_app_icon_green
        AppIcon.CYAN, AppIcon.LIGHT_CYAN -> Res.string.settings_app_icon_cyan
        AppIcon.GRAPHITE, AppIcon.LIGHT_GRAPHITE -> Res.string.settings_app_icon_graphite
        AppIcon.WHITE -> Res.string.settings_app_icon_white
        AppIcon.LIGHT_BLACK -> Res.string.settings_app_icon_black
    }
    val label = if (value.light) Res.string.settings_app_icon_light_tile else Res.string.settings_app_icon_dark_tile
    return stringResource(label, stringResource(color))
}

@Composable
internal fun TypographySection() {
    val metrics = LocalInterfaceStyle.current.metrics
    val display = DisplaySettings.shared
    SettingsGroup(title = stringResource(Res.string.settings_preview)) {
        Column(Modifier.padding(metrics.controlInset * display.spacing.scale)) {
            Text(stringResource(Res.string.settings_preview_title), style = LocalRiffetTypography.current.title, color = LocalRiffetColors.current.fg)
            Spacer(Modifier.height(metrics.controlInset * display.spacing.scale / 2))
            Text(stringResource(Res.string.settings_preview_body), style = LocalRiffetTypography.current.body, color = LocalRiffetColors.current.fg2)
        }
    }
    SettingsGroup("") {
        TextSizeRow(display.textSize, display::changeTextSize)
        ChoiceRow(
            title = stringResource(Res.string.settings_session_spacing),
            options = Spacing.entries.map { it.name to spacingLabel(it) },
            value = display.spacing.name,
            onSelect = { name -> Spacing.entries.firstOrNull { it.name == name }?.let(display::changeSpacing) },
        )
    }
}

/** 文字大小 as a stepped slider, the way Android's own font-size setting reads. */
@Composable
private fun TextSizeRow(value: TextSize, onChange: (TextSize) -> Unit) {
    val colors = LocalRiffetColors.current
    val typography = LocalRiffetTypography.current
    val sizes = TextSize.entries
    Column(modifier = Modifier.fillMaxWidth().settingsSearchAnchor(stringResource(Res.string.settings_text_size)).padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 4.dp)) {
        Row {
            Text(stringResource(Res.string.settings_text_size), style = typography.row, color = colors.fg, modifier = Modifier.weight(1f))
            Text(textSizeLabel(value), style = typography.bodySmall, color = colors.fg3)
        }
        RiffetSlider(
            value = sizes.indexOf(value).toFloat(),
            onValueChange = { position -> sizes.getOrNull(position.roundToInt())?.takeIf { it != value }?.let(onChange) },
            valueRange = 0f..sizes.lastIndex.toFloat(),
            steps = sizes.size - 2,
        )
    }
}

private val DarkIconTile = Color(0xFF15171A)

/** Launcher artwork keeps its own colours regardless of the settings page theme. */
@Composable
private fun AppIconTile(icon: AppIcon, size: Dp) {
    val shape = RoundedCornerShape(size * 0.225f)
    Box(
        modifier = Modifier.size(size).clip(shape).background(if (icon.light) Color.White else DarkIconTile)
            .border(LocalInterfaceStyle.current.metrics.hairlineWidth, LocalRiffetColors.current.line, shape),
        contentAlignment = Alignment.Center,
    ) {
        // The favicon's proportions: the 24-unit mark scaled to 0.87 of the tile.
        BrandMark(fg = if (icon.light) Color.Black else Color.White, accent = icon.accent, modifier = Modifier.fillMaxSize(0.87f))
    }
}

/** The current launcher icon opens a scrollable list of variants grouped by background. */
@Composable
internal fun AppIconPicker() {
    var current by remember { mutableStateOf(currentAppIcon()) }
    var open by remember { mutableStateOf(false) }
    Box {
        riffet.ui.design.GroupRow(
            title = appIconLabel(current),
            leading = { AppIconTile(current, 32.dp) },
            chevron = true, chevronIcon = RiffetIcons.ChevronsUpDown,
            role = Role.DropdownList,
            onClick = { open = true },
        )
        RiffetDropdownMenu(expanded = open, onDismissRequest = { open = false }, modifier = Modifier.widthIn(min = 224.dp)) {
            AppIcon.entries.forEach { icon ->
                if (icon == AppIcon.BLUE) RiffetMenuSeparator()
                RiffetMenuItem(
                    onClick = {
                        open = false
                        if (icon != current) {
                            setAppIcon(icon)
                            current = icon
                        }
                    },
                    selected = icon == current,
                    showCheck = true,
                    leading = { AppIconTile(icon, 24.dp) },
                ) { Text(appIconLabel(icon)) }
            }
        }
    }
}

@Composable
private fun ChoiceRow(
    title: String,
    options: List<Pair<String, String>>,
    value: String,
    description: String? = null,
    enabled: Boolean = true,
    onSelect: (String) -> Unit,
) = SettingsChoiceRow(title, options, value, subtitle = description, enabled = enabled, onSelect = onSelect)

@Composable
private fun FeatureSwitch(feature: NativeFeature, title: String, description: String? = null) {
    if (!feature.supported) return
    val features = LocalNativeFeatures.current
    SettingsSwitchRow(title, description, checked = features.isOn(feature), onCheckedChange = { features.set(feature, it) })
}

@Composable
internal fun NotificationsSection() {
    val access = rememberNotificationAccess()
    SettingsGroup("") {
        FeatureSwitch(NativeFeature.ALERTS, stringResource(Res.string.settings_session_alerts), stringResource(Res.string.settings_session_alerts_desc))
    }
    // The switches and the ways out to the system's own pages are separate groups: a card reads as one kind of row.
    if (access != NotificationAccess.ALLOWED) {
        SettingsGroup("") { SettingsActionRow(stringResource(Res.string.setp_notification_allow), onClick = ::openNotificationSettings) }
        SettingsFootnote(stringResource(Res.string.setp_notification_blocked_desc))
    }
    SettingsGroup(stringResource(Res.string.settings_background)) {
        FeatureSwitch(NativeFeature.BACKGROUND_WATCH, stringResource(Res.string.settings_background_sessions), stringResource(Res.string.settings_background_sessions_desc))
    }
    KeepAliveRows()
}

/**
 * The system and maker switches that decide whether the keep-alive service actually stays online
 * in the background (docs/MOBILE.md「通知」). Each opens the system's own page; state is read back
 * when the app regains focus.
 */
@Composable
private fun KeepAliveRows() {
    val status = rememberKeepAliveStatus() ?: return
    fun open(page: KeepAlivePage) {
        KeepAliveNotice.dismiss()
        openKeepAlivePage(page)
    }
    val hint = when (status.vendor) {
        KeepAliveVendor.OPPO -> Res.string.settings_keepalive_hint_oppo
        KeepAliveVendor.XIAOMI -> Res.string.settings_keepalive_hint_xiaomi
        KeepAliveVendor.VIVO -> Res.string.settings_keepalive_hint_vivo
        KeepAliveVendor.HUAWEI, KeepAliveVendor.HONOR -> Res.string.settings_keepalive_hint_huawei
        KeepAliveVendor.SAMSUNG, null -> Res.string.settings_keepalive_hint_default
    }
    SettingsGroup("") {
        if (status.batteryExempt == false) SettingsActionRow(
            stringResource(Res.string.setp_keepalive_battery_allow),
            onClick = { open(KeepAlivePage.BATTERY) },
        )
        SettingsActionRow(stringResource(Res.string.settings_keepalive_background), onClick = { open(KeepAlivePage.BACKGROUND) })
        if (status.autostart) SettingsActionRow(stringResource(Res.string.setp_keepalive_autostart_allow), onClick = { open(KeepAlivePage.AUTOSTART) })
    }
    // Where the maker hides the switch, and whether the connection has already been cut: what the reader cannot see.
    val cutOff = if (KeepAliveNotice.cutOffAt != null) stringResource(Res.string.settings_keepalive_cutoff) else null
    SettingsFootnote(listOfNotNull(cutOff, stringResource(hint)).joinToString(" "))
}

/** 确认操作前验证本人, as on iPhone: turning it on needs one successful verification. */
@Composable
private fun ApprovalVerificationGroup() {
    val availability = remember { approvalVerificationAvailability() }
    if (availability == VerificationAvailability.UNSUPPORTED) return
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var failure by remember { mutableStateOf<String?>(null) }
    val on = ApprovalVerification.required
    SettingsGroup(stringResource(Res.string.settings_verify_group)) {
        SettingsSwitchRow(
            stringResource(Res.string.settings_verify_approvals),
            failure ?: when {
                availability == VerificationAvailability.NOT_ENROLLED && !on -> stringResource(Res.string.settings_verify_unavailable)
                else -> stringResource(Res.string.settings_verify_approvals_desc)
            },
            checked = on,
            enabled = !busy && (on || availability == VerificationAvailability.AVAILABLE),
            onCheckedChange = { enable ->
                failure = null
                if (!enable) {
                    ApprovalVerification.setRequired(false)
                    return@SettingsSwitchRow
                }
                busy = true
                scope.launch {
                    try {
                        val passed = ApprovalVerification.authenticate(getString(Res.string.settings_verify_enable_reason))
                        if (passed) ApprovalVerification.setRequired(true)
                        else failure = getString(Res.string.settings_verify_enable_failed)
                    } finally {
                        busy = false
                    }
                }
            },
        )
    }
}

@Composable
private fun InteractionSection(controller: SettingsController) {
    val state by controller.state.collectAsStateWhileShown()
    val settings = state.settings ?: return
    SettingsGroup("") {
        ChoiceRow(
            title = stringResource(Res.string.settings_task_output_to),
            options = listOf("queue" to stringResource(Res.string.settings_queue), "steer" to stringResource(Res.string.settings_steer)),
            value = if (settings.composerRunningBehavior == "steer") "steer" else "queue",
            onSelect = { controller.saveSettings(AppSettingsUpdate(composerRunningBehavior = it)) },
        )
    }
    ApprovalVerificationGroup()
}

@Composable
internal fun MotionSection() {
    val display = DisplaySettings.shared
    SettingsGroup("") {
        ChoiceRow(
            title = stringResource(Res.string.settings_page_animation),
            options = PageAnimation.entries.map { it.name to pageAnimationLabel(it) },
            value = display.pageAnimation.name,
            onSelect = { name -> PageAnimation.entries.firstOrNull { it.name == name }?.let(display::changePageAnimation) },
        )
        FeatureSwitch(NativeFeature.FADE_IN, stringResource(Res.string.settings_fade_in), stringResource(Res.string.settings_fade_in_desc))
    }
}

@Composable
internal fun GesturesSection() {
    SettingsGroup("") {
        FeatureSwitch(NativeFeature.SWIPE_BACK, stringResource(Res.string.settings_swipe_back))
        FeatureSwitch(NativeFeature.PREDICTIVE_BACK, stringResource(Res.string.settings_predictive_back))
        FeatureSwitch(NativeFeature.HAPTICS, stringResource(Res.string.settings_haptics))
    }
}

private val IDLE_RECLAIM_PRESETS = listOf(0, 60, 360, 1440)
private val MEMORY_LIMIT_PRESETS_MB = listOf(0, 2048, 4096, 8192, 16384)

/** The presets, plus a value set elsewhere (another client, the API) so the control still shows it. */
private fun withCurrent(presets: List<Int>, current: Int) = if (current in presets) presets else (presets + current).sorted()

@Composable
private fun idleLabel(minutes: Int) = when {
    minutes == 0 -> stringResource(Res.string.settings_extra_idle_off)
    minutes % 60 == 0 -> stringResource(Res.string.settings_extra_idle_hours, minutes / 60)
    else -> stringResource(Res.string.settings_extra_idle_minutes, minutes)
}

@Composable
private fun memoryLabel(mb: Int) = when {
    mb == 0 -> stringResource(Res.string.settings_reclaim_unlimited)
    mb % 1024 == 0 -> stringResource(Res.string.settings_reclaim_limit_gb, mb / 1024)
    else -> "$mb MB"
}

/** When the server stops the CLIs of conversations nobody uses; the next message resumes them. */
@Composable
internal fun ReclaimSection(controller: SettingsController) {
    val state by controller.state.collectAsStateWhileShown()
    ControllerMessages(controller)
    val settings = state.settings ?: return
    val idle = settings.idleReclaimMinutes ?: AGENT_PROCESS_BUDGET_IDLE_MINUTES
    val memoryMb = settings.maxAgentMemoryMb ?: (AGENT_PROCESS_BUDGET_MEMORY_BYTES / (1024 * 1024)).toInt()
    val reclaimSaveFailed = stringResource(Res.string.settings_reclaim_save_failed)
    fun save(patch: AppSettingsUpdate) = controller.saveSettings(patch, failureMessage = reclaimSaveFailed)
    SettingsGroup(stringResource(Res.string.settings_reclaim)) {
        ChoiceRow(
            title = stringResource(Res.string.settings_reclaim_idle),
            description = stringResource(Res.string.settings_reclaim_idle_desc),
            options = withCurrent(IDLE_RECLAIM_PRESETS, idle).map { it.toString() to idleLabel(it) },
            value = idle.toString(),
            enabled = !state.saving,
            onSelect = { if (it.toInt() != idle) save(AppSettingsUpdate(idleReclaimMinutes = it.toInt())) },
        )
        ChoiceRow(
            title = stringResource(Res.string.settings_reclaim_memory),
            options = withCurrent(MEMORY_LIMIT_PRESETS_MB, memoryMb).map { it.toString() to memoryLabel(it) },
            value = memoryMb.toString(),
            enabled = !state.saving,
            onSelect = { if (it.toInt() != memoryMb) save(AppSettingsUpdate(maxAgentMemoryMb = it.toInt())) },
        )
    }
}

@Composable
private fun FilesSettingsSection(controller: SettingsController, onEditEditor: () -> Unit) {
    val state by controller.state.collectAsStateWhileShown()
    val settings = state.settings ?: return
    val savedMessage = stringResource(Res.string.settings_saved)
    SettingsGroup(stringResource(Res.string.settings_file_access)) {
        SettingsSwitchRow(
            stringResource(Res.string.settings_allow_outside_read),
            stringResource(Res.string.settings_allow_outside_read_desc),
            checked = settings.allowOutsideRead != false,
            enabled = !state.saving,
            onCheckedChange = { controller.saveSettings(AppSettingsUpdate(allowOutsideRead = it), savedMessage) },
        )
    }
    // One value, edited on its own page (mobile.md §2.3), not a field and a save button inside the card.
    val title = stringResource(Res.string.settings_editor_command)
    SettingsGroup(stringResource(Res.string.settings_editor)) {
        SettingsNavigationRow(title, settings.editorCommand?.takeIf { it.isNotBlank() } ?: stringResource(Res.string.session_not_set), onClick = onEditEditor)
    }
}

/** 编辑器命令 as an edit page: the field, its one note, save in the bar; leaving with a change asks first. */
@Composable
private fun EditorCommandPage(controller: SettingsController, onBack: () -> Unit) {
    val state by controller.state.collectAsStateWhileShown()
    val saved = state.settings?.editorCommand.orEmpty()
    var draft by remember { mutableStateOf(saved) }
    val pageBack = riffet.ui.page.LocalPageBack.current
    val savedMessage = stringResource(Res.string.settings_saved)
    val title = stringResource(Res.string.settings_editor_command)
    val save = {
        controller.saveSettings(AppSettingsUpdate(editorCommand = draft.trim()), savedMessage) { pageBack?.leaveConfirmed() ?: onBack() }
    }
    EditPage(title, onBack, dirty = draft.trim() != saved, busy = state.saving, onSave = save) {
        state.error?.let { PageBanner(it, SettingsNoticeKind.ERROR); Spacer(Modifier.height(LocalInterfaceStyle.current.metrics.controlInset)) }
        SettingsGroup("") {
            riffet.ui.design.GroupField(value = draft, onValueChange = { draft = it }, placeholder = "cursor", mono = true)
        }
        SettingsFootnote(stringResource(Res.string.settings_editor_command_desc))
    }
}

@Composable
internal fun AppAboutSection(onUpdates: () -> Unit, onNotes: () -> Unit) {
    val info = remember { appBuildInfo() }
    val uriHandler = LocalUriHandler.current
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    SettingsGroup("Riffet") {
        SettingsValueRow(stringResource(Res.string.settings_app_version), info.version)
        SettingsValueRow(stringResource(Res.string.settings_build_number), info.build)
        SettingsValueRow(stringResource(Res.string.settings_platform), info.platform)
    }
    appUpdates?.let { UpdateLinks(it, onUpdates, onNotes) }
    SettingsGroup("") {
        GroupRow(
            title = "GitHub",
            value = "riffable/riffet",
            trailing = {
                Icon(
                    RiffetIcons.ExternalLink,
                    contentDescription = null,
                    tint = colors.fg4,
                    modifier = Modifier.size(metrics.smallIconSize),
                )
            },
            onClick = { runCatching { uriHandler.openUri("https://github.com/riffable/riffet") } },
        )
    }
}
