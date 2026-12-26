package riffet.ui.plugins

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.clickable
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.RiffetJson
import riffet.shared.agentCatalog
import riffet.shared.agentProfiles
import kotlinx.coroutines.launch
import riffet_mobile.shared.generated.resources.settings_default_agent
import riffet_mobile.shared.generated.resources.settings_default_model
import riffet_mobile.shared.generated.resources.session_model
import riffet.shared.PluginDescriptor
import riffet.shared.PluginPage
import riffet.shared.PluginPageButton
import riffet.shared.PluginPageItem
import riffet.ui.agents.AgentGlyph
import riffet.ui.agents.LocalAgentRoster
import riffet.ui.agents.rememberAgentRosterState
import riffet.ui.theme.LocalPageActive
import riffet.ui.theme.collectAsStateWhileShown
import riffet.ui.state.SessionListState
import kotlinx.coroutines.flow.StateFlow
import riffet.ui.page.LocalRiffetSnackbar
import riffet.ui.page.PageBarProgress
import riffet.ui.design.AlertDialog
import riffet.ui.design.ConfirmDialog
import riffet.ui.design.EmptyState
import riffet.ui.design.GroupField
import riffet.ui.design.GroupRow
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.design.RiffetTextButton
import riffet.ui.design.groupDividerInset
import riffet.ui.design.surfaces
import riffet.ui.icons.Icon
import riffet.ui.icons.RiffetIcons
import riffet.ui.settings.extensions.CenteredSpinner
import riffet.ui.settings.EditPage
import riffet.ui.settings.PageBanner
import riffet.ui.settings.SettingsActionRow
import riffet.ui.settings.SettingsChoiceRow
import riffet.ui.settings.SettingsFootnote
import riffet.ui.settings.SettingsGroup
import riffet.ui.settings.SettingsNoticeKind
import riffet.ui.settings.SettingsPage
import riffet.ui.settings.SettingsSwitchRow
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.design.Spinner
import riffet.ui.timeline.StatusDot
import riffet_mobile.shared.generated.resources.*

/*
 * A plugin page on the phone (docs/design/system/plugins.md §6, plugin-clients.md §5.2): the host's status layer, a
 * block for each extension point the host can describe, then the plugin's own sections. Every item kind the contract
 * has is drawn; subpages are pushed pages, at most two below where the page started. Values are set one at a time and
 * the page is redrawn from the server's answer. A secret is written or cleared, never shown.
 */

/** The workbench owns this feed. Only member-enabled items observe the current server's roster. */
internal val LocalPluginLists = compositionLocalOf<StateFlow<SessionListState>?> { null }

/** The extra item kinds the phone draws (`PLUGIN_PAGE_EXTRA_KINDS`). */
internal val PLUGIN_PAGE_KINDS = listOf("meter", "agent", "link")

/**
 * The controllers of the plugin pages on a page stack, one per plugin and path, so the edit page of a value and the
 * page it came from share one. Each runs in its own child scope and stops when [retain] drops it.
 */
internal class PluginPageControllers(private val server: riffet.ui.plugins.PluginServer?, private val scope: CoroutineScope) {
    private class Held(val controller: PluginPageController, val scope: CoroutineScope)
    private val held = mutableMapOf<String, Held>()

    /** The controller of one surface's page: the full page ([main]) and the detail never share one, even at the same path. */
    fun of(pluginId: String, path: String?, main: Boolean): PluginPageController? {
        val source = server ?: return null
        return held.getOrPut(key(pluginId, path, main)) {
            val child = CoroutineScope(scope.coroutineContext + SupervisorJob(scope.coroutineContext[Job]))
            Held(source.pageController(pluginId, root = path, kinds = PLUGIN_PAGE_KINDS, scope = child), child)
        }.controller
    }

    /** Keeps the controllers of [keys] and stops the rest. */
    fun retain(keys: Set<String>) {
        val gone = held.keys - keys
        gone.forEach { held.remove(it)?.scope?.cancel() }
    }

    companion object {
        fun key(pluginId: String, path: String?, main: Boolean) = "$pluginId\u0000${path.orEmpty()}\u0000${if (main) "main" else "detail"}"
    }
}

/** What a plugin page can open around it. */
internal class PluginPageLinks(
    val openSubpage: (path: String, depth: Int) -> Unit,
    val openDetail: () -> Unit,
    val openMain: () -> Unit,
    /** Opens the native mail workbench when the plugin contributes `mailProviders`. */
    val openMail: (() -> Unit)? = null,
    /** Whether [openMain] can open an isolated L3 web code view in addition to L2 `renderer: page`. */
    val supportsWebMain: Boolean = false,
    /** Back already opens this workspace. Do not duplicate it in the settings group. */
    val fromMain: Boolean = false,
    /** Where the plugin's full page starts; a link to it from the detail opens the full page (plugins.md §6.5). */
    val mainRoot: String? = null,
    val editValue: (path: String?, key: String) -> Unit,
    val openSession: (String) -> Unit,
    val sessionTitle: (String) -> String?,
    /** The server the page belongs to, for the `agent` item's providers and models. */
    val api: riffet.shared.RiffetApi? = null,
)

