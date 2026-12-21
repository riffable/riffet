package riffet.ui.settings

import androidx.compose.foundation.layout.Box
import androidx.compose.material3.Text
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import riffet.ui.design.agentMarkTint
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AppSettingsUpdate
import riffet.contracts.NativeBackendDefaults
import riffet.contracts.NativeBackendId
import riffet.ui.page.LocalTabletSettingsDismiss
import riffet.ui.page.PageBarAction
import riffet.ui.design.GroupRow
import riffet.ui.design.LocalInterfaceStyle
import riffet.ui.icons.RiffetIcons
import riffet.ui.settings.providers.AddProviderPage
import riffet.ui.settings.providers.ProviderEditorPage
import riffet.ui.theme.LocalRiffetColors
import riffet.ui.theme.LocalRiffetTypography
import riffet.ui.design.Spinner
import riffet_mobile.shared.generated.resources.*
import kotlin.random.Random

/*
 * Agent backends: one CLI at a time, one provider card at a time, exactly the shape of the web's
 * `BackendProfilesSection.tsx`. Cursor is the exception the server enforces: it has a single
 * built-in `default` profile, cannot curate its model list, and carries an extra `agentEndpoint`.
 */

private val backendOrder = listOf(
    NativeBackendId.CLAUDE,
    NativeBackendId.CODEX,
    NativeBackendId.ANTIGRAVITY,
    NativeBackendId.CURSOR,
    NativeBackendId.PI,
    NativeBackendId.TRAEX,
    NativeBackendId.DROID,
    NativeBackendId.DSH,
)

internal fun backendLabel(id: NativeBackendId): String = when (id) {
    NativeBackendId.CURSOR -> "Cursor"
    NativeBackendId.CODEX -> "Codex"
    NativeBackendId.CLAUDE -> "Claude Code"
    NativeBackendId.DSH -> "DeepSeek"
    NativeBackendId.DROID -> "Droid"
    NativeBackendId.TRAEX -> "TRAE CLI"
    NativeBackendId.PI -> "pi"
    NativeBackendId.ANTIGRAVITY -> "Antigravity"
    NativeBackendId.CHAT -> "Quick chat"
}

/** Droid and TRAE CLI sign in on their own, so neither has a service address. Only Droid also hides the config directory. */
internal fun hasEndpoint(id: NativeBackendId): Boolean = id != NativeBackendId.DROID && id != NativeBackendId.TRAEX

internal fun hasConfigDir(id: NativeBackendId): Boolean = id != NativeBackendId.DROID && id != NativeBackendId.ANTIGRAVITY

@Composable
internal fun endpointPlaceholder(id: NativeBackendId): String = when (id) {
    NativeBackendId.CLAUDE -> "https://gateway.example.com"
    NativeBackendId.CODEX -> "https://gateway.example.com/v1"
    NativeBackendId.DSH -> "https://api.deepseek.com"
    NativeBackendId.DROID -> stringResource(Res.string.settings_extra_endpoint_placeholder_droid)
    NativeBackendId.TRAEX -> stringResource(Res.string.settings_extra_endpoint_placeholder_traex)
    NativeBackendId.CURSOR -> stringResource(Res.string.settings_extra_endpoint_placeholder_cursor)
    NativeBackendId.PI -> "https://"
    NativeBackendId.ANTIGRAVITY -> "https://"
    NativeBackendId.CHAT -> ""
}

@Composable
internal fun endpointHint(id: NativeBackendId): String? = when (id) {
    NativeBackendId.CLAUDE -> stringResource(Res.string.settings_extra_endpoint_hint_claude)
    NativeBackendId.CODEX -> stringResource(Res.string.settings_extra_endpoint_hint_codex)
    NativeBackendId.DSH -> stringResource(Res.string.settings_extra_endpoint_hint_dsh)
    NativeBackendId.DROID -> stringResource(Res.string.settings_extra_endpoint_hint_droid)
    NativeBackendId.TRAEX -> stringResource(Res.string.settings_extra_endpoint_hint_traex)
    NativeBackendId.CURSOR -> null
    NativeBackendId.PI -> null
    NativeBackendId.ANTIGRAVITY -> null
    NativeBackendId.CHAT -> null
}

/** The wire APIs pi can speak, in the order the editor offers them. */
internal val apiProtocols = listOf(
    "openai-completions" to "OpenAI Chat Completions",
    "openai-responses" to "OpenAI Responses",
    "anthropic-messages" to "Anthropic Messages",
    "google-generative-ai" to "Google Gemini",
)

internal const val DEFAULT_API_PROTOCOL = "openai-completions"

/** A profile id the server accepts (`[A-Za-z0-9][A-Za-z0-9._-]{0,99}`), generated client-side. */
internal fun newProfileId(): String = "p" + Random.nextLong().toULong().toString(36) + Random.nextLong().toULong().toString(36).take(8)

