package riffet.ui.plugins

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.shared.PluginDescriptor
import riffet.shared.RiffetApi
import riffet.shared.ViewDeclaration
import riffet.theme.RiffetColors
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.icons.RiffetIcons
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.page.PageBarAction
import riffet.ui.page.PageTopBar
import riffet.ui.page.RiffetPageScaffold
import riffet.ui.settings.PageBanner
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.settings.extensions.CenteredSpinner
import riffet.ui.theme.LocalRiffetColors
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.app_operation_failed
import riffet_mobile.shared.generated.resources.plugin_manage
import riffet_mobile.shared.generated.resources.settings_retry
import kotlin.math.roundToInt

/** Whether this platform hosts isolated L3 web code views (`entries.web` + bridge). */
internal expect val pluginWebViewSupported: Boolean

/** Pre-warms the platform WebView runtime off the main thread when entering the plugin list. */
@Composable
internal expect fun PrewarmPluginWebView()

/** Platform-specific isolated WebView hosting a plugin's `entries.web` script over [PluginBridgeDispatcher]. */
@Composable
internal expect fun PlatformPluginWebView(
    api: RiffetApi,
    server: PluginServer?,
    plugin: PluginDescriptor,
    view: ViewDeclaration,
    theme: PluginBridgeTheme,
    backgroundColor: Color,
    reloadToken: Int,
    onLoadingChanged: (Boolean) -> Unit,
    onError: (String?) -> Unit,
    onNotify: (tone: String, text: String) -> Unit,
    onOpenExternal: (String) -> Unit,
    modifier: Modifier,
)

/**
 * A plugin's responsive full-screen web code view (`main` location, `web` client, `layout == "responsive"`,
 * no declarative renderer, valid `webEntry`). The client-side `layout` check also protects against older servers.
 */
internal val PluginDescriptor.mainWebView: ViewDeclaration?
    get() {
        if (!pluginWebViewSupported) return null
        if (webEntry == null || compatibility?.web?.ok == false) return null
        return declared?.views?.firstOrNull { view ->
            view.renderer == null && view.layout == "responsive" && "main" in view.locations && "web" in view.clients
        }
    }

/** Full-screen view a plugin opens from the plugin list: L3 responsive web view when available, else L2 `main` page. */
internal val PluginDescriptor.mainFullView: ViewDeclaration?
    get() = mainWebView ?: mainPage

/**
 * Hosts a plugin's isolated L3 `main` web view inside Riffet's native page chrome: solid top bar with back
 * navigation and a shortcut to the plugin's L1 detail/settings page, plus error/retry recovery.
 */
@Composable
internal fun PluginWebScreen(
    api: RiffetApi,
    server: PluginServer?,
    plugin: PluginDescriptor?,
    pluginId: String,
    viewId: String,
    onBack: () -> Unit,
    onOpenDetail: () -> Unit,
) {
    val view = remember(plugin, viewId) {
        plugin?.declared?.views?.firstOrNull { it.id == viewId } ?: plugin?.mainWebView
    }
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    val snackbar = LocalRiffetSnackbar.current
    val uriHandler = LocalUriHandler.current
    val failedText = stringResource(Res.string.app_operation_failed)

    var loading by remember(pluginId, viewId) { mutableStateOf(true) }
    var error by remember(pluginId, viewId) { mutableStateOf<String?>(null) }
    var reloadToken by remember(pluginId, viewId) { mutableIntStateOf(0) }

    val title = view?.shownTitle ?: plugin?.shownTitle ?: pluginId
    val dark = colors.bg.luminance() < 0.5f

    RiffetPageScaffold(
        solidTopBar = true,
        deferBody = false,
        topBar = {
            PageTopBar(
                title = title,
                onBack = onBack,
                actions = {
                    PageBarAction(RiffetIcons.Puzzle, stringResource(Res.string.plugin_manage), onOpenDetail)
                },
            )
        },
    ) { insets ->
        val bridgeTheme = remember(colors, dark, metrics) {
            colors.toPluginBridgeTheme(
                dark = dark,
                radiusControl = metrics.controlRadius.value,
                radiusContainer = metrics.groupRadius.value,
                radiusCard = metrics.groupRadius.value,
                safeBottom = 0f,
            )
        }
        Box(
            Modifier
                .fillMaxSize()
                .background(colors.bg)
                .padding(insets),
        ) {
            if (plugin == null || !plugin.enabled || view == null || plugin.webEntry == null) {
                Box(Modifier.padding(16.dp)) {
                    PageBanner(
                        error?.takeIf { it.isNotBlank() } ?: failedText,
                        SettingsNoticeKind.ERROR,
                        stringResource(Res.string.settings_retry),
                    ) {
                        server?.plugins?.refresh()
                        error = null
                        reloadToken += 1
                    }
                }
            } else {
                PlatformPluginWebView(
                    api = api,
                    server = server,
                    plugin = plugin,
                    view = view,
                    theme = bridgeTheme,
                    backgroundColor = colors.bg,
                    reloadToken = reloadToken,
                    onLoadingChanged = { loading = it },
                    onError = { error = it },
                    onNotify = { _, text -> snackbar?.show(text) },
                    onOpenExternal = { url -> runCatching { uriHandler.openUri(url) } },
                    modifier = Modifier.fillMaxSize(),
                )
                if (error != null) {
                    Box(Modifier.fillMaxSize().background(colors.bg).padding(16.dp)) {
                        PageBanner(
                            error!!.ifBlank { failedText },
                            SettingsNoticeKind.ERROR,
                            stringResource(Res.string.settings_retry),
                        ) {
                            error = null
                            loading = true
                            reloadToken += 1
                        }
                    }
                } else if (loading) {
                    CenteredSpinner()
                }
            }
        }
    }
}