/**
 * One plugin page. [path] is the subpage (null at the plugin's top), [depth] how far below where it started; [main]
 * draws it as the plugin's full page: titled with the view, an icon to the plugin's detail, the status layer only on
 * its top.
 */
@Composable
internal fun PluginPageScreen(
    controllers: PluginPageControllers,
    plugin: PluginDescriptor?,
    pluginId: String,
    path: String?,
    depth: Int,
    main: Boolean,
    links: PluginPageLinks,
    onBack: () -> Unit,
    onUsageChanged: (riffet.contracts.AccountUsageInvalidation) -> Unit = {},
) {
    val controller = remember(controllers, pluginId, path, main) { controllers.of(pluginId, path, main) }
    val state by remember(controller) { controller?.state ?: kotlinx.coroutines.flow.MutableStateFlow(PluginPageState(pluginId)) }.collectAsState()
    // A plugin that builds no page of its own shows only the host's layer; one read from an older server is tried.
    val drawsPage = plugin == null || plugin.enabled && (main || path != null || plugin.hasPluginPage)
    LaunchedEffect(controller, drawsPage) { if (drawsPage && controller != null && controller.state.value.page == null) controller.load() }
    val active = LocalPageActive.current
    LaunchedEffect(controller, active, drawsPage) { if (drawsPage) controller?.setVisible(active) }
    val snackbar = LocalRiffetSnackbar.current
    val failed = stringResource(Res.string.app_operation_failed)
    // A change's outcome: the plugin's word, or why it failed, once.
    LaunchedEffect(state.usageInvalidation) {
        state.usageInvalidation?.let {
            onUsageChanged(it)
            controller?.consumeUsageInvalidation()
        }
    }
    LaunchedEffect(state.message, state.error, state.page != null, active) {
        // Only the page on top speaks: an edit page above reads the same controller's answer itself.
        if (!active) return@LaunchedEffect
        val message = state.message
        val error = state.error
        if (message != null) { snackbar?.show(message); controller?.consumeMessage() }
        else if (error != null && state.page != null) { snackbar?.show(error.ifEmpty { failed }); controller?.consumeMessage() }
    }
    val title = when {
        depth > 0 -> state.page?.title ?: plugin?.shownTitle.orEmpty()
        main -> plugin?.phonePageView?.shownTitle ?: plugin?.shownTitle.orEmpty()
        else -> plugin?.shownTitle ?: pluginId
    }
    SettingsPage(
        title, onBack,
        refreshing = false,
        onRefresh = if (drawsPage && state.page != null) ({ controller?.refresh() }) else null,
        actions = {
            if (state.busy) PageBarProgress()
            else if (main && depth == 0) PluginSettingsAction(links.openDetail)
        },
    ) {
        val hasHost = if (depth == 0 && plugin != null) {
            PluginHostLayer(plugin, controller, showBlocks = !main, links = links, enabled = !state.busy)
        } else false
        val page = state.page
        when {
            !drawsPage || page != null && page.sections.none { section -> section.items.any { it.kind in DRAWN_KINDS } } -> {
                if (!hasHost) EmptyState(stringResource(Res.string.plugin_page_empty), icon = RiffetIcons.Puzzle, fill = false)
            }
            page == null && state.loading -> CenteredSpinner()
            page == null -> PageBanner((state.error ?: "").ifEmpty { failed }, SettingsNoticeKind.ERROR, stringResource(Res.string.settings_retry)) { controller?.load() }
            controller != null -> PluginSections(page, controller, path, depth, links, enabled = !state.busy)
        }
    }
    state.flow?.let { flow -> if (controller != null) PluginFlowDialog(flow, plugin, controller) }
}

/**
 * The host's layer (plugins.md §6.1–6.3): the plugin's status, what it is missing, its sign-in, the way to its full
 * page, and a block for each extension point the phone can describe.
 */
