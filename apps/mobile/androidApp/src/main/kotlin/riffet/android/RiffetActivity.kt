package riffet.android

import android.view.MotionEvent
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.Lifecycle
import riffet.ui.app.TempoLoad
import android.view.KeyEvent
import android.view.KeyboardShortcutGroup
import android.view.KeyboardShortcutInfo
import android.view.Menu
import riffet.ui.app.AndroidShortcut
import riffet.ui.app.AndroidShortcutHost
import android.Manifest
import android.content.Intent
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.widget.ImageView
import android.widget.Toast
import androidx.activity.BackEventCompat
import androidx.activity.ComponentActivity
import androidx.activity.compose.PredictiveBackHandler
import androidx.activity.compose.setContent
import androidx.activity.compose.ReportDrawnWhen
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.decodeFromString
import riffet.shared.AppLog
import riffet.shared.AppLanguages
import riffet.shared.NativeFeature
import riffet.shared.NativeFeatures
import riffet.shared.PreferenceKeys
import riffet.shared.RiffetAndroid
import riffet.shared.ThemeId
import riffet.shared.ThemeMode
import riffet.shared.createAppPreferences
import riffet.shared.registerDownloadDeletion
import riffet.ui.app.RiffetApp
import riffet.ui.app.tempoFrames
import riffet.ui.icons.LiveBrandMark
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.RiffetTheme
import riffet.ui.theme.themeCatalog
import riffet.ui.state.SessionStore

/**
 * The Android host. It owns the things the UI cannot: the platform seams' Activity registration
 * (`RiffetAndroid`), the system back gesture, and the notification permission.
 *
 * The UI itself is `riffet.ui.app.RiffetApp`, in `shared/commonMain`. Back handling is here because
 * `PredictiveBackHandler` is `androidx.activity.compose`, a dependency `shared` does not declare;
 * `RiffetNavigation` is hoisted for exactly that reason.
 *
 * ## Server address
 *
 * The paired server's base URL and device token are both persisted by `DeviceTokenStore`, so a
 * relaunch restores the connection with no user action. When there is nothing stored — the normal
 * first-run case — `RiffetApp` shows the pairing screen, which is how a device gets a token. In debug
 * builds the adb extra below remains a device-testing shortcut that overrides the stored server and
 * remembers it:
 *
 * ```
 * adb shell am start -n io.github.riffable.android/riffet.android.RiffetActivity --es riffet.server http://<mac>.local:4337
 * ```
 *
 * This Activity is exported (every launcher icon is an alias of it, and the default alias keeps the
 * old `.MainActivity` name), so any installed app can start it with any extra.
 * Release builds therefore ignore the extra entirely, and even in a debug build the stored token is
 * only sent to the origin that issued it, so the shortcut can skip typing an address but never
 * redirect the token.
 *
 * ## Scope lifetime
 *
 * Nothing long-lived is created here. The connection, the store and the navigation belong to
 * [RiffetHost] at process scope, so a recreated Activity reattaches to the same open stream.
 */