/** Provider selection changes the model default; approval and mode remain Agent preferences. */
internal fun defaultProfilePatch(settings: riffet.contracts.AppSettings, backendId: NativeBackendId, profileId: String): AppSettingsUpdate {
    val defaults = settings.nativeBackendDefaults.orEmpty()
    return AppSettingsUpdate(
        nativeBackendDefaults = defaults + (backendId to selectDefaultProfile(defaults[backendId], profileId)),
    )
}

/**
 * One Agent's page (mobile.md §2.4, one thing a page): under 「Agent」 its launch settings, under 「模型提供商」 its
 * providers. The directory ([BackendSettingsPage]) lists the Agents; this page is titled with the one it shows.
 */
@Composable
internal fun BackendProfilesPage(controller: SettingsController, backend: NativeBackendId, onBack: () -> Unit, onEdit: (String) -> Unit, onAdd: () -> Unit, agentSettings: Boolean = false) {
    val state by controller.state.collectAsState()
    val settings = state.settings
    val loading = state.profilesLoading[backend] == true
    val profiles = state.profileLists[backend]
    val colors = LocalRiffetColors.current
    val (sources, availableSources, _) = riffet.ui.settings.providers.rememberProviderSources(controller, backend)
    val canAddProvider = hasEndpoint(backend) || sources.any { it.role != "adapter" && it.id in availableSources }
    LaunchedEffect(controller, backend) { controller.loadProfiles(backend) }
    LaunchedEffect(controller) { if (controller.state.value.settings == null) controller.load() }
    val setDefaultMessage = stringResource(Res.string.settings_set_as_default_done)
    SettingsPage(
        backendLabel(backend), onBack,
        refreshing = loading && profiles != null,
        onRefresh = { controller.loadProfiles(backend) },
        actions = {
            if (!agentSettings && backend != NativeBackendId.CURSOR && canAddProvider) {
                PageBarAction(RiffetIcons.Plus, stringResource(Res.string.settings_add_provider), onAdd, enabled = !state.saving)
            }
        },
    ) {
        ControllerMessages(controller)
        state.profilesErrors[backend]?.let { message ->
            PageBanner(message, SettingsNoticeKind.ERROR, stringResource(Res.string.settings_retry)) { controller.loadProfiles(backend) }
        }
        val defaultId = defaultProfileId(state, backend)
        if (agentSettings && settings != null && defaultId != null) {
            SettingsGroup(stringResource(Res.string.settings_launch_settings)) {
                SettingsChoiceRow(stringResource(Res.string.settings_provider), profiles.orEmpty().map { it.id to it.name }, defaultId, enabled = !state.saving) { next ->
                    controller.saveSettings(defaultProfilePatch(settings, backend, next), setDefaultMessage)
                }
                AgentLaunchModelSettings(controller, backend, defaultId)
                DefaultApprovalRow(controller, backend)
            }
        }
        when {
            profiles == null -> if (loading) Box(Modifier.fillMaxWidth().padding(vertical = 40.dp), contentAlignment = Alignment.Center) { Spinner(size = 20.dp) }
            profiles.isEmpty() -> Text(stringResource(Res.string.settings_no_providers), style = LocalRiffetTypography.current.bodySmall, color = colors.fg3, modifier = Modifier.padding(LocalInterfaceStyle.current.metrics.pageInset))
            agentSettings -> if (defaultId != null && profiles.any { it.id == defaultId }) SettingsGroup("") {
                SettingsNavigationRow(stringResource(Res.string.settings_advanced_launch_settings), "") { onEdit(defaultId) }
            }
            else -> SettingsGroup(stringResource(Res.string.settings_provider)) {
                profiles.forEach { profile ->
                    GroupRow(
                        title = profile.name,
                        subtitle = profile.apiEndpoint ?: stringResource(Res.string.settings_cli_builtin_login),
                        value = if (profile.id == defaultId) stringResource(Res.string.settings_default) else null,
                        chevron = true,
                        onClick = { onEdit(profile.id) },
                    )
                }
            }
        }
    }
}

/**
 * 「Agent」 and 「模型提供商」 as a directory of the Agents (mobile.md §2.1): a row each, opening that Agent's page,
 * instead of a row of tabs too narrow for eight names. Under 「Agent」 the default Agent is the choice above the list,
 * and each row's value is the provider its new sessions use; under 「模型提供商」 it is how many providers it has.
 */
