package riffet.ui.app

import riffet.ui.page.LocalPageBackDispatcher
import riffet.ui.page.LocalPageCoversBars
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.page.LocalWorkbenchInsets
import riffet.ui.page.PageHost
import riffet.ui.composer.Reveal
import riffet.ui.page.RiffetSnackbar
import riffet.ui.page.StyleSnackbar
import riffet.ui.page.aboveBottomBars
import riffet.ui.page.coverSystemBars
import riffet.ui.page.dismissSnackbarOnTouch

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Scaffold
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.unit.Density
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import org.jetbrains.compose.resources.stringResource
import riffet.shared.AppPreferences
import riffet.shared.DisplaySettings
import riffet.shared.LocalNativeFeatures
import riffet.shared.NativeFeatures
import riffet.shared.NotificationAccess
import riffet.shared.PreferenceKeys
import riffet.shared.RiffetApi
import riffet.shared.RiffetConnection
import riffet.shared.ThemeId
import riffet.shared.ThemeMode
import riffet.shared.createAppPreferences
import riffet.shared.isAssistant
import riffet.shared.rememberNotificationAccess
import riffet.shared.serverOrigin
import riffet.ui.composer.ComposerDrafts
import riffet.ui.composer.LocalComposerDrafts
import riffet.ui.composer.LocalCreationScope
import riffet.ui.design.riffetMaterialSource
import riffet.ui.downloads.DownloadFeedback
import riffet.ui.downloads.DownloadsScreen
import riffet.ui.files.FilesPanel
import riffet.ui.focus.FocusCoordinator
import riffet.ui.focus.LocalFocusCoordinator
import riffet.ui.focus.keyboardPadding
import riffet.ui.gesture.horizontalSwipeArbiter
import riffet.ui.git.GitPanel
import riffet.ui.interaction.InteractionDrafts
import riffet.ui.interaction.LocalInteractionDrafts
import riffet.ui.interaction.LocalTerminalOpen
import riffet.ui.onboarding.LocalSetupActions
import riffet.ui.onboarding.OnboardingFlow
import riffet.ui.onboarding.OnboardingPage
import riffet.ui.onboarding.SetupActions
import riffet.ui.pairing.PairingScreen
import riffet.ui.platform.RiffetImageAuth
import riffet.ui.plugins.PluginPageControllers
import riffet.ui.session.SubagentScreen
import riffet.ui.settings.AgentRecoverySettings
import riffet.ui.settings.ExtensionsPage
import riffet.ui.settings.LocalSettingsScreen
import riffet.ui.settings.OwnerController
import riffet.ui.settings.SettingsScreen
import riffet.ui.state.SessionStore
import riffet.ui.stats.StatsScreen
import riffet.ui.terminal.TerminalScreen
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.RiffetTheme
import riffet.ui.theme.applyWorkbenchAppearance
import riffet.ui.theme.themeCatalog
import riffet.ui.timeline.ImageViewerHost
import riffet_mobile.shared.generated.resources.*
import riffet_mobile.shared.generated.resources.assistant_abilities

/**
 * The root composable.
 *
 * `store == null` means no working connection exists yet: the first launch shows the full-screen
 * onboarding, and otherwise the tabs run with the server-backed pages replaced by the setup island and the
 * empty state ([UnconnectedWorkbench]). Otherwise
 * the workbench is always composed — the 新会话 / 任务 / 设置 tabs, with the open session over them —
 * and re-pairing, statistics, downloads and the project panels are drawn over it. Keeping the workbench mounted
 * under them is what lets "back" from Git land on the same scroll position and the same draft.
 */