class RiffetActivity : RiffetLocalizedActivity() {
    private val shortcuts = AndroidShortcutHost()
    // A finger may already be down when the workbench replaces the starting window.
    // Observe the full stream here, without taking the gesture away from its target.
    private val load by lazy(LazyThreadSafetyMode.NONE) { riffet.ui.state.traced("riffet.start.load") { TempoLoad() } }
    private var workbenchMounted = false
    private var stopMonitoring: (() -> Unit)? = null

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> load.touching.value = true
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> load.touching.value = false
        }
        return super.dispatchTouchEvent(event)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        if (riffet.ui.state.lifecycleTraceEnabled()) {
            riffet.ui.state.lifecycleTrace("configuration ${System.nanoTime()} ${newConfig.screenWidthDp}x${newConfig.screenHeightDp}dp")
        }
        super.onConfigurationChanged(newConfig)
    }

    /** Set by the onboarding's notification page; called once the system answered. */
    private var notificationAnswered: (() -> Unit)? = null
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        notificationAnswered?.invoke()
        notificationAnswered = null
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        // Only the workbench (or a caller of awaitStore) requests restoration. Overlap
        // the first disk reads with window setup without waking an idle service.
        RiffetHost.start(if (BuildConfig.DEBUG) intent.getStringExtra(EXTRA_SERVER_URL) else null, openingWindow = true)
        super.onCreate(savedInstanceState)
        // Locale changes update this existing Compose tree. Navigation, drafts and in-flight
        // work keep their owners; configuration callbacks also update background text.
        registerDownloadDeletion(this)
        // Keep both gesture and three-button navigation transparent, without the system's contrast
        // scrim. RiffetSystemBars owns icon contrast; the app draws the background under the bars.
        WindowCompat.enableEdgeToEdge(window)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            // Hand straight off from the static system splash to the first inset-aware Compose frame
            // without a cross-fade ghosting two marks on top of each other.
            splashScreen.setOnExitAnimationListener { it.remove() }
        }
        // Debug builds only: proves the crash record end to end (`--ez riffet.debug.crash true`).
        if (BuildConfig.DEBUG && intent.getBooleanExtra(EXTRA_DEBUG_CRASH, false)) {
            intent.removeExtra(EXTRA_DEBUG_CRASH)
            window.decorView.post { throw IllegalStateException("debug crash requested") }
        }
        // A recreated Activity gets its launch intent again; only a fresh launch is a request.
        if (savedInstanceState == null) openRequested(intent)
        if (RiffetHost.restoring.value || RiffetHost.installed.value?.waitingForPalette == true) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                // Hold the system splash screen itself while pairing & local cache restore, instead of
                // drawing a differently sized ImageView underneath a fading splash window.
                var allowDraw = false
                val contentView = findViewById<View>(android.R.id.content)
                val preDraw = object : ViewTreeObserver.OnPreDrawListener {
                    override fun onPreDraw(): Boolean {
                        if (!allowDraw) return false
                        contentView.viewTreeObserver.removeOnPreDrawListener(this)
                        return true
                    }
                }
                contentView.viewTreeObserver.addOnPreDrawListener(preDraw)
                lifecycleScope.launch {
                    try {
                        withTimeoutOrNull(SLOW_RESTORE_MILLIS) {
                            RiffetHost.restoring.first { !it }
                            val installed = RiffetHost.installed.value ?: return@withTimeoutOrNull
                            if (installed.waitingForPalette) installed.attachWindow()
                            combine(RiffetHost.installed, installed.store.listPresentation) { current, prepared ->
                                val list = prepared.list
                                current !== installed || list.loaded || list.loading || list.error != null || list.unreachable
                            }.first { it }
                        }
                        if (!isFinishing) showWorkbench()
                    } finally {
                        allowDraw = true
                        contentView.viewTreeObserver.takeIf { it.isAlive }?.removeOnPreDrawListener(preDraw)
                        contentView.invalidate()
                    }
                }
            } else {
                // Pre-Android 12 fallback: render the same 64dp brand mark as the workbench stage.
                setContentView(ImageView(this).apply {
                    scaleType = ImageView.ScaleType.CENTER
                    setImageResource(R.drawable.ic_splash_brand)
                })
                lifecycleScope.launch {
                    withTimeoutOrNull(SLOW_RESTORE_MILLIS) {
                        RiffetHost.restoring.first { !it }
                        val installed = RiffetHost.installed.value ?: return@withTimeoutOrNull
                        if (installed.waitingForPalette) installed.attachWindow()
                        combine(RiffetHost.installed, installed.store.listPresentation) { current, prepared ->
                            val list = prepared.list
                            current !== installed || list.loaded || list.loading || list.error != null || list.unreachable
                        }.first { it }
                    }
                    if (!isFinishing) showWorkbench()
                }
            }
        } else {
            showWorkbench()
        }
    }

    private fun showWorkbench() {
        workbenchMounted = true
        if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) startMonitoring()
        RiffetHost.installed.value?.let { RiffetHost.navigation.openInitialSession(it.store) }
        setContent {
            val installed by RiffetHost.installed.collectAsState()
            val restoring by RiffetHost.restoring.collectAsState()
            // A cached, empty or failed list can all be acted on. Never wait for network catch-up.
            val ready = remember(installed) { mutableStateOf(installed == null) }
            LaunchedEffect(installed) {
                installed?.attachWindow()
                installed?.store?.listPresentation?.first { presentation ->
                    val list = presentation.list
                    list.loaded || list.sessions.isNotEmpty() || list.error != null || list.unreachable
                }
                ready.value = true
            }
            val waiting = restoring || installed?.waitingForPalette == true
            ReportDrawnWhen { !waiting && ready.value }
            if (waiting) {
                val preferences = remember { createAppPreferences() }
                val mode = remember(preferences) { preferences.themeMode() }
                val dark = when (mode) {
                    ThemeMode.SYSTEM -> isSystemInDarkTheme()
                    ThemeMode.LIGHT -> false
                    ThemeMode.DARK -> true
                }
                val entry = remember(preferences) {
                    val savedId = ThemeId.stored(preferences.string(PreferenceKeys.THEME_ID))
                    val themes = themeCatalog(null)
                    themes.firstOrNull { it.id == savedId } ?: themes.first()
                }
                RiffetTheme(darkTheme = dark, entry = entry, amoled = riffet.shared.DisplaySettings.shared.amoled) {
                    val colors = LocalRiffetColors.current
                    Box(modifier = Modifier.fillMaxSize().background(colors.bg), contentAlignment = Alignment.Center) {
                        LiveBrandMark(fg = colors.fg, accent = colors.accent, modifier = Modifier.size(64.dp))
                    }
                }
            } else {
                val navigation = RiffetHost.navigation
                RiffetAdaptiveWindow(this, shortcuts) {
                    // The deepest visible page owns back. Open sheets/drawers take precedence; title-bar,
                    // app swipe and system back all use the same target and unsaved/in-flight guard.
                    PredictiveBackHandler(enabled = navigation.canGoBack) { swipes ->
                        navigation.beginBackGesture()
                        try {
                            swipes.collect { event ->
                                if (NativeFeatures.shared.isOn(NativeFeature.PREDICTIVE_BACK)) {
                                    navigation.updateBackGesture(event.progress, event.swipeEdge == BackEventCompat.EDGE_LEFT)
                                }
                            }
                            navigation.finishBackGesture()
                        } finally {
                            navigation.cancelBackGesture()
                        }
                    }
                    // RiffetApp owns the workbench theme and its system bars.
                    androidx.compose.runtime.CompositionLocalProvider(
                        riffet.ui.theme.LocalExecutionTier provides RiffetHost.executionTier,
                    ) {
                        RiffetApp(
                            installed = installed,
                            modifier = Modifier.tempoFrames(installed?.tempo, ready, navigation, load),
                            load = load,
                            connection = RiffetHost.connection,
                            connectionScope = RiffetHost.connectionScope,
                            // A successful pairing lands exactly where a successful restore does:
                            // a fresh SessionStore over the newly issued device token.
                            onPaired = RiffetHost::install,
                            onDisconnected = RiffetHost::uninstall,
                            navigation = navigation,
                            drafts = RiffetHost.drafts,
                            hasSavedPairing = RiffetHost.hasSavedPairing,
                            deviceAppearance = RiffetDevice.appearance,
                            requestNotifications = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) { answered ->
                                notificationAnswered = answered
                                notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
                            } else null,
                        )
                    }
                }
            }
        }
        // Synchronously deliver the window's already-known system bar insets to the newly attached
        // ComposeView so the first frame lays out with real status & navigation bar padding.
        findViewById<ViewGroup>(android.R.id.content)?.let { root ->
            ViewCompat.getRootWindowInsets(window.decorView)?.let { insets ->
                ViewCompat.dispatchApplyWindowInsets(root, insets)
            }
            ViewCompat.requestApplyInsets(root)
        }
    }

    override fun onProvideKeyboardShortcuts(data: MutableList<KeyboardShortcutGroup>, menu: Menu?, deviceId: Int) {
        super.onProvideKeyboardShortcuts(data, menu, deviceId)
        val items = AndroidShortcut.entries.flatMap { shortcut ->
            val label = shortcuts.label(shortcut) ?: return@flatMap emptyList()
            shortcut.chords.map { chord ->
                KeyboardShortcutInfo(label, shortcutKey(chord), if (chord.startsWith("Mod+")) KeyEvent.META_CTRL_ON else 0)
            }
        }
        if (items.isNotEmpty()) data.add(KeyboardShortcutGroup("Riffet", items))
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.action != KeyEvent.ACTION_DOWN || event.repeatCount != 0 || event.isShiftPressed || event.isAltPressed) {
            return super.dispatchKeyEvent(event)
        }
        val modified = event.isCtrlPressed || event.isMetaPressed
        val shortcut = AndroidShortcut.entries.firstOrNull { action ->
            action.chords.any { chord -> chord.startsWith("Mod+") == modified && shortcutKey(chord) == event.keyCode }
        } ?: return super.dispatchKeyEvent(event)
        // A focused modal or dictation field gets its own Escape before it can stop a session.
        return if (shortcut == AndroidShortcut.interrupt) super.dispatchKeyEvent(event) || shortcuts.dispatch(shortcut)
        else shortcuts.dispatch(shortcut) || super.dispatchKeyEvent(event)
    }

    private fun shortcutKey(chord: String): Int = KeyEvent.keyCodeFromString("KEYCODE_" + chord.substringAfterLast('+').uppercase())

    /** A notification tapped while the app is already running. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        openRequested(intent)
    }

    /** Arrival order belongs to the process navigation, including across Activity recreation. */
    private fun afterRestore(open: (SessionStore?) -> Unit) {
        val claim = RiffetHost.navigation.reserveLaunch()
        RiffetHost.launch {
            val result = runCatching { RiffetHost.awaitStore() }
            val current = claim(result.getOrNull()?.unauthenticated?.value == true)
            val store = result.getOrThrow()
            if (current) open(store)
        }
    }

    private fun openRequested(intent: Intent) {
        deepLink(intent)
        approvalRequested(intent)
        val sessionId = intent.getStringExtra(EXTRA_SESSION) ?: return
        intent.removeExtra(EXTRA_SESSION)
        val origin = intent.getStringExtra(RiffetNotificationReceiver.EXTRA_ORIGIN)
        val app = applicationContext
        afterRestore { installed ->
            if (origin == null || origin != RiffetHost.currentOrigin || installed == null || !RiffetHost.isCurrentStore(installed)) {
                Toast.makeText(app, AppLanguages.localize(app).getString(riffet.shared.R.string.host_notification_other_server), Toast.LENGTH_SHORT).show()
                return@afterRestore
            }
            RiffetHost.navigation.request(sessionId)
            RiffetHost.notifier.cancel(sessionId, origin)
        }
    }

    /** A plugin approval's notification: its page, where the whole text is read before any button (plugin-clients.md §4.5). */
    private fun approvalRequested(intent: Intent) {
        val extras = riffet.ui.plugins.PluginApprovalIntentExtras
        val pluginId = intent.getStringExtra(extras.PLUGIN_ID) ?: return
        val approvalId = intent.getStringExtra(extras.APPROVAL_ID) ?: return
        val serverId = intent.getStringExtra(extras.SERVER_ID).orEmpty()
        val origin = intent.getStringExtra(extras.ORIGIN)
        listOf(extras.PLUGIN_ID, extras.APPROVAL_ID, extras.SERVER_ID, extras.ORIGIN).forEach(intent::removeExtra)
        val app = applicationContext
        afterRestore { installed ->
            if (installed == null) return@afterRestore
            // Posted while another server was paired: its approval cannot be opened from this one, as with conversations.
            if (origin != null && (origin != RiffetHost.currentOrigin || !RiffetHost.isCurrentStore(installed))) {
                Toast.makeText(app, AppLanguages.localize(app).getString(riffet.shared.R.string.host_notification_other_server), Toast.LENGTH_SHORT).show()
                return@afterRestore
            }
            RiffetHost.navigation.openApproval(serverId, pluginId, approvalId)
        }
    }

    /**
     * The iPhone's URL scheme, routed through the entry a notification press uses:
     * `riffet://session?id=<id>` (or `riffet://session/<id>`) opens that conversation on the paired
     * server, `riffet://new?prompt=<text>` opens 新建任务 with the text in the composer, unsent. Notification intents carry `riffet://notification/…` only to stay distinct
     * and have no VIEW action, so they never reach this.
     */
    private fun deepLink(intent: Intent) {
        if (intent.action != Intent.ACTION_VIEW) return
        val uri = intent.data?.takeIf { it.scheme == DEEP_LINK_SCHEME } ?: return
        // Handled once: a recreated Activity or a later onNewIntent must not replay it.
        intent.action = null
        intent.data = null
        AppLog.log("app", "deep link ${uri.host}")
        when (uri.host) {
            "session" -> {
                val id = uri.getQueryParameter("id")?.takeIf { it.isNotBlank() } ?: uri.pathSegments.firstOrNull() ?: return
                afterRestore { if (it != null) RiffetHost.navigation.request(id) }
            }
            "new" -> {
                val prompt = uri.getQueryParameter("prompt")?.takeIf { it.isNotBlank() }
                afterRestore { if (it != null) RiffetHost.navigation.requestStart(prompt) }
            }
        }
    }

    override fun onStart() {
        super.onStart()
        RiffetAndroid.attachActivity(this)
        RiffetDevice.capabilitiesChanged()
        riffet.ui.state.traced("riffet.start.foreground") { RiffetHost.onForeground() }
        if (workbenchMounted) startMonitoring()
    }

    private fun startMonitoring() {
        // No optional work can start during native restoration. Observe the first
        // workbench traversal, and reattach on every return to the foreground.
        if (stopMonitoring == null) stopMonitoring = monitorTempo(load, lifecycleScope)
    }

    override fun onStop() {
        stopMonitoring?.invoke() ?: load.reset()
        stopMonitoring = null
        RiffetAndroid.attachActivity(null)
        RiffetDevice.capabilitiesChanged()
        RiffetHost.onBackground()
        super.onStop()
    }

    companion object {
        /** Optional `--es riffet.server <baseUrl>` override, debug builds only; see the class comment. */
        const val EXTRA_SERVER_URL: String = "riffet.server"

        /** The conversation a notification opens. */
        const val EXTRA_SESSION: String = "riffet.open.session"

        /** Debug builds: crash on launch, to check the crash record in the exported log. */
        private const val EXTRA_DEBUG_CRASH: String = "riffet.debug.crash"

        /** How long a restore may take before its spinner shows. */
        private const val SLOW_RESTORE_MILLIS = 400L

        private const val DEEP_LINK_SCHEME = "riffet"
    }
}

/** Application has already resolved the initial language. Recheck when returning
 * from the background and when the OS dispatches a configuration change. */
abstract class RiffetLocalizedActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        requestWindowFeature(android.view.Window.FEATURE_NO_TITLE)
        super.onCreate(savedInstanceState)
    }

    override fun onStart() {
        super.onStart()
        AppLanguages.refresh(this)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        AppLanguages.refresh(this)
    }
}