@Composable
private fun PluginHostLayer(plugin: PluginDescriptor, controller: PluginPageController?, showBlocks: Boolean, links: PluginPageLinks, enabled: Boolean): Boolean {
    val metrics = LocalInterfaceStyle.current.metrics
    val server = riffet.ui.agents.rememberPluginServer()
    val directory = server?.plugins
    val others by remember(directory) { directory?.state ?: kotlinx.coroutines.flow.MutableStateFlow(PluginDirectoryState()) }.collectAsState()
    // The full page carries the plugin's own content; its status shows there only when out of the ordinary.
    val statusText = when {
        !plugin.enabled -> stringResource(Res.string.settings_disabled)
        showBlocks || plugin.statusException -> pluginStatusText(plugin)
        else -> null
    }
    val tone = if (plugin.enabled) pluginStatusTone(plugin.status?.state) else LocalRiffetColors.current.fg3
    val missing = plugin.requires.orEmpty().filter { need -> !need.optional && others.loaded && others.plugins.none { it.id == need.id && it.enabled } }
        .map { need -> others.plugins.firstOrNull { it.id == need.id }?.shownTitle ?: need.id }
    val signIns = if (plugin.enabled && showBlocks) plugin.actions.filter { it.kind == "device-flow" } else emptyList()
    val main = (plugin.mainWebView?.takeIf { links.supportsWebMain } ?: plugin.phonePageView).takeIf { showBlocks && plugin.enabled && !links.fromMain }
    val mailSetup = showBlocks && plugin.enabled && links.openMail != null && plugin.statusException && signIns.isEmpty()
    val openMail = links.openMail.takeIf { showBlocks && plugin.enabled && !plugin.statusException && !links.fromMain }
    val webUrl = if (showBlocks) server?.phoneEntry(plugin, allowManagement = true, mail = true, web = pluginWebViewSupported)?.url else null
    val openExternal = pluginUrlOpener()
    val webMenu = showBlocks && plugin.enabled && plugin.webMenuOnly
    val hasGeneral = statusText != null || missing.isNotEmpty() || signIns.isNotEmpty() || main != null || openMail != null || webUrl != null
    if (hasGeneral) SettingsGroup("") {
        if (statusText != null) GroupRow(
            title = statusText, titleLines = 3,
            leading = { StatusDot(tone, metrics.controlInset * 2 / 3) },
        )
        missing.forEach { name ->
            GroupRow(title = stringResource(Res.string.plugin_requires, name), leading = { StatusDot(LocalRiffetColors.current.warning, metrics.controlInset * 2 / 3) })
        }
        signIns.forEach { action ->
            SettingsActionRow(action.label, onClick = { controller?.runAction(action.id) }, enabled = enabled && controller != null)
        }
        if (mailSetup) SettingsActionRow(
            stringResource(Res.string.plugin_check_again), enabled = enabled, busy = others.loading,
            onClick = { directory?.refresh(); controller?.refresh() },
        )
        if (openMail != null) GroupRow(title = stringResource(Res.string.mail_open_mailbox), chevron = true, onClick = openMail)
        if (main != null) GroupRow(title = stringResource(Res.string.plugin_open_view, main.shownTitle), chevron = true, onClick = links.openMain)
        if (webUrl != null) {
            GroupRow(
                title = stringResource(if (mailSetup) Res.string.plugin_guide else Res.string.plugin_open_web),
                chevron = true, chevronIcon = RiffetIcons.ExternalLink,
                onClick = { openExternal(webUrl) },
            )
        }
    }
    if (mailSetup) SettingsFootnote(stringResource(Res.string.plugin_mail_server))
    if (webMenu) SettingsFootnote(stringResource(Res.string.plugin_menu_desktop))
    val agents = plugin.declared?.agentBackends.orEmpty()
    val showAgents = showBlocks && plugin.enabled && agents.isNotEmpty()
    if (showAgents) {
        val roster = rememberAgentRosterState().roster
        val url = server?.agentSettingsUrl
        val signedOut = stringResource(Res.string.settings_signed_out)
        val unavailable = stringResource(Res.string.plugin_status_unavailable)
        SettingsGroup("Agent") {
            agents.forEach { declared ->
                val entry = roster.entry(declared.id)
                GroupRow(
                    title = roster.label(declared.id),
                    leading = { AgentGlyph(declared.id, metrics.iconSize) },
                    value = when {
                        entry == null -> null
                        !entry.available -> entry.reason?.takeIf { it.isNotBlank() } ?: unavailable
                        entry.needsLogin -> signedOut
                        else -> null
                    },
                    chevron = url != null, chevronIcon = RiffetIcons.ExternalLink,
                    onClickLabel = stringResource(Res.string.plugin_open_web),
                    onClick = url?.let { { openExternal(it) } },
                )
            }
        }
    }
    val showBots = showBlocks && plugin.enabled && plugin.hasBots
    if (showBots) PluginBots(plugin)
    return hasGeneral || showAgents || showBots || mailSetup || webMenu
}