@Composable
internal fun BackendSettingsPage(
    controller: SettingsController,
    onBack: () -> Unit,
    agentSettings: Boolean,
    /** A plugin's Agent opens its plugin's page: its own settings are the plugin's to describe (plugin-clients.md §5.2). */
    onOpenPlugin: (String) -> Unit = {},
    onOpen: (NativeBackendId) -> Unit,
) {
    val state by controller.state.collectAsState()
    val title = stringResource(if (agentSettings) Res.string.settings_agent_settings else Res.string.settings_model_providers)
    LaunchedEffect(controller) { if (controller.state.value.settings == null) controller.load() }
    val rosterState = riffet.ui.agents.rememberAgentRosterState()
    val managedBackends = backendOrder.filter { it != NativeBackendId.DROID || rosterState.roster.entry("droid") != null }
    // The values in the rows: each Agent's providers, read once when its row becomes available.
    LaunchedEffect(controller, managedBackends) {
        managedBackends.forEach { if (controller.state.value.profileLists[it] == null) controller.loadProfiles(it) }
    }
    // Namespaced plugin Agents follow the standard Agent IDs.
    val pluginAgents = rosterState.roster.entries.filter { it.isPlugin }
    val pluginServer = riffet.ui.agents.rememberPluginServer()
    val directory by remember(pluginServer) { pluginServer?.plugins?.state ?: kotlinx.coroutines.flow.MutableStateFlow(riffet.ui.plugins.PluginDirectoryState()) }.collectAsState()
    LaunchedEffect(controller, pluginAgents.map { it.id }) { pluginAgents.forEach { controller.loadAgentProfiles(it.id) } }
    val settings = state.settings
    if (settings == null) {
        SettingsPage(title, onBack) { ServerSettingsLoad(controller) }
        return
    }
    val colors = LocalRiffetColors.current
    val metrics = LocalInterfaceStyle.current.metrics
    val setDefaultMessage = stringResource(Res.string.settings_set_as_default_done)
    val tablet = LocalTabletSettingsDismiss.current != null
    SettingsPage(title, onBack, refreshing = !tablet && state.profilesLoading.values.any { it },
        onRefresh = { managedBackends.forEach { controller.loadProfiles(it) } }) {
        ControllerMessages(controller)
        if (agentSettings) SettingsGroup("") {
            val current = settings.defaultAgent ?: riffet.contracts.AgentIds.wire(managedBackends.first())
            val choices = managedBackends.map { riffet.contracts.AgentIds.wire(it) to backendLabel(it) } +
                pluginAgents.filter { it.available || it.id == current }.map { it.id to it.label }
            SettingsChoiceRow(stringResource(Res.string.settings_default_agent), choices, current, enabled = !state.saving) { next ->
                controller.saveSettings(riffet.shared.defaultAgentUpdate(next), setDefaultMessage)
            }
        }
        SettingsGroup(if (agentSettings) "Agent" else "") {
            managedBackends.forEach { backend ->
                val profiles = state.profileLists[backend]
                val value = when {
                    profiles == null -> null
                    agentSettings -> defaultProfileId(state, backend)?.let { id -> profiles.firstOrNull { it.id == id }?.name }
                    else -> profiles.size.toString()
                }
                val mark = backend.name.lowercase()
                GroupRow(
                    title = backendLabel(backend), value = value, chevron = true,
                    leading = { riffet.ui.icons.AgentMark(mark, size = metrics.iconSize, tint = colors.agentMarkTint(mark) ?: colors.fg) },
                    trailing = if (tablet && state.profilesLoading[backend] == true) ({ Spinner(size = metrics.smallIconSize) }) else null,
                    onClick = { onOpen(backend) },
                    modifier = Modifier.settingsSearchAnchor(backendLabel(backend)),
                )
            }
            pluginAgents.forEach { agent ->
                val profiles = profilesOf(state, agent.id)
                val owner = directory.plugins.firstOrNull { plugin -> plugin.declared?.agentBackends.orEmpty().any { it.id == agent.id } }
                GroupRow(
                    title = agent.label,
                    value = when {
                        profiles.isEmpty() -> null
                        agentSettings -> defaultProfileId(state, agent.id)?.let { id -> profiles.firstOrNull { it.id == id }?.name }
                        else -> profiles.size.toString()
                    },
                    chevron = owner != null,
                    enabled = owner != null,
                    leading = { riffet.ui.agents.AgentGlyph(agent.id, metrics.iconSize, tint = colors.fg) },
                    trailing = if (tablet && state.agentProfilesLoading[agent.id] == true) ({ Spinner(size = metrics.smallIconSize) }) else null,
                    onClick = { owner?.let { onOpenPlugin(it.id) } },
                    modifier = Modifier.settingsSearchAnchor(agent.label),
                )
            }
        }
    }
}

/** One provider's settings. */
@Composable
internal fun BackendProfilePage(controller: SettingsController, backend: NativeBackendId, id: String, onBack: () -> Unit, onDeleted: () -> Unit, launchOnly: Boolean = false) {
    ProviderEditorPage(controller, backend, id, onBack, onDeleted, launchOnly)
}

/** A new provider for [backend]. */
@Composable
internal fun AddProfilePage(controller: SettingsController, backend: NativeBackendId, onBack: () -> Unit, onCreated: () -> Unit) {
    AddProviderPage(controller, backend, onBack, onCreated)
}