@Composable
fun RiffetApp(
    installed: InstalledWorkbench?,
    load: TempoLoad,
    connection: RiffetConnection,
    connectionScope: CoroutineScope,
    onPaired: (RiffetApi) -> Unit,
    navigation: RiffetNavigation,
    modifier: Modifier = Modifier,
    onDisconnected: () -> Unit = {},
    drafts: ComposerDrafts? = null,
    /** Asks the system for notifications and calls back once it answered; null where there is nothing to ask. */
    requestNotifications: ((() -> Unit) -> Unit)? = null,
    /** Whether any server was ever paired on this device, read before the first frame; true keeps the first-launch onboarding away. */
    hasSavedPairing: Boolean = true,
    deviceAppearance: WorkbenchAppearance? = null,
) {
    val preferences = remember { createAppPreferences() }
    var themeMode by remember { mutableStateOf(preferences.themeMode()) }
    // The palette is its own preference, not a fourth `ThemeMode`: "follow the system" picks the mode
    // only, so the chosen palette still applies after dark.
    //
    // The stored value is a plain string, not a [ThemeId]: the picker also lists themes from the
    // server's shared library, which this build cannot enumerate. An id that does not resolve paints
    // the default and is left in storage until a *successful* fetch proves it is gone.
    var themeId by remember { mutableStateOf(ThemeId.stored(preferences.string(PreferenceKeys.THEME_ID))) }
    val store = installed?.store
    val api = installed?.api
    DisposableEffect(api) {
        val uninstall = RiffetImageAuth.install { api }
        onDispose { uninstall() }
    }
    val iconPacks = riffet.ui.icons.rememberIconPacks(api, preferences, installed?.tempo)
    val appearanceResources = rememberAppearanceResources(api, installed?.tempo)
    val origin = api?.baseUrl?.let(::serverOrigin)
    val serverPreferences = remember(preferences, origin) { serverPreferences(preferences, origin) }
    val composerDraftsRoot = drafts ?: remember(preferences) { ComposerDrafts(preferences) }
    val composerDrafts = remember(composerDraftsRoot, origin) { composerDraftsRoot.forServer(origin) }
    val disconnected: () -> Unit = {
        navigation.resetForServer()
        onDisconnected()
    }
    // First launch: only a device that never finished or skipped it and has no saved pairing sees it.
    var onboardingStage by rememberSaveable {
        mutableIntStateOf(if (store != null || hasSavedPairing || preferences.string(ONBOARDING_KEY) != null) ONBOARDING_OFF else OnboardingPage.WELCOME.ordinal)
    }
    val notificationsOpen = rememberNotificationAccess() != NotificationAccess.ALLOWED
    // Decided once at the start: granting it on the page must not drop the page from under the reader.
    val onboardingNotify = rememberSaveable { requestNotifications != null && notificationsOpen }
    val finishOnboarding: () -> Unit = {
        preferences.setString(ONBOARDING_KEY, "1")
        onboardingStage = ONBOARDING_OFF
        navigation.tabRestored = true
        navigation.tab = HomeTab.NEW_SESSION
    }
    LaunchedEffect(Unit) {
        // An existing pairing (an upgrade) never sees it.
        if ((store != null || hasSavedPairing) && preferences.string(ONBOARDING_KEY) == null) preferences.setString(ONBOARDING_KEY, "1")
    }
    // Pairing can finish after the initiating Activity has gone. Advance the current onboarding.
    LaunchedEffect(store) {
        if (store != null && onboardingStage == OnboardingPage.CONNECT.ordinal) {
            if (onboardingNotify) onboardingStage = OnboardingPage.NOTIFY.ordinal else finishOnboarding()
        }
    }
    val paired: (RiffetApi) -> Unit = { next ->
        navigation.resetForServer()
        navigation.restored = true
        onPaired(next)
    }
    val setupActions = remember(connection, navigation) {
        SetupActions(
            connection = connection,
            busy = navigation.connectionOperation,
            scan = { navigation.requestPairing(scan = true) },
            connectTo = { address -> navigation.requestPairing(address) },
            enterAddress = { navigation.requestPairing() },
            showSetup = { navigation.tab = HomeTab.NEW_SESSION },
        )
    }
    val themes = installed?.themes?.entries ?: themeCatalog(null)
    val currentTheme = themes.firstOrNull { it.id == themeId } ?: themes.first()
    // One writer, held here rather than in the settings screen, so the persisted value and the
    // painted theme can never disagree.
    val onThemeMode: (ThemeMode) -> Unit = { mode ->
        preferences.setThemeMode(mode)
        themeMode = mode
    }
    val onThemeId: (String) -> Unit = { id ->
        if (themes.any { it.id == id }) {
            appearanceResources?.select(riffet.ui.theme.AppearanceSlot.PALETTE, "default")
            preferences.setString(PreferenceKeys.THEME_ID, id)
            themeId = id
        }
    }
    val applyAppearance by rememberUpdatedState { arguments: kotlinx.serialization.json.JsonObject ->
        applyWorkbenchAppearance(arguments, preferences, themes, appearanceResources, onThemeId, onThemeMode)
    }
    DisposableEffect(deviceAppearance, api, appearanceResources) {
        val detach = if (deviceAppearance != null && api != null && appearanceResources != null) {
            deviceAppearance.bind(api) { arguments -> applyAppearance(arguments) }
        } else null
        onDispose { detach?.invoke() }
    }
    val darkTheme = when (themeMode) {
        ThemeMode.SYSTEM -> isSystemInDarkTheme()
        ThemeMode.LIGHT -> false
        ThemeMode.DARK -> true
    }

    androidx.compose.runtime.SideEffect {
        val activeTheme = appearanceResources?.palette ?: currentTheme
        val colors = if (darkTheme) activeTheme.dark else activeTheme.light
        api?.terminalAppearance = riffet.contracts.TerminalAppearance.fromArgb(colors.fg.toArgb(),
            if (darkTheme && DisplaySettings.shared.amoled) androidx.compose.ui.graphics.Color.Black.toArgb() else colors.bg.toArgb())
    }

    // Only a successful server response proves a stored custom palette was deleted.
    val synced = installed?.themes?.synced == true
    LaunchedEffect(installed, synced) {
        if (synced && themeId.startsWith("custom-") && themes.none { it.id == themeId }) {
            themeId = ThemeId.DEFAULT.id
            preferences.setString(PreferenceKeys.THEME_ID, themeId)
        }
    }

    val display = DisplaySettings.shared
    RiffetTheme(darkTheme = darkTheme, entry = appearanceResources?.palette ?: currentTheme, interfaceStyle = display.interfaceStyle, amoled = display.amoled,
        surfaceMaterial = display.surfaceMaterial, materialStrength = display.materialStrength,
        pageAnimation = display.pageAnimation,
        uiFont = appearanceResources?.uiFont, monoFont = appearanceResources?.monoFont,
        codeThemeId = display.codeTheme,
        customCodeThemes = themes.filter { it.syntax != null }) {
        val density = LocalDensity.current
        val focusCoordinator = remember(store) { FocusCoordinator() }
        // Keep confirmation drafts across page navigation and session switches, scoped to the server.
        val serverInteractionDrafts = remember { mutableMapOf<String?, InteractionDrafts>() }
        val interactionDrafts = remember(origin) { serverInteractionDrafts.getOrPut(origin) { InteractionDrafts() } }
        val snackbar = remember(store, navigation) {
            RiffetSnackbar {
                Triple(navigation.pages.currentId, navigation.session?.id, navigation.tab to navigation.teamPage)
            }
        }
        val hub = installed?.plugins
        key(store) {
          val usagePageScope = rememberCoroutineScope()
          CompositionLocalProvider(
              riffet.ui.agents.LocalPluginHub provides hub,
              riffet.ui.plugins.LocalPluginLists provides store?.list,
              riffet.ui.pickers.LocalOpenUsageDetails provides { details, onChanged ->
                  if (api != null) navigation.pages.push(RiffetPage.PluginUsage(details, owner = api, onChanged = onChanged))
              },
          ) {
            val usageControllers = remember(hub, usagePageScope) { PluginPageControllers(hub?.server(""), usagePageScope) }
            LaunchedEffect(usageControllers, navigation.pages) {
                snapshotFlow {
                    navigation.pages.entries.mapNotNull { entry ->
                        (entry.route as? RiffetPage.PluginUsage)?.takeIf { it.owner === api }?.let {
                            PluginPageControllers.key(it.details.pluginId, it.details.path, it.main)
                        }
                    }.toSet()
                }.collect { usageControllers.retain(it) }
            }
            val roster = riffet.ui.agents.rememberAgentRosterState(
                gate = { installed?.tempo?.awaitContent(); installed?.tempo?.work?.checkpoint() },
            ).roster
            CompositionLocalProvider(
                riffet.ui.platform.LocalImageScope provides installed?.imageScope,
                riffet.ui.agents.LocalAgentRoster provides roster,
                riffet.ui.icons.LocalIconVectors provides iconPacks.vectors,
                riffet.ui.theme.LocalAppearanceResources provides appearanceResources,
                LocalComposerDrafts provides composerDrafts,
                LocalCreationScope provides installed?.scope,
                LocalRiffetSnackbar provides snackbar,
                riffet.ui.design.LocalUserEdit provides snackbar::interact,
                LocalNativeFeatures provides NativeFeatures.shared,
                LocalSetupActions provides setupActions,
                LocalFocusCoordinator provides focusCoordinator,
                LocalInteractionDrafts provides interactionDrafts,
                LocalPageBackDispatcher provides navigation.backDispatcher,
                riffet.ui.theme.LocalWarmupAllowed provides remember(load) { { load.canWarm } },
                riffet.ui.theme.LocalTabSwitching provides remember(load) { { load.tabSwitching } },
                riffet.ui.design.LocalTempoCapabilities provides load.capabilities,
                // 文字大小 rides on the system's own font scale, so every `sp` in the app follows it.
                LocalDensity provides Density(density.density, density.fontScale * display.textSize.scale),
            ) {
                val colors = LocalRiffetColors.current
                // Outlives the row or sheet that started a write, so leaving it mid-request cannot cancel it.
                // A paired write survives Activity recreation and ends with the installed store.
                val scope = installed?.scope ?: connectionScope
                // One per server, shared by the drawer's header and the settings pages.
                val owner = remember(api, scope) { api?.let { OwnerController(it, scope) } }
                RefreshOwnerOnResume(owner, installed?.tempo)
                CheckUpdatesOnResume(installed?.tempo)
                if (onboardingStage < 0) UpdateReminderHost(navigation, load)

                ImageViewerHost(owner = navigation.session?.id to navigation.pages.entries.last()) {
                Scaffold(
                    modifier = modifier.fillMaxSize().horizontalSwipeArbiter(),
                    containerColor = colors.bg,
                    contentColor = colors.fg,
                    snackbarHost = { AppSnackbarHost(snackbar, navigation) },
                ) { insets ->
                    // The keyboard shrinks each page instead of pushing the window up, so the header
                    // stays on screen and the composer sits right above the keyboard. It is applied per
                    // page, not here: the tabs let the keyboard cover their bottom bar (`HomeShell`).
                    Box(modifier = Modifier.fillMaxSize().dismissSnackbarOnTouch(snackbar).padding(insets).consumeWindowInsets(insets)) {
                      CompositionLocalProvider(LocalPageCoversBars provides true, LocalWorkbenchInsets provides insets) {
                        // Keep a stable backdrop under the system bars while page alpha layers clip
                        // their overflow during transitions. Isolated so LIVE_MATERIAL flips never recompose RiffetApp.
                        RootMaterialBackdrop(origin = origin, modifier = Modifier.matchParentSize())
                        if (onboardingStage >= 0) Box(Modifier.fillMaxSize().keyboardPadding()) {
                            if (navigation.pairingRequested) {
                                PairingScreen(connection = connection, onPaired = paired, initialAddress = navigation.pairingAddress.orEmpty(), startWithScan = navigation.pairingScan, operationScope = connectionScope, connectionOperation = navigation.connectionOperation, onCancel = { navigation.pairingRequested = false })
                            } else OnboardingFlow(
                                page = OnboardingPage.entries[onboardingStage],
                                pages = if (onboardingNotify) OnboardingPage.entries else OnboardingPage.entries.filter { it != OnboardingPage.NOTIFY },
                                onPage = { onboardingStage = it.ordinal },
                                onFinish = finishOnboarding,
                                actions = setupActions,
                                requestNotifications = requestNotifications,
                            )
                        } else if (installed == null || store == null) {
                            PageHost(stack = navigation.pages) { page, back ->
                                Box(Modifier.fillMaxSize().then(if (page == RiffetPage.Workbench) Modifier else Modifier.keyboardPadding())) {
                                    when (page) {
                                        RiffetPage.Workbench -> UnconnectedWorkbench(
                                            navigation = navigation, connection = connection, onPaired = paired, scope = scope,
                                            settings = {
                                                LocalSettingsScreen(
                                                    themeMode = themeMode,
                                                    onThemeModeChange = onThemeMode,
                                                    iconPacks = iconPacks,
                                                    themes = themes,
                                                    themeId = themeId,
                                                    onThemeIdChange = onThemeId,
                                                    onBack = { navigation.tab = HomeTab.NEW_SESSION },
                                                    connection = connection,
                                                    onPaired = paired,
                                                    onRepair = { address -> navigation.requestPairing(address) },
                                                    onDisconnected = disconnected,
                                                    operationScope = connectionScope,
                                                    connectionOperation = navigation.connectionOperation,
                                                )
                                            },
                                        )
                                        RiffetPage.Pairing -> PairingScreen(
                                            connection = connection,
                                            onPaired = paired,
                                            initialAddress = navigation.pairingAddress.orEmpty(),
                                            startWithScan = navigation.pairingScan,
                                            onCancel = back,
                                            operationScope = connectionScope,
                                            connectionOperation = navigation.connectionOperation,
                                        )
                                        RiffetPage.ReleaseNotes -> riffet.ui.settings.ReleaseNotesPage(onBack = back)
                                        RiffetPage.Downloads -> DownloadsScreen(api = null, projectName = { null }, onBack = back)
                                        else -> Unit
                                    }
                                }
                            }
                        } else {
                            val signedOut by store.unauthenticated.collectAsState()
                            // A rejected token cannot recover by itself; pairing again is the only way on.
                            LaunchedEffect(store, signedOut) {
                                if (signedOut) {
                                    navigation.requestPairing(api?.baseUrl)
                                }
                            }
                            PageHost(stack = navigation.pages) { page, back ->
                                Box(Modifier.fillMaxSize().then(if (page == RiffetPage.Workbench) Modifier else Modifier.keyboardPadding())) {
                                when (page) {
                                    RiffetPage.Workbench -> Workbench(
                                        installed = installed, navigation = navigation, load = load,
                                        preferences = serverPreferences, connectionScope = connectionScope,
                                        connection = connection,
                                        onPaired = paired,
                                        settings = {
                                            if (api != null && owner != null) SettingsScreen(
                                                api = api,
                                                owner = owner,
                                                ownerRequested = navigation.ownerPageRequested,
                                                onOwnerRequestHandled = { navigation.ownerPageRequested = false },
                                                projectId = navigation.projectId ?: store.list.value.projects.firstOrNull { !it.isAssistant }?.id,
                                                themeMode = themeMode,
                                                onThemeModeChange = onThemeMode,
                                                iconPacks = iconPacks,
                                                themes = themes,
                                                themeId = themeId,
                                                onThemeIdChange = onThemeId,
                                                onBack = { navigation.tab = HomeTab.TASKS },
                                                connection = connection,
                                                onPaired = paired,
                                                onRepair = { address -> navigation.requestPairing(address) },
                                                onDisconnected = disconnected,
                                                operationScope = connectionScope,
                                                connectionOperation = navigation.connectionOperation,
                                                cover = rememberSettingsCover(store, api),
                                                onSettingsSaved = store::applySavedSettings,
                                                onProfilesChanged = store::invalidateBackendCatalog,
                                                onOpenSession = { id -> navigation.request(id) },
                                                sessionTitle = { id -> store.list.value.sessions.firstOrNull { it.id == id }?.shownTitle },
                                            )
                                        },
                                    )
                                    RiffetPage.Inbox -> riffet.ui.inbox.InboxScreen(
                                        store = store,
                                        inbox = installed.inbox,
                                        onBack = back,
                                        onOpenSession = { target ->
                                            store.select(target)
                                            navigation.openInboxSession(target.id)
                                        },
                                        onOpenSessionById = { id ->
                                            val target = store.list.value.sessions.firstOrNull { it.id == id }
                                            if (target != null) {
                                                store.select(target)
                                                navigation.openInboxSession(target.id)
                                            } else {
                                                navigation.inboxOpen = false
                                                navigation.request(id)
                                            }
                                        },
                                        onOpenApproval = { entry ->
                                            navigation.openApproval(entry.serverId, entry.approval.pluginId, entry.approval.id)
                                        },
                                    )
                                    is RiffetPage.InboxSession -> {
                                        val list by store.list.collectAsState()
                                        val open = list.sessions.firstOrNull { it.id == page.sessionId }
                                        if (open == null) {
                                            LaunchedEffect(page.sessionId) { back() }
                                        } else {
                                            val controller = remember(api, open.id) {
                                                if (api != null) store.sessionDetails(open.id, scope) else null
                                            }
                                            var detailsOpen by remember(open.id) { mutableStateOf(false) }
                                            var renaming by remember(open.id) { mutableStateOf(false) }
                                            val pageActive = riffet.ui.theme.LocalPageActive.current
                                            LaunchedEffect(open.id, pageActive) {
                                                if (pageActive && store.selected.value?.id != open.id) store.select(open)
                                            }
                                            LaunchedEffect(controller, open.agent, open.backendProfileId, open.projectId) {
                                                controller?.load(open.agent ?: "cursor", open.backendProfileId, open.projectId)
                                            }
                                            val prepared by store.listPresentation.collectAsState()
                                            val project = list.projects.firstOrNull { it.id == open.projectId }
                                            val team = list.teamMembers
                                            val detailsBack = riffet.ui.page.PageBackHandler(enabled = detailsOpen) { detailsOpen = false }
                                            SideDrawers(
                                                startOpen = false,
                                                onStartOpenChange = {},
                                                endOpen = detailsOpen,
                                                onEndOpenChange = { detailsOpen = it },
                                                startEnabled = false,
                                                endEnabled = true,
                                                backSwipe = { navigation.backSwipeFor(detailsBack) },
                                                startDrawer = {},
                                                endDrawer = {
                                                    riffet.ui.session.SessionDetailsPane(
                                                        store = store,
                                                        session = open,
                                                        project = project,
                                                        api = api,
                                                        controller = controller,
                                                        onOpenGit = if (project != null) ({ detailsOpen = false; navigation.openGit(open) }) else null,
                                                        onOpenFiles = if (project != null) ({ detailsOpen = false; navigation.openFiles(open) }) else null,
                                                        onOpenFile = if (project != null) ({ path, line -> detailsOpen = false; navigation.openFiles(open, path, line) }) else null,
                                                        onOpenTerminal = { id -> detailsOpen = false; navigation.terminal = TerminalTarget(id, open.title) },
                                                        marks = installed.marks,
                                                        onRename = { detailsOpen = false; renaming = true },
                                                        onFind = null,
                                                        onOpenSubagent = { entry ->
                                                            detailsOpen = false
                                                            navigation.subagent = riffet.ui.session.SubagentTarget(toolCallId = entry.toolCallId, name = entry.name)
                                                        },
                                                        calls = prepared.calledSessionsOf(open.id),
                                                        onOpenCall = { target ->
                                                            detailsOpen = false
                                                            store.select(target)
                                                            navigation.openInboxSession(target.id)
                                                        },
                                                        onClose = { detailsOpen = false },
                                                    )
                                                },
                                            ) {
                                                riffet.ui.session.SessionScreen(
                                                    store = store,
                                                    session = open,
                                                    writeScope = scope,
                                                    onBack = back,
                                                    project = project,
                                                    preferences = serverPreferences,
                                                    api = api,
                                                    controller = controller,
                                                    context = store.context.collectAsState().value,
                                                    onOpenDetails = { detailsOpen = true },
                                                    onOpenSession = { target ->
                                                        store.select(target)
                                                        navigation.openInboxSession(target.id)
                                                    },
                                                    onOpenSubagent = { target -> navigation.subagent = target },
                                                    onOpenTerminal = { id -> navigation.terminal = TerminalTarget(id, open.title) },
                                                    onOpenGit = { navigation.openGit(open) },
                                                    onOpenAgentSettings = if (api != null && open.agent != "chat" && !list.objectServers.containsKey(open.id)) ({
                                                        launchOnly -> navigation.pages.push(RiffetPage.AgentSettings(open, launchOnly))
                                                    }) else null,
                                                    onOpenFile = { path, line -> navigation.openFiles(open, path, line) },
                                                    onOpenVisualization = { path -> navigation.openFiles(open, path, visualization = true) },
                                                    presenter = installed.presenter,
                                                    onReading = installed.onReading,
                                                    marks = installed.marks,
                                                    member = null,
                                                )
                                            }
                                            if (renaming) {
                                                riffet.ui.session.RenameSessionDialog(
                                                    initial = open.title,
                                                    onDismiss = { renaming = false },
                                                    onConfirm = { title ->
                                                        renaming = false
                                                        if (title != open.title) controller?.update(riffet.shared.SessionUpdate(title = title))
                                                    },
                                                )
                                            }
                                        }
                                    }
                                    RiffetPage.Pairing -> PairingScreen(
                                        connection = connection,
                                        onPaired = paired,
                                        initialAddress = navigation.pairingAddress.orEmpty(),
                                        onCancel = back,
                                        revoked = signedOut,
                                        operationScope = connectionScope,
                                        connectionOperation = navigation.connectionOperation,
                                    )
                                    RiffetPage.ReleaseNotes -> riffet.ui.settings.ReleaseNotesPage(onBack = back)
                                    RiffetPage.Stats -> if (api != null) StatsScreen(api = api, onBack = back)
                                    is RiffetPage.EditMember -> {
                                        val pageBack = riffet.ui.page.LocalPageBack.current
                                        riffet.ui.team.MemberEditPage(
                                            store = store, api = api, member = page.member, onBack = back,
                                            onCreated = { pageBack?.leaveConfirmed() ?: back() },
                                        )
                                    }
                                    RiffetPage.Abilities -> if (api != null) ExtensionsPage(
                                        api = api,
                                        projectId = navigation.abilitiesProject ?: store.list.collectAsState().value.projects.firstOrNull { it.isAssistant && it.archivedAt == null }?.id,
                                        title = stringResource(Res.string.assistant_abilities),
                                        onBack = back,
                                        agent = "claude",
                                    )
                                    RiffetPage.Plugins -> if (api != null && owner != null) riffet.ui.plugins.PluginsPage(
                                        api = api,
                                        owner = owner,
                                        onBack = back,
                                        onOpenSession = { id ->
                                            navigation.pluginsOpen = false
                                            navigation.request(id)
                                        },
                                        sessionTitle = { id -> store.list.value.sessions.firstOrNull { it.id == id }?.shownTitle },
                                    )
                                    RiffetPage.Downloads -> DownloadsScreen(
                                        api = api,
                                        projectName = { id -> store.list.value.projects.firstOrNull { it.id == id }?.name },
                                        onBack = back,
                                    )
                                    is RiffetPage.Panel -> {
                                        if (api != null) {
                                            when (page.panel) {
                                                ProjectPanel.GIT -> GitPanel(
                                                    project = store.list.value.projects.firstOrNull { it.id == page.projectId },
                                                    api = api, projectId = page.projectId, sessionId = page.sessionId,
                                                    onBack = back,
                                                    writeScope = scope,
                                                    onOpenFile = { path, line ->
                                                        navigation.openPanel(ProjectPanel.FILES, page.projectId, page.sessionId, FileTarget(path, line))
                                                    },
                                                )
                                                ProjectPanel.FILES -> FilesPanel(
                                                    cache = installed.fileCache,
                                                    api = api,
                                                    projectId = page.projectId,
                                                    projectName = store.list.value.projects.firstOrNull { it.id == page.projectId }?.name ?: page.projectId,
                                                    onBack = back,
                                                    initialPreviewPath = page.file?.path,
                                                    initialPreviewLine = page.file?.line,
                                                    initialVisualization = page.file?.visualization == true,
                                                )
                                            }
                                        }
                                    }
                                    is RiffetPage.Subagent -> {
                                        val parent = store.selected.collectAsState().value
                                        val owner = navigation.session ?: parent
                                        val openTerminal: (() -> Unit)? = parent?.terminalId?.let { id ->
                                            { navigation.terminal = TerminalTarget(id, parent.title) }
                                        }
                                        CompositionLocalProvider(LocalTerminalOpen provides openTerminal) {
                                            SubagentScreen(
                                                store = store, target = page.target,
                                                project = store.list.collectAsState().value.projects.firstOrNull {
                                                    it.id == owner?.projectId
                                                },
                                                onBack = back,
                                                onReturnToSession = { navigation.subagent = null },
                                                onOpenFile = owner?.let { current ->
                                                    { path, line -> navigation.openFiles(current, path, line) }
                                                },
                                                onOpenVisualization = owner?.let { current ->
                                                    { path -> navigation.openFiles(current, path, visualization = true) }
                                                },
                                                api = api,
                                            )
                                        }
                                    }
                                    is RiffetPage.Terminal -> if (api != null) TerminalScreen(
                                        api = api, terminalId = page.target.id, title = page.target.title, onBack = back,
                                    )
                                    is RiffetPage.AgentSettings -> if (api != null) AgentRecoverySettings(
                                        api = api,
                                        session = page.session,
                                        agentSettings = page.launchOnly,
                                        onBack = back,
                                        onSettingsSaved = store::applySavedSettings,
                                        onProfilesChanged = store::invalidateBackendCatalog,
                                    )
                                    is RiffetPage.PluginUsage -> if (page.owner === api) {
                                        PluginUsagePage(page, navigation, usageControllers, back)
                                    } else {
                                        LaunchedEffect(page) { back() }
                                    }
                                    is RiffetPage.PluginApproval -> {
                                        val list by store.list.collectAsState()
                                        riffet.ui.plugins.PluginApprovalPage(
                                            page.key, onBack = back, serverId = page.serverId,
                                            serverName = list.servers.firstOrNull { it.id == page.serverId }?.name,
                                        )
                                    }
                                }
                                }
                            }
                        }

                        if (store != null) {
                            DownloadFeedback(
                                api = api,
                                downloadsVisible = navigation.pages.current == RiffetPage.Downloads,
                                onOpenDownloads = {
                                    navigation.drawerOpen = false
                                    navigation.downloadsOpen = true
                                },
                            )
                        }
                      }
                    }
                }
                }
            }
          }
        }
    }
}