/** The plugin's own sections, in its order: a title, the items on one card, the footer under it. */
@Composable
private fun PluginSections(page: PluginPage, controller: PluginPageController, path: String?, depth: Int, links: PluginPageLinks, enabled: Boolean) {
    var confirming by remember(controller, path) { mutableStateOf<PluginPageButton?>(null) }
    val press: (PluginPageButton) -> Unit = { button -> if (button.confirm != null) confirming = button else controller.press(button) }
    page.sections.forEach { section ->
        val items = section.items.filter { it.kind in DRAWN_KINDS }
        if (items.isEmpty()) return@forEach
        val only = items.singleOrNull()
        val heading = section.title?.takeUnless { only?.kind == "choice" && only.label == it && only.options.none { opt -> opt.button != null } }
        SettingsGroup(heading.orEmpty()) {
            items.forEach { item -> PluginItem(item, section.title, controller, path, depth, links, enabled, press) }
        }
        section.footer?.takeIf { it.isNotBlank() }?.let { SettingsFootnote(it) }
    }
    confirming?.let { button ->
        ConfirmDialog(
            title = button.confirm.orEmpty(),
            message = button.confirmDetail,
            confirmLabel = button.label,
            danger = button.destructive,
            onConfirm = {
                confirming = null
                if (enabled && controller.state.value.path == path) controller.press(button)
            },
            onDismiss = { confirming = null },
        )
    }
}

private val DRAWN_KINDS = setOf("choice", "toggle", "text", "list", "row", "meter", "agent", "link", "buttons")

@Composable
private fun PluginItem(
    item: PluginPageItem,
    sectionTitle: String?,
    controller: PluginPageController,
    path: String?,
    depth: Int,
    links: PluginPageLinks,
    enabled: Boolean,
    press: (PluginPageButton) -> Unit,
) {
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    val notSet = stringResource(Res.string.session_not_set)
    when (item.kind) {
        "toggle" -> SettingsSwitchRow(item.label, item.detail, item.on, enabled = enabled && item.key != null) { on -> item.key?.let { controller.setToggle(it, on) } }
        "choice" -> {
            val key = item.key
            if (item.options.any { it.button != null }) {
                if (sectionTitle != item.label) GroupRow(title = item.label)
                item.options.forEach { option ->
                    val selected = option.value == item.value
                    val icon = option.icon?.takeIf { it.kind == "agent" }
                    GroupRow(
                        title = option.label, subtitle = option.detail,
                        role = Role.RadioButton, modifier = Modifier.semantics { this.selected = selected },
                        leading = if (icon != null) ({ AgentGlyph(icon.id, metrics.iconSize) }) else null,
                        trailing = if (selected) ({ Icon(RiffetIcons.Check, null, tint = colors.accent, modifier = Modifier.size(metrics.smallIconSize)) }) else null,
                        enabled = enabled && key != null && !option.disabled,
                        onClick = { if (!selected && key != null) controller.setText(key, option.value) },
                    )
                    option.button?.let { ButtonRow(it, enabled, press) }
                }
            } else {
                SettingsChoiceRow(
                    title = item.label,
                    options = item.options.filter { !it.disabled || it.value == item.value }.map { it.value to it.label },
                    value = item.value.orEmpty(),
                    subtitle = item.options.firstOrNull { it.value == item.value }?.detail,
                    enabled = enabled && key != null,
                ) { next -> key?.let { controller.setText(it, next) } }
            }
        }
        "text" -> {
            val value = when {
                item.secret -> if (item.set) item.secretHint?.takeIf { it.isNotBlank() } ?: stringResource(Res.string.plugin_secret_set) else notSet
                item.value == null -> null
                else -> item.value!!.lineSequence().firstOrNull().orEmpty().ifEmpty { notSet }
            }
            GroupRow(
                title = item.label, value = value, chevron = true,
                enabled = enabled && item.key != null,
                onClick = { item.key?.let { links.editValue(path, it) } },
            )
        }
        "list" -> GroupRow(
            title = item.label,
            value = item.values.takeIf { it.isNotEmpty() }?.joinToString(", ") ?: notSet,
            chevron = true, enabled = enabled && item.key != null,
            onClick = { item.key?.let { links.editValue(path, it) } },
        )
        "row" -> {
            val session = item.ref?.takeIf { it.kind == "session" }
            val sessionName = session?.let { links.sessionTitle(it.id) }
            val opens = session != null && sessionName != null
            GroupRow(
                title = sessionName ?: item.label,
                subtitle = subtitleOf(item),
                trailing = valueWithTone(item.value, item.tone),
                chevron = opens,
                onClick = if (opens) ({ links.openSession(session!!.id) }) else null,
            )
            item.buttons.forEach { ButtonRow(it, enabled, press) }
        }
        "link" -> {
            val openExternal = pluginUrlOpener()
            val url = item.url?.takeIf { it.startsWith("https://") }
            val subpage = item.page?.takeIf { url == null && depth < riffet.ui.plugins.PLUGIN_PAGE_MAX_DEPTH }
            GroupRow(
                title = item.label,
                subtitle = subtitleOf(item),
                value = item.value ?: url?.removePrefix("https://")?.substringBefore('/'),
                trailing = if (url != null) ({ Icon(RiffetIcons.ExternalLink, null, tint = colors.fg4, modifier = Modifier.size(metrics.smallIconSize)) }) else null,
                chevron = subpage != null,
                enabled = url != null || subpage != null,
                onClick = {
                    if (url != null) openExternal(url)
                    else if (subpage != null && links.mainRoot != null && subpage == links.mainRoot) links.openMain()
                    else if (subpage != null) links.openSubpage(subpage, depth + 1)
                },
            )
        }
        "meter" -> {
            MeterRow(item)
            item.buttons.forEach { ButtonRow(it, enabled, press) }
        }
        "agent" -> AgentItemRow(item, controller, enabled, links.api)
        "buttons" -> item.buttons.forEach { ButtonRow(it, enabled, press) }
    }
}