/** Converts Compose [Color] into a CSS `rgb(...)` or `rgba(...)` string matching web custom properties. */
internal fun Color.toCssColor(): String {
    val r = (red * 255f).roundToInt().coerceIn(0, 255)
    val g = (green * 255f).roundToInt().coerceIn(0, 255)
    val b = (blue * 255f).roundToInt().coerceIn(0, 255)
    if (alpha >= 0.999f) {
        return "#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}"
    }
    val a = ((alpha * 1000f).roundToInt() / 1000f)
    return "rgba($r,$g,$b,$a)"
}

/** Projects all 53 semantic [RiffetColors] roles plus layout radii & safe-area vars into CSS custom properties. */
internal fun RiffetColors.toPluginBridgeTheme(
    dark: Boolean,
    radiusControl: Float,
    radiusContainer: Float,
    radiusCard: Float,
    safeBottom: Float,
): PluginBridgeTheme = PluginBridgeTheme(
    scheme = if (dark) "dark" else "light",
    vars = linkedMapOf(
        "--bg" to bg.toCssColor(),
        "--bg-sidebar" to bgSidebar.toCssColor(),
        "--bg-subtle" to bgSubtle.toCssColor(),
        "--bg-muted" to bgMuted.toCssColor(),
        "--bg-elevated" to bgElevated.toCssColor(),
        "--bg-popover" to bgPopover.toCssColor(),
        "--bg-hover" to bgHover.toCssColor(),
        "--bg-active" to bgActive.toCssColor(),
        "--bg-bubble" to bgBubble.toCssColor(),
        "--fg" to fg.toCssColor(),
        "--fg-2" to fg2.toCssColor(),
        "--fg-3" to fg3.toCssColor(),
        "--fg-4" to fg4.toCssColor(),
        "--line" to line.toCssColor(),
        "--line-soft" to lineSoft.toCssColor(),
        "--line-strong" to lineStrong.toCssColor(),
        "--primary" to primary.toCssColor(),
        "--primary-hover" to primaryHover.toCssColor(),
        "--primary-fg" to primaryFg.toCssColor(),
        "--accent" to accent.toCssColor(),
        "--accent-hover" to accentHover.toCssColor(),
        "--accent-soft" to accentSoft.toCssColor(),
        "--accent-fg" to accentFg.toCssColor(),
        "--success" to success.toCssColor(),
        "--success-soft" to successSoft.toCssColor(),
        "--warning" to warning.toCssColor(),
        "--warning-soft" to warningSoft.toCssColor(),
        "--danger" to danger.toCssColor(),
        "--danger-soft" to dangerSoft.toCssColor(),
        "--danger-fg" to dangerFg.toCssColor(),
        "--diff-add" to diffAdd.toCssColor(),
        "--diff-add-gutter" to diffAddGutter.toCssColor(),
        "--diff-add-marker" to diffAddMarker.toCssColor(),
        "--diff-add-strong" to diffAddStrong.toCssColor(),
        "--diff-del" to diffDel.toCssColor(),
        "--diff-del-gutter" to diffDelGutter.toCssColor(),
        "--diff-del-marker" to diffDelMarker.toCssColor(),
        "--diff-del-strong" to diffDelStrong.toCssColor(),
        "--toast" to toast.toCssColor(),
        "--toast-success" to toastSuccess.toCssColor(),
        "--toast-danger" to toastDanger.toCssColor(),
        "--agent-cursor" to agentCursor.toCssColor(),
        "--agent-codex" to agentCodex.toCssColor(),
        "--agent-claude" to agentClaude.toCssColor(),
        "--agent-dsh" to agentDsh.toCssColor(),
        "--chart-1" to chart1.toCssColor(),
        "--chart-2" to chart2.toCssColor(),
        "--chart-3" to chart3.toCssColor(),
        "--chart-4" to chart4.toCssColor(),
        "--chart-5" to chart5.toCssColor(),
        "--chart-6" to chart6.toCssColor(),
        "--chart-7" to chart7.toCssColor(),
        "--chart-8" to chart8.toCssColor(),
        "--text-scale" to "1",
        "--riffet-radius-control" to "${radiusControl.roundToInt()}px",
        "--riffet-radius-container" to "${radiusContainer.roundToInt()}px",
        "--riffet-radius-card" to "${radiusCard.roundToInt()}px",
        "--riffet-safe-bottom" to "${safeBottom.roundToInt()}px",
    ),
)