@Composable
private fun CheckUpdatesOnResume(tempo: Tempo?) {
    val resumed = riffet.ui.theme.rememberVisualHostResumed()
    LaunchedEffect(tempo, resumed) {
        if (!resumed) return@LaunchedEffect
        if (tempo == null) {
            androidx.compose.runtime.withFrameNanos { } // compose-pitfalls: allow — wait one frame on the unpaired home
        } else {
            tempo.awaitContent()
            tempo.work.checkpoint()
        }
        riffet.shared.appUpdates?.checkIfDue()
    }
}

@Composable
private fun RefreshOwnerOnResume(owner: OwnerController?, tempo: Tempo?) {
    val resumed = riffet.ui.theme.rememberVisualHostResumed()
    LaunchedEffect(owner, tempo, resumed) {
        if (!resumed || owner == null) return@LaunchedEffect
        tempo?.awaitContent()
        tempo?.work?.checkpoint()
        owner.refresh()
    }
}

@Composable
private fun PluginUsagePage(
    route: RiffetPage.PluginUsage,
    navigation: RiffetNavigation,
    controllers: PluginPageControllers,
    back: () -> Unit,
) {
    val server = riffet.ui.agents.rememberPluginServer()
    val directory by remember(server) {
        server?.plugins?.state ?: kotlinx.coroutines.flow.MutableStateFlow(riffet.ui.plugins.PluginDirectoryState())
    }.collectAsState()
    LaunchedEffect(server) { server?.plugins?.ensureLoaded() }
    val id = route.details.pluginId
    val path = route.details.path
    val plugin = directory.plugins.firstOrNull { it.id == id }
    fun open(path: String?, depth: Int, main: Boolean = route.main, key: String? = null) {
        navigation.pages.push(route.copy(details = route.details.copy(path = path), depth = depth, key = key, main = main))
    }
    if (route.key != null) {
        riffet.ui.plugins.PluginValueEditPage(controllers, id, path, route.key, route.main, onBack = back, onDone = back)
    } else {
        riffet.ui.plugins.PluginPageScreen(
            controllers = controllers, plugin = plugin, pluginId = id, path = path, depth = route.depth,
            main = route.main, onBack = back, onUsageChanged = route.onChanged,
            links = riffet.ui.plugins.PluginPageLinks(
                openSubpage = { child, depth -> open(child, depth) },
                openDetail = { open(null, 0, main = false) },
                openMain = { plugin?.phonePageView?.let { open(it.renderer?.root, 0, main = true) } },
                mainRoot = plugin?.phonePageView?.renderer?.root.takeIf { !route.main },
                editValue = { at, key -> open(at, route.depth, key = key) },
                openSession = { navigation.request(it) },
                sessionTitle = { null },
                api = route.owner,
            ),
        )
    }
}