/** A row's second line: its tags, then its detail. Tags are words here, as status is (mobile.md §1.1). */
private fun subtitleOf(item: PluginPageItem): String? =
    (item.badges.take(3) + listOfNotNull(item.detail?.takeIf { it.isNotBlank() })).takeIf { it.isNotEmpty() }?.joinToString(" · ")

/** A value at a row's end, with the dot of its [tone] before it. */
private fun valueWithTone(value: String?, tone: String?): (@Composable () -> Unit)? {
    if (value.isNullOrBlank() && tone == null) return null
    return {
        val colors = LocalRiffetColors.current
        val metrics = LocalInterfaceStyle.current.metrics
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2),
            modifier = Modifier.widthIn(max = metrics.menuMaxWidth * 0.45f)) {
            toneColor(tone)?.let { StatusDot(it, metrics.controlInset * 2 / 3) }
            if (!value.isNullOrBlank()) Text(value, style = LocalRiffetTypography.current.bodySmall, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
private fun toneColor(tone: String?): Color? {
    val colors = LocalRiffetColors.current
    return when (tone) {
        "ok" -> colors.success
        "warning" -> colors.warning
        "danger" -> colors.danger
        "neutral" -> colors.fg4
        else -> null
    }
}

/** A plugin's button, drawn as an action row (mobile.md §2.4: no buttons inside rows). */
@Composable
private fun ButtonRow(button: PluginPageButton, enabled: Boolean, press: (PluginPageButton) -> Unit) {
    SettingsActionRow(button.label, onClick = { press(button) }, danger = button.destructive, enabled = enabled && !button.disabled)
}

/**
 * A bounded amount (plugins.md §6.4 `meter`): the name and figure on one line, the bar under them. A quota shows what
 * is left and turns warning under 20% left, danger when spent; a progress shows how much is done, untinted.
 */
@Composable
private fun MeterRow(item: PluginPageItem) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val percent = (item.percent ?: 0.0).coerceIn(0.0, 100.0)
    val quota = item.sense == "quota"
    val left = (100 - percent).toInt()
    val shown = if (quota) left else percent.toInt()
    val tone = when {
        !quota -> colors.accent
        left <= 0 -> colors.danger
        left < riffet.ui.pickers.LOW_QUOTA_LEFT -> colors.warning
        else -> colors.accent
    }
    val figure = item.value?.takeIf { it.isNotBlank() } ?: if (quota) stringResource(Res.string.plugin_meter_left, "$shown%") else "$shown%"
    Column(
        Modifier.groupDividerInset(metrics.rowPadding).fillMaxWidth().heightIn(min = metrics.rowSubtitleHeight)
            .padding(horizontal = metrics.rowPadding, vertical = metrics.rowPadding / 2),
        verticalArrangement = Arrangement.Center,
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(item.label, style = type.row, color = colors.fg, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            Text(figure, style = type.bodySmall.copy(fontFeatureSettings = "tnum"), color = if (quota && left < riffet.ui.pickers.LOW_QUOTA_LEFT) tone else colors.fg3, maxLines = 1,
                modifier = Modifier.padding(start = metrics.controlInset))
        }
        // The bar draws what the figure says: what is left of a quota, what is done of a progress.
        val fraction = (if (quota) left.toFloat() else percent.toFloat()) / 100f
        Box(Modifier.padding(top = metrics.controlInset / 2).fillMaxWidth().height(metrics.hairlineWidth * 4).clip(CircleShape).background(surfaces.press)) {
            Box(Modifier.fillMaxWidth(fraction.coerceIn(0f, 1f)).height(metrics.hairlineWidth * 4).clip(CircleShape).background(tone))
        }
        item.detail?.takeIf { it.isNotBlank() }?.let {
            Text(it, style = type.bodySmall, color = colors.fg3, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = metrics.controlInset / 2))
        }
    }
}