/** The connected server and whether it answers, shown on the settings cover (mobile.md §2.4). */
@Composable
private fun rememberSettingsCover(store: SessionStore, api: RiffetApi?): riffet.ui.settings.SettingsCoverInfo {
    fun cover(list: riffet.ui.state.SessionListState, signedOut: Boolean): riffet.ui.settings.SettingsCoverInfo {
        val server = riffet.ui.home.selfServerName(list)
            ?: api?.baseUrl?.substringAfter("://")?.substringBefore('/').orEmpty()
        val hasError = signedOut || (list.error != null && !list.unreachable)
        return riffet.ui.settings.SettingsCoverInfo(server, online = !hasError && !list.unreachable, error = hasError)
    }
    val flow = remember(store, api) { combine(store.list, store.unauthenticated, ::cover).distinctUntilChanged() }
    return flow.collectAsState(initial = remember(store, api) { cover(store.list.value, store.unauthenticated.value) }).value
}

/** Public subset of active design metrics for host-module modal sheets (e.g. Android DeviceConfirmSheet). */
@androidx.compose.runtime.Immutable
data class RiffetSheetMetrics(
    val groupRadius: androidx.compose.ui.unit.Dp,
    val controlRadius: androidx.compose.ui.unit.Dp,
    val pageInset: androidx.compose.ui.unit.Dp,
    val rowPadding: androidx.compose.ui.unit.Dp,
    val controlInset: androidx.compose.ui.unit.Dp,
    val sectionGap: androidx.compose.ui.unit.Dp,
    val sheetMaxWidth: androidx.compose.ui.unit.Dp,
)