/**
 * Choose an Agent and its model, or a team member. Changing the member uses that member's own defaults.
 */
@Composable
private fun AgentItemRow(item: PluginPageItem, controller: PluginPageController, enabled: Boolean, api: riffet.shared.RiffetApi?) {
    val roster = LocalAgentRoster.current
    val scope = androidx.compose.runtime.rememberCoroutineScope()
    val saved = remember(item.value) {
        item.value?.let { raw -> runCatching { RiffetJson.instance.parseToJsonElement(raw).jsonObject }.getOrNull() }
    }
    val memberId = saved?.get("memberId")?.jsonPrimitive?.contentOrNull?.takeIf { item.includeMembers }
    val current = saved?.get("backendId")?.jsonPrimitive?.contentOrNull?.takeIf { memberId == null }
    val profileId = saved?.get("profileId")?.jsonPrimitive?.contentOrNull
    val model = saved?.get("model")?.jsonPrimitive?.contentOrNull
    val key = item.key
    val placeholder = item.placeholder?.takeIf { it.isNotBlank() } ?: stringResource(Res.string.settings_default_agent)
    fun save(agent: String?, profile: String?, selection: String?) {
        key ?: return
        if (agent == null) { controller.set(key, kotlinx.serialization.json.JsonNull); return }
        val value = buildJsonObject {
            put("backendId", JsonPrimitive(agent))
            profile?.takeIf { it.isNotEmpty() }?.let { put("profileId", JsonPrimitive(it)) }
            selection?.takeIf { it.isNotEmpty() }?.let { put("model", JsonPrimitive(it)) }
        }
        controller.set(key, JsonPrimitive(RiffetJson.instance.encodeToString(JsonObject.serializer(), value)))
    }
    val lists = LocalPluginLists.current
    val members = if (item.includeMembers && lists != null) {
        val state = lists.collectAsStateWhileShown()
        val serverId = api?.targetServerId.orEmpty()
        val team by remember(state, serverId) {
            derivedStateOf { if (serverId.isEmpty()) state.value.teamMembers else state.value.linkedTeamMembersOf(serverId) }
        }
        team.orEmpty()
    } else emptyList()
    val memberLabel = stringResource(Res.string.team_members)
    val options = buildList {
        add("" to placeholder)
        for (entry in roster.entries) {
            if (entry.id != "chat" && (entry.available || entry.id == current)) add("agent/" + entry.id to entry.label)
        }
        for (member in members) add("member/" + member.id to "$memberLabel · " + member.name)
        if (memberId != null && members.none { it.id == memberId }) add("member/$memberId" to "$memberLabel · $memberId")
    }
    SettingsChoiceRow(
        title = item.label,
        options = options,
        value = memberId?.let { "member/$it" } ?: current?.let { "agent/$it" }.orEmpty(),
        subtitle = item.detail,
        enabled = enabled && key != null,
    ) { next ->
        if (next.startsWith("member/") && key != null) {
            val value = buildJsonObject { put("memberId", JsonPrimitive(next.removePrefix("member/"))) }
            controller.setText(key, value.toString())
        } else save(next.removePrefix("agent/").ifEmpty { null }, null, null)
    }
    if (current == null || api == null) return
    // The chosen Agent's providers and each one's models, read when the picker opens (and once for the saved model's name).
    var profiles by remember(api, current) { mutableStateOf<List<riffet.contracts.NativeBackendProfileSettings>>(emptyList()) }
    var defaultProfile by remember(api, current) { mutableStateOf<String?>(null) }
    var reads by remember(api, current) { mutableStateOf<Map<String, riffet.ui.settings.ModelRead>>(emptyMap()) }
    var open by remember { mutableStateOf(false) }
    LaunchedEffect(api, current) {
        try {
            val response = api.agentProfiles(current)
            profiles = response.profiles
            defaultProfile = response.defaultProfileId ?: response.profiles.firstOrNull { it.isDefault == true }?.id
        } catch (cancellation: kotlinx.coroutines.CancellationException) { throw cancellation } catch (_: Throwable) { }
    }
    val active = profileId?.takeIf { id -> profiles.isEmpty() || profiles.any { it.id == id } } ?: defaultProfile ?: profiles.firstOrNull()?.id
    fun load(profile: String?) {
        val readKey = profile.orEmpty()
        if (reads[readKey]?.loading == true) return
        reads = reads + (readKey to (reads[readKey] ?: riffet.ui.settings.ModelRead()).copy(loading = true, error = null))
        scope.launch {
            val read = try {
                val entry = api.agentCatalog(current, profileId = profile, projectId = item.projectId?.takeIf { it.isNotEmpty() }, global = item.projectId.isNullOrEmpty())
                riffet.ui.settings.ModelRead(entry.models, entry.available, entry.reason)
            } catch (cancellation: kotlinx.coroutines.CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                riffet.ui.settings.ModelRead(reads[readKey]?.models.orEmpty(), error = failure.message ?: "")
            }
            reads = reads + (readKey to read)
        }
    }
    LaunchedEffect(current, active, model) { if (model != null) load(active) }
    LaunchedEffect(open, current, profiles.size) { if (open) (profiles.map { it.id }.ifEmpty { listOf(null) }).forEach { load(it) } }
    val catalog = reads[active.orEmpty()]?.models.orEmpty()
    val modelTitle = stringResource(Res.string.session_model)
    val defaultModel = stringResource(Res.string.settings_default_model)
    GroupRow(
        title = modelTitle,
        value = model?.let { riffet.ui.pickers.modelLabel(catalog, it).ifEmpty { it } } ?: defaultModel,
        subtitle = profiles.takeIf { it.size > 1 }?.firstOrNull { it.id == active }?.name?.takeIf { it.isNotBlank() },
        chevron = true, chevronIcon = RiffetIcons.ChevronsUpDown,
        enabled = enabled && key != null, onClick = { open = true },
    )
    if (open) riffet.ui.pickers.ModelPickerSheet(
        catalog = catalog, catalogLoading = reads[active.orEmpty()]?.loading == true, catalogError = reads[active.orEmpty()]?.error,
        selection = model.orEmpty(), disabledReason = null,
        onDismiss = { open = false },
        onSelect = { selection -> save(current, active, selection); open = false },
        onRetryCatalog = { load(active) },
        groups = if (profiles.size > 1) profiles.map { profile ->
            val read = reads[profile.id]
            riffet.ui.pickers.ModelPickerGroup(profile.id, profile.name.ifBlank { profile.id }, read?.models.orEmpty(), read?.available ?: true, read?.reason, read?.error, read == null || read.loading)
        } else emptyList(),
        activeProfileId = active,
        usageScopeKey = "plugin|${item.key}|$current|${active.orEmpty()}",
        onSelectChoice = { profile, selection -> save(current, profile, selection); open = false },
        onRetryGroup = { profile -> load(profile) },
    )
}