@Composable
fun rememberRiffetSheetMetrics(): RiffetSheetMetrics {
    val metrics = riffet.ui.design.LocalInterfaceStyle.current.metrics
    return remember(metrics) {
        RiffetSheetMetrics(
            groupRadius = metrics.groupRadius,
            controlRadius = metrics.controlRadius,
            pageInset = metrics.pageInset,
            rowPadding = metrics.rowPadding,
            controlInset = metrics.controlInset,
            sectionGap = metrics.sectionGap,
            sheetMaxWidth = metrics.sheetMaxWidth,
        )
    }
}

/** Navigation and unsent content belong to the server; appearance remains device-wide. */
private val serverScopedKeys = setOf(PreferenceKeys.SESSION, PreferenceKeys.PROJECT, PreferenceKeys.TOOL_GROUPS, PreferenceKeys.TOOL_SERVERS, PreferenceKeys.TEAM_MEMBER)

private fun serverPreferences(preferences: AppPreferences, origin: String?): AppPreferences {
    val prefix = "server:${origin.orEmpty()}:"
    if (preferences.string("server-navigation-migrated") == null) {
        listOf(PreferenceKeys.PROJECT, PreferenceKeys.SESSION).forEach { key ->
            if (origin != null) preferences.string(key)?.let { preferences.setString(prefix + key, it) }
            preferences.setString(key, null)
        }
        preferences.setString("server-navigation-migrated", origin ?: "unpaired")
    }
    return object : AppPreferences {
        override fun themeMode() = preferences.themeMode()
        override fun setThemeMode(mode: ThemeMode) = preferences.setThemeMode(mode)
        override fun string(key: String) = preferences.string(if (key in serverScopedKeys) prefix + key else key)
        override fun setString(key: String, value: String?) = preferences.setString(if (key in serverScopedKeys) prefix + key else key, value)
    }
}