/**
 * Edits one text or list item of a plugin page (mobile.md §2.3): the field, save in the bar. A secret starts empty
 * and is only written; a saved one can be cleared. A list is one value per line. The page closes once the server has
 * the value; a refusal stays on the page with the server's reason.
 */
@Composable
internal fun PluginValueEditPage(controllers: PluginPageControllers, pluginId: String, path: String?, key: String, main: Boolean, onBack: () -> Unit, onDone: () -> Unit) {
    val controller = remember(controllers, pluginId, path, main) { controllers.of(pluginId, path, main) }
    val state by remember(controller) { controller?.state ?: kotlinx.coroutines.flow.MutableStateFlow(PluginPageState(pluginId)) }.collectAsState()
    val item = state.page?.sections?.flatMap { it.items }?.firstOrNull { it.key == key && (it.kind == "text" || it.kind == "list") }
    val list = item?.kind == "list"
    val initial = remember(item?.kind, key) { if (list) item?.values.orEmpty().joinToString("\n") else if (item?.secret == true) "" else item?.value.orEmpty() }
    var draft by remember(key) { mutableStateOf(initial) }
    var sent by remember { mutableStateOf(false) }
    var clearing by remember(key) { mutableStateOf(false) }
    // The answer to what was sent: gone back on success, kept here with the reason on failure.
    LaunchedEffect(sent, state.busy, state.error) {
        if (sent && !state.busy) {
            sent = false
            if (state.error == null) onDone()
        }
    }
    val failed = stringResource(Res.string.app_operation_failed)
    val dirty = draft != initial
    EditPage(item?.label.orEmpty(), onBack, dirty = dirty, busy = state.busy, canSave = dirty && item != null, onSave = {
        val c = controller ?: return@EditPage
        sent = true
        if (list) c.setList(key, draft.lines().map { it.trim() }.filter { it.isNotEmpty() })
        else c.setText(key, draft.takeUnless { it.isEmpty() && item?.secret != true })
    }) {
        val error = state.error
        if (error != null) PageBanner(error.ifEmpty { failed }, SettingsNoticeKind.ERROR)
        SettingsGroup("") {
            GroupField(
                value = draft, onValueChange = { draft = it },
                placeholder = item?.placeholder ?: item?.secretHint,
                password = item?.secret == true,
                singleLine = !(list || item?.multiline == true),
                minLines = if (list || item?.multiline == true) 3 else 1,
                enabled = !state.busy,
            )
        }
        if (item?.secret == true && item.set) SettingsGroup("") {
            val clear = stringResource(Res.string.plugin_secret_clear)
            SettingsActionRow(clear, danger = true, enabled = !state.busy, onClick = { clearing = true })
            if (clearing) ConfirmDialog(
                title = stringResource(Res.string.plugin_secret_clear_title, item.label),
                confirmLabel = clear,
                danger = true,
                enabled = !state.busy,
                onDismiss = { clearing = false },
                onConfirm = {
                    clearing = false
                    sent = true
                    controller?.setText(key, null)
                },
            )
        }
    }
}

/**
 * A sign-in the plugin runs (plugins.md §7): the code to enter and the page to enter it on, while the controller polls;
 * a hint with its command; or why it failed, with a retry. A flow that can only be finished by scanning shows its
 * code and address all the same: the address opens on this phone.
 */
@Composable
private fun PluginFlowDialog(flow: PluginFlowState, plugin: PluginDescriptor?, controller: PluginPageController) {
    val metrics = LocalInterfaceStyle.current.metrics
    val colors = LocalRiffetColors.current
    val type = LocalRiffetTypography.current
    val openExternal = pluginUrlOpener()
    val clipboard = LocalClipboardManager.current
    val snackbar = LocalRiffetSnackbar.current
    val copied = stringResource(Res.string.plugin_copied)
    val title = plugin?.actions?.firstOrNull { it.id == flow.actionId }?.label ?: plugin?.shownTitle.orEmpty()
    val failed = stringResource(Res.string.app_operation_failed)
    AlertDialog(
        onDismissRequest = controller::cancelFlow,
        title = { Text(title) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(metrics.controlInset)) {
                when (flow.phase) {
                    PluginFlowPhase.STARTING -> Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) { Spinner(size = metrics.iconSize) }
                    PluginFlowPhase.SHOW_CODE -> {
                        flow.qrSvg?.takeIf { it.isNotBlank() }?.let { svg ->
                            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                                PluginQrImage(svg = svg, size = 176.dp) // design-rules: allow fixed QR code scan target size
                            }
                        }
                        flow.userCode?.let { code ->
                            Text(code, style = type.title.copy(fontFamily = type.monoFamily), color = colors.fg,
                                modifier = Modifier.clickable(role = Role.Button, onClickLabel = stringResource(Res.string.timeline_copy)) {
                                    clipboard.setText(AnnotatedString(code)); snackbar?.show(copied)
                                })
                        }
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(metrics.controlInset / 2)) {
                            Spinner(size = metrics.smallIconSize)
                            Text(stringResource(Res.string.plugin_flow_waiting), style = type.bodySmall, color = colors.fg3)
                        }
                    }
                    PluginFlowPhase.HINT -> {
                        flow.hint?.let { Text(it, style = type.bodySmall, color = colors.fg2) }
                        flow.command?.let { command -> SelectionContainer { Text(command, style = type.monoSmall, color = colors.fg) } }
                    }
                    PluginFlowPhase.FAILED -> Text(
                        if (flow.expired) stringResource(Res.string.plugin_flow_expired) else flow.error?.ifEmpty { failed } ?: failed,
                        style = type.bodySmall, color = colors.danger,
                    )
                }
            }
        },
        confirmButton = {
            when (flow.phase) {
                PluginFlowPhase.SHOW_CODE -> flow.verificationUri?.let { address ->
                    RiffetTextButton(onClick = { openExternal(address) }) { Text(stringResource(Res.string.plugin_flow_open)) }
                }
                PluginFlowPhase.HINT -> flow.command?.let { command ->
                    RiffetTextButton(onClick = { clipboard.setText(AnnotatedString(command)); snackbar?.show(copied) }) { Text(stringResource(Res.string.timeline_copy)) }
                }
                PluginFlowPhase.FAILED -> RiffetTextButton(onClick = { controller.runAction(flow.actionId) }) { Text(stringResource(Res.string.settings_retry)) }
                PluginFlowPhase.STARTING -> Unit
            }
        },
        dismissButton = { RiffetTextButton(onClick = controller::cancelFlow) { Text(stringResource(Res.string.settings_cancel)) } },
    )
}