/** Isolated wallpaper backdrop source so Tempo's LIVE_MATERIAL toggles never recompose RiffetApp. */
@Composable
private fun RootMaterialBackdrop(origin: String?, modifier: Modifier = Modifier) {
    Box(modifier.coverSystemBars().riffetMaterialSource(key = origin)) {
        riffet.ui.theme.AppearanceBackdrop(Modifier.matchParentSize())
    }
}

/** The local flag for the first-launch onboarding: set once it was finished or skipped, or an existing pairing was found. */
internal const val ONBOARDING_KEY = "onboarding-done"
private const val ONBOARDING_OFF = -1

@Composable
private fun AppSnackbarHost(snackbar: RiffetSnackbar, navigation: RiffetNavigation) {
    val window = LocalWindowInfo.current
    LaunchedEffect(snackbar) {
        snapshotFlow { snackbar.staleEntry() }.collect { stale -> stale?.let { snackbar.dismiss(it) } }
    }
    LaunchedEffect(snackbar, window) {
        snapshotFlow { navigation.drawerOpen || navigation.detailsOpen || !window.isWindowFocused }
            .collect { if (it) snackbar.interact() }
    }
    var entered by remember { mutableStateOf(false) }
    // Keep margins outside Reveal's touch target so the page still receives taps alongside the bar.
    val metrics = riffet.ui.design.LocalInterfaceStyle.current.metrics
    Reveal(
        snackbar.current,
        modifier = Modifier.aboveBottomBars(snackbar).padding(horizontal = metrics.pageInset, vertical = metrics.controlInset),
        onEnteredChanged = { entered = it },
    ) { entry ->
        StyleSnackbar(snackbar, entry, entered)
    }
}
