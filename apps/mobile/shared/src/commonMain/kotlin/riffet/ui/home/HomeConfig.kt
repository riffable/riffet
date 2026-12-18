package riffet.ui.home

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.supervisorScope
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentIds
import riffet.contracts.AppSettings
import riffet.contracts.ModelInfo
import riffet.contracts.NativeBackendCapabilities
import riffet.contracts.NativeBackendCatalogEntry
import riffet.contracts.NativeBackendId
import riffet.contracts.NativeBackendProfile
import riffet.contracts.NativeSlashCatalog
import riffet.shared.AppPreferences
import riffet.shared.PreferenceKeys
import riffet.shared.RiffetApi
import riffet.shared.ToolGroups
import riffet.shared.agentCatalog
import riffet.shared.agentSlashCatalog
import riffet.shared.agentUsage
import riffet.shared.assistantSettings
import riffet.shared.backends
import riffet.shared.isStandingMemberBackend
import riffet.shared.settings as fetchServerSettings
import riffet.shared.updateSettings
import riffet.shared.withAssistantChoice
import riffet.ui.design.ChipItem
import riffet.ui.design.agentMarkTint
import riffet.ui.pickers.ModelPanelAgents
import riffet.ui.pickers.ModelPickerGroup
import riffet.ui.pickers.ModelPickerPages
import riffet.ui.pickers.PickerSheet
import riffet.ui.pickers.modelSelectionSummary
import riffet.ui.theme.LocalRiffetColors
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.session_catalog_read_failed
import riffet_mobile.shared.generated.resources.session_default_model
import riffet_mobile.shared.generated.resources.session_provider_not_read

/**
 * 新会话's and the assistant's run configurations. Held by the workbench rather than the page, so a
 * tab switch keeps the loaded catalogs; they reload only when the providers
 * change (`backendRevision`), the saved defaults change, or the reader retries.
 */
@Stable
class HomeConfigs internal constructor(internal val task: HomeConfig, internal val assistant: HomeConfig)

@Composable
fun rememberHomeConfigs(api: RiffetApi?, preferences: AppPreferences? = null): HomeConfigs {
    val scope = rememberCoroutineScope()
    val catalogReadFailed = stringResource(Res.string.session_catalog_read_failed)
    val providerNotRead = stringResource(Res.string.session_provider_not_read)
    return remember(api, preferences, catalogReadFailed, providerNotRead) {
        HomeConfigs(
            task = HomeConfig(api, scope, catalogReadFailed, providerNotRead, preferences = preferences, remembersPicks = true),
            assistant = HomeConfig(api, scope, catalogReadFailed, providerNotRead, membersOnly = true),
        )
    }
}

/** A run configuration for one member's page: the Agents the assistant runs on, with picks that stay on this page. */
@Composable
internal fun rememberMemberConfig(api: RiffetApi?, key: Any?): HomeConfig {
    val scope = rememberCoroutineScope()
    val catalogReadFailed = stringResource(Res.string.session_catalog_read_failed)
    val providerNotRead = stringResource(Res.string.session_provider_not_read)
    return remember(api, key, catalogReadFailed, providerNotRead) {
        HomeConfig(api, scope, catalogReadFailed, providerNotRead, membersOnly = true)
    }
}

/** The settings a member's composer opens from: its own Agent, provider and model where it names an offered one, else the assistant's. */
internal fun memberSettings(settings: riffet.contracts.AppSettings?, member: riffet.contracts.AgentMember, defaultMember: riffet.contracts.AgentMember?, backends: List<riffet.contracts.NativeBackendCatalogEntry>): riffet.contracts.AppSettings? {
    val target = member.target
    if (target?.backendId == "traex") return (settings ?: AppSettings()).withAssistantChoice(
        riffet.shared.AssistantChoice(NativeBackendId.TRAEX, target.profileId, target.model),
    )
    val base = assistantSettings(settings, backends, defaultMember) ?: return null
    target ?: return base
    val backend = backends.firstOrNull { it.agent == target.backendId && isStandingMemberBackend(it) }?.agent ?: return base
    return base.withAssistantChoice(riffet.shared.AssistantChoice.of(backend, target.profileId, target.model))
}

/** The model row's value: the model's name, else the default. */
@Composable
internal fun homeConfigSummary(config: HomeConfig): String =
    modelSelectionSummary(config.catalog, config.model).ifEmpty { config.model.ifEmpty { stringResource(Res.string.session_default_model) } }

/** The Agent and model panel for [config] alone, without the settings behind 更多设置: what a page that only picks them opens. */
@Composable
internal fun HomeConfigModelSheet(config: HomeConfig, projectId: String, settings: riffet.contracts.AppSettings?,
    onDismiss: () -> Unit, onUserChange: () -> Unit = {},
) {
    LaunchedEffect(config, projectId, config.agent, config.catalogLoading, config.knownProfiles, config.providerCatalogsLoaded) {
        config.ensureProviderCatalogsLoaded(projectId)
    }
    val agents = ModelPanelAgents(
        items = agentChips(config.backends),
        selected = config.agent,
        onSelect = { name ->
            config.backends.firstOrNull { it.agent == name && it.available }?.let { config.selectAgent(it.agent, projectId, settings); onUserChange() }
        },
    )
    PickerSheet(page = Unit, onDismiss = onDismiss, depth = { 0 }) {
        ModelPickerPages(
            catalog = config.catalog,
            catalogLoading = config.catalogLoading,
            catalogError = config.catalogError,
            selection = config.model,
            disabledReason = null,
            onSelect = { config.model = it; onUserChange() },
            onParamChange = { config.model = it; onUserChange() },
            onRetryCatalog = { config.load(projectId, settings, force = true) },
            loadUsage = config.usageLoader(projectId),
            remembered = config.rememberedModels,
            groups = config.providerGroups(),
            activeProfileId = config.profileId,
            usageScopeKey = "${config.usageServerKey()}|${config.agent}|$projectId|${config.profileId.orEmpty()}",
            onSelectChoice = { profileId, selection -> config.selectProviderModel(profileId, selection); onUserChange() },
            onRetryGroup = { profileId -> config.retryProviderCatalog(projectId, profileId) },
            agents = agents,
        )
    }
}

/**
 * One provider's catalog, as loaded for the new-session model picker.
 *
 * [error] is a failed read. The other providers still list, and this one can be retried on its own.
 */
internal data class ProviderCatalog(
    val profile: NativeBackendProfile,
    val models: List<ModelInfo>,
    val available: Boolean,
    val reason: String?,
    val error: String?,
    /** The provider's whole catalog entry; its capabilities replace the composer's when it is picked. */
    val entry: NativeBackendCatalogEntry? = null,
)

/**
 * The home composer's run configuration: which CLI, profile, model, mode and permission the next
 * session starts with. Defaults come from the server's saved settings, the same precedence as the
 * web's `ProjectHome` (saved backend defaults, then the global default model for Cursor's default
 * profile, then the backend's own default).
 *
 * When the agent has several providers, each one's catalog is loaded and the model sheet groups by
 * provider. Picking a model from another provider points the next session at that provider. On the
 * task composer a pick is also saved as the agent's default (`rememberPick`), as on the web, so the
 * server keeps each provider's last model. An open session keeps the provider it was created with.
 */
internal class HomeConfig(
    private val api: RiffetApi?,
    private val scope: CoroutineScope,
    private val catalogReadFailed: String = "",
    private val providerNotRead: String = "",
    /** Keeps the last tool pick, so the next new conversation starts from it. */
    private val preferences: AppPreferences? = null,
    /** The agents this composer offers; the assistant's are only those that isolate it. */
    private val membersOnly: Boolean = false,
    /** Saves a pick as the agent's default so the next conversation starts on it; only the task composer does. */
    private val remembersPicks: Boolean = false,
) {
    private var serverScope: String? = null

    /** The phones the next session may control: what the last one on this device was given, read before the first frame. */
    var toolGroups by mutableStateOf(ToolGroups.decode(preferences?.string(PreferenceKeys.TOOL_GROUPS)))
        private set

    /** The composer's project changed: the linked servers last picked there replace the previous project's. */
    fun useServerScope(next: String?) {
        if (preferences == null || next == serverScope) return
        serverScope = next
        toolGroups = ToolGroups.picks(
            toolGroups.filterNot { it.startsWith(ToolGroups.SERVER_PREFIX) } +
                ToolGroups.decodeServers(preferences.string(PreferenceKeys.TOOL_SERVERS), next),
        )
    }

    fun pickToolGroups(groups: List<String>) {
        toolGroups = ToolGroups.picks(groups)
        preferences?.setString(PreferenceKeys.TOOL_GROUPS, ToolGroups.encode(groups))
        serverScope?.let { scope ->
            preferences?.setString(PreferenceKeys.TOOL_SERVERS, ToolGroups.encodeServers(preferences.string(PreferenceKeys.TOOL_SERVERS), scope, groups))
        }
    }

    var backends by mutableStateOf<List<NativeBackendCatalogEntry>>(emptyList())

    /** The Agent the next conversation starts on, as its raw id: built-in or a plugin's (plugin-clients.md §5.2). */
    var agent by mutableStateOf("claude")
        private set

    /** [agent] when it is a built-in one; null for a plugin's Agent, which the typed APIs cannot name. */
    val backendId: NativeBackendId? get() = AgentIds.builtin(agent)
    var catalog by mutableStateOf<List<ModelInfo>>(emptyList())
    var capabilities by mutableStateOf<NativeBackendCapabilities?>(null)
    var catalogLoading by mutableStateOf(false)
    var catalogError by mutableStateOf<String?>(null)

    /** The reader's own picks; the defaults are never written into them, see [NewSessionDraft]. */
    private var picks by mutableStateOf(NewSessionDraft())
    private var picksBackend: String? = null
    private var choice by mutableStateOf(NewSessionChoice(null, "", null, null))
    private var source: NativeBackendCatalogEntry? = null
    private var listed: NativeBackendCatalogEntry? = null
    private var settings: riffet.contracts.AppSettings? = null

    val profileId: String? get() = choice.profileId
    var model: String
        get() = choice.model
        set(value) = pick(picks.copy(model = value))
    var mode: String
        get() = choice.mode ?: "agent"
        set(value) = pick(picks.copy(mode = value))
    var approval: String
        get() = choice.approval ?: ""
        set(value) = pick(picks.copy(approval = value))

    private fun pick(next: NewSessionDraft) {
        picks = next
        settle()
    }

    /** The last selection picked on each provider of this agent (`""` for an agent without providers). */
    val rememberedModels: Map<String, String>
        get() = settings?.defaultsFor(agent)?.profileModels.orEmpty()

    private val remoteHome = preferences?.let(::RemoteHomeStore)
    private var activeServerId: String = ""
    private val localBackends = mutableListOf<NativeBackendCatalogEntry>()
    private val remoteBackends = mutableMapOf<String, List<NativeBackendCatalogEntry>>()
    private val remoteSettings = mutableMapOf<String, riffet.contracts.AppSettings>()
    private var loadedServerId: String = ""

    private fun serverApi(serverId: String = activeServerId): RiffetApi? =
        api?.forServer(serverId.ifEmpty { null })

    /**
     * Saves the provider and full selection now in force as the agent's default, through the same
     * settings write as the settings page; on a linked server the pick stays local on this device
     * (`docs/SERVER-LINKS.md §5`) so it never overwrites the entry server's defaults.
     */
    fun rememberPick(onSaved: (riffet.contracts.AppSettings) -> Unit) {
        if (!remembersPicks) return
        if (activeServerId.isNotEmpty()) {
            remoteHome?.set(activeServerId, agent, choice.profileId)
            return
        }
        val api = api ?: return
        val backend = agent
        val profile = choice.profileId
        val model = choice.model
        if (model.isBlank()) return
        val previous = settings?.defaultsFor(backend)
        if (previous?.model == model && previous.profileId == profile) return
        val update = withAgentDefaults(settings, backend, (previous ?: riffet.contracts.NativeBackendDefaults()).copy(profileId = profile, model = model, profileModels = null))
        scope.launch {
            try { onSaved(api.updateSettings(update)) }
            catch (cancellation: CancellationException) { throw cancellation }
            catch (_: Throwable) { }
        }
    }

    private var approvalWriteVersion = 0
    private var approvalWritesPending = 0

    /**
     * Saves the permission mode picked on the new-session page as the agent's default so Settings
     * and future new sessions share one source of truth; linked servers and member composers stay local.
     */
    fun rememberApproval(approval: String, onSaved: (riffet.contracts.AppSettings) -> Unit) {
        if (!remembersPicks || activeServerId.isNotEmpty() || approval.isBlank()) return
        val api = api ?: return
        val backend = agent
        val previous = settings?.defaultsFor(backend)
        if (previous?.approval == approval && approvalWritesPending == 0) {
            if (picks.approval == approval) pick(picks.copy(approval = null))
            return
        }
        val version = ++approvalWriteVersion
        approvalWritesPending += 1
        val update = withAgentDefaults(settings, backend, (previous ?: riffet.contracts.NativeBackendDefaults()).copy(approval = approval, profileModels = null))
        scope.launch {
            try {
                val saved = api.updateSettings(update)
                if (version != approvalWriteVersion) return@launch
                if (activeServerId.isEmpty()) {
                    // Invalidate the old defaults even if the next settings update restores them.
                    loadedKey = null
                    settings = saved
                    if (agent == backend && picks.approval == approval) pick(picks.copy(approval = null))
                }
                onSaved(saved)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Throwable) {
            } finally {
                approvalWritesPending -= 1
            }
        }
    }

    /** Clears per-session composer overrides after starting a conversation so the next one follows saved defaults. */
    fun clearTransientPicks() {
        if (picks.mode != null || picks.approval != null) pick(picks.copy(mode = null, approval = null))
    }

    /** Resolves the picks against the loaded catalog: a pick it still offers stays, the rest follow the defaults. */
    private fun settle() {
        val catalog = source
        choice = if (catalog != null) picks.resolve(catalog, settings?.defaultsFor(catalog.agent), settings?.defaultModel, listed)
        else NewSessionChoice(picks.profileId, picks.model.orEmpty(), picks.mode, picks.approval)
    }

    private var loadedKey: String? = null

    /** What one successful read left on screen, kept per key so coming back to it applies at once. */
    private data class LoadedConfig(
        val backends: List<NativeBackendCatalogEntry>,
        val catalog: NativeBackendCatalogEntry,
        val listed: NativeBackendCatalogEntry?,
        val profiles: List<NativeBackendProfile>,
        val providerCatalogs: List<ProviderCatalog>,
        val providerCatalogsLoaded: Boolean,
    )
    private val loadedConfigs = mutableMapOf<String, LoadedConfig>()

    /** The profile is part of the key: a read answers for the provider the picks asked for. */
    private fun cacheKey(key: String) = "$key|${picks.profileId.orEmpty()}"

    /** Shows a remembered read in the same pass; the caller still reads again without a loading state. */
    private fun apply(cached: LoadedConfig, settings: riffet.contracts.AppSettings?, serverId: String, projectId: String?) {
        backends = cached.backends
        catalog = cached.catalog.models
        capabilities = cached.catalog.capabilities
        source = cached.catalog
        listed = cached.listed
        this.settings = settings
        catalogError = null
        settle()
        knownProfiles = cached.profiles
        providerCatalogs = cached.providerCatalogs
        providerCatalogsLoaded = cached.providerCatalogsLoaded
        loadedBackend = cached.catalog.agent
        loadedServerId = serverId
        loadedProjectId = projectId
    }
    private var loadedBackend: String? = null
    private var loadedProjectId: String? = null
    private var userChoseBackend = false
    private var defaultAgent: String? = null
    private var requestVersion = 0L
    private var providerFetch = 0L
    internal var knownProfiles by mutableStateOf<List<NativeBackendProfile>>(emptyList())
        private set
    private var providerCatalogs by mutableStateOf<List<ProviderCatalog>>(emptyList())
    private var providerCatalogsLoading by mutableStateOf(false)
    internal var providerCatalogsLoaded by mutableStateOf(false)
        private set

    /** Headings for the model sheet. Empty when this agent has fewer than two providers. */
    fun providerGroups(): List<ModelPickerGroup> {
        if (knownProfiles.size < 2) return emptyList()
        return knownProfiles.map { profile ->
            val loaded = providerCatalogs.firstOrNull { it.profile.id == profile.id }
            val active = profile.id == profileId
            when {
                loaded != null -> ModelPickerGroup(
                    profileId = profile.id,
                    name = profile.name.ifBlank { profile.id },
                    models = if (active && catalog.isNotEmpty()) catalog else loaded.models,
                    available = loaded.available,
                    unavailableReason = loaded.reason,
                    error = loaded.error,
                    loading = loaded.error == null && loaded.models.isEmpty() && providerCatalogsLoading,
                )
                active -> ModelPickerGroup(
                    profileId = profile.id,
                    name = profile.name.ifBlank { profile.id },
                    models = catalog,
                    error = catalogError,
                    loading = catalogLoading,
                )
                else -> ModelPickerGroup(
                    profileId = profile.id,
                    name = profile.name.ifBlank { profile.id },
                    models = emptyList(),
                    loading = providerCatalogsLoading || !providerCatalogsLoaded,
                    error = if (providerCatalogsLoading || !providerCatalogsLoaded) null else providerNotRead,
                )
            }
        }
    }

    /**
     * Applies a model from [profileId]. A different provider replaces the catalog the parameters
     * and the usage read are taken from, and is the profile [createSession] will start.
     *
     * A provider whose catalog failed or is empty is left unselected: there is no model to start
     * with, and the current provider stays in place.
     */
    fun selectProviderModel(profileId: String, selection: String) {
        if (profileId == this.profileId) {
            model = selection
            return
        }
        val chosen = providerCatalogs.firstOrNull { it.profile.id == profileId } ?: return
        if (!chosen.available || chosen.error != null || chosen.models.isEmpty()) return
        catalog = chosen.models
        // The other provider's capabilities decide which modes and permissions are valid for it.
        chosen.entry?.let { entry ->
            capabilities = entry.capabilities
            source = entry
        }
        pick(picks.withModel(profileId, selection))
    }

    /** Reloads one provider's catalog without moving the composer back to the saved default. */
    fun retryProviderCatalog(projectId: String?, profileId: String) {
        val targetApi = serverApi() ?: return
        val profile = knownProfiles.firstOrNull { it.id == profileId } ?: return
        val fetch = ++providerFetch
        val version = requestVersion
        val backend = agent
        scope.launch {
            providerCatalogsLoading = true
            providerCatalogs = providerCatalogs.map { current ->
                if (current.profile.id == profileId) current.copy(models = emptyList(), available = true, reason = null, error = null) else current
            }
            try {
                val result = readProviderCatalog(targetApi, backend, projectId, profile, catalogReadFailed)
                if (fetch != providerFetch || version != requestVersion || backend != agent) return@launch
                providerCatalogs = knownProfiles.map { known ->
                    when (known.id) {
                        profileId -> result
                        else -> providerCatalogs.firstOrNull { it.profile.id == known.id }
                            ?: ProviderCatalog(known, emptyList(), true, null, providerNotRead)
                    }
                }
                if (profileId == this@HomeConfig.profileId && result.error == null) {
                    catalog = result.models
                    result.entry?.let { source = it }
                    settle()
                }
            } finally {
                if (fetch == providerFetch && version == requestVersion) providerCatalogsLoading = false
            }
        }
    }

    fun usageServerKey(): String = serverApi()?.baseUrl.orEmpty()

    /** Reads quota and load for the backend and profile this composer is on, or null without an API. */
    fun usageLoader(projectId: String?): (suspend () -> riffet.contracts.NativeBackendUsage)? {
        val targetApi = serverApi() ?: return null
        val backend = agent
        val profile = profileId
        return { targetApi.agentUsage(backend, projectId = projectId, profileId = profile, global = projectId == null) }
    }

    private var seenRevision: Long? = null

    /**
     * Follows the list's settings and provider revision: an unchanged key reads nothing, a new
     * [backendRevision] (providers edited) reads the catalog again.
     */
    fun sync(projectId: String?, settings: riffet.contracts.AppSettings?, backendRevision: Long, serverId: String = "") {
        val providersChanged = seenRevision != null && seenRevision != backendRevision
        seenRevision = backendRevision
        load(projectId, settings, force = providersChanged, serverId = serverId, includeSecondaryProviders = false)
    }

    /** The slash commands for the current backend and profile in the last project asked for. */
    private var slash by mutableStateOf<Pair<String, NativeSlashCatalog>?>(null)

    private fun slashScope(projectId: String?, serverId: String) = "$serverId|${projectId.orEmpty()}|$agent|${profileId.orEmpty()}"

    fun slashFor(projectId: String?, serverId: String): NativeSlashCatalog? =
        slash?.takeIf { it.first == slashScope(projectId, serverId) }?.second

    suspend fun loadSlash(projectId: String?, serverId: String = activeServerId) {
        val targetApi = serverApi(serverId) ?: return
        val backend = agent
        val profile = profileId
        val key = slashScope(projectId, serverId)
        if (key == slash?.first) return
        slash = null
        val loaded = try {
            targetApi.agentSlashCatalog(backend, projectId = projectId, profileId = profile, global = projectId == null)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Throwable) {
            return
        }
        currentCoroutineContext().ensureActive()
        slash = key to loaded
    }

    fun load(
        projectId: String?,
        settings: riffet.contracts.AppSettings?,
        force: Boolean = false,
        serverId: String = activeServerId,
        includeSecondaryProviders: Boolean = true,
    ) {
        val targetApi = serverApi(serverId) ?: return
        val serverSwitched = serverId != activeServerId
        activeServerId = serverId
        if (serverSwitched) {
            userChoseBackend = false
            picks = NewSessionDraft()
            picksBackend = null
            slash = null
        }
        val effectiveSettings = if (serverId.isNotEmpty()) remoteSettings[serverId] else settings
        val rememberedRemote = if (serverId.isNotEmpty()) remoteHome?.get(serverId) else null
        if (serverId.isEmpty()) {
            if (defaultAgent != effectiveSettings?.defaultAgent) userChoseBackend = false
            defaultAgent = effectiveSettings?.defaultAgent
            if (!userChoseBackend) {
                agent = effectiveSettings?.defaultAgent ?: localBackends.firstOrNull { it.available }?.agent ?: "claude"
            }
        } else if (!userChoseBackend) {
            val cachedRemoteBackends = remoteBackends[serverId].orEmpty()
            val validRemembered = rememberedRemote?.takeIf { choice ->
                cachedRemoteBackends.isEmpty() || cachedRemoteBackends.any { it.agent == choice.agent }
            }
            val initial = validRemembered ?: initialRemoteHomeChoice(cachedRemoteBackends, effectiveSettings)
            if (initial != null) {
                agent = initial.agent
                if (initial.profileId != null && picks.profileId == null) picks = picks.copy(profileId = initial.profileId)
            }
        }
        // Another backend has other providers, models and permissions: its picks start over.
        if (agent != picksBackend) {
            picks = NewSessionDraft()
            if (serverId.isNotEmpty() && rememberedRemote?.agent == agent && rememberedRemote.profileId != null) {
                picks = picks.copy(profileId = rememberedRemote.profileId)
            }
            picksBackend = agent
        }
        val key = "$serverId@${projectId.orEmpty()}:$agent:${effectiveSettings?.defaultsFor(agent)}:${if (agent == "cursor") effectiveSettings?.defaultModel else null}"
        if (!force && loadedKey == key) return
        loadedKey = key
        val version = ++requestVersion
        val fetch = ++providerFetch
        var requestedBackend = agent
        if (force) {
            loadedConfigs.clear()
            providerCatalogsLoaded = false
        }
        val cached = loadedConfigs[cacheKey(key)]
        if (cached != null) apply(cached, effectiveSettings, serverId, projectId)
        else if (loadedBackend != requestedBackend || loadedServerId != serverId) {
            knownProfiles = emptyList()
            providerCatalogs = emptyList()
            providerCatalogsLoaded = false
            catalog = emptyList()
            catalogLoading = true
        } else if (loadedProjectId != projectId) {
            providerCatalogs = emptyList()
            providerCatalogsLoaded = false
        }
        scope.launch {
            if (version != requestVersion) return@launch
            if (cached == null) catalogLoading = true
            catalogError = null
            providerCatalogsLoading = false
            try {
                var resolvedSettings = effectiveSettings
                val choices = if (serverId.isNotEmpty()) {
                    val existing = remoteBackends[serverId]
                    if (existing == null || force) {
                        val fetchedBackends = targetApi.backends().filter { !membersOnly || isStandingMemberBackend(it) }
                        val fetchedSettings = runCatching { targetApi.fetchServerSettings() }.getOrNull()
                        if (version != requestVersion) return@launch
                        remoteBackends[serverId] = fetchedBackends
                        if (fetchedSettings != null) {
                            remoteSettings[serverId] = fetchedSettings
                            resolvedSettings = fetchedSettings
                        }
                        if (!userChoseBackend) {
                            val saved = remoteHome?.get(serverId)?.takeIf { choice -> fetchedBackends.any { it.agent == choice.agent } }
                            val initial = saved ?: initialRemoteHomeChoice(fetchedBackends, resolvedSettings)
                            if (initial != null) {
                                requestedBackend = initial.agent
                                agent = requestedBackend
                                picksBackend = requestedBackend
                                if (initial.profileId != null) picks = picks.copy(profileId = initial.profileId)
                            }
                        }
                        fetchedBackends
                    } else existing
                } else {
                    if (localBackends.isEmpty() || force) {
                        try {
                            targetApi.backends().filter { !membersOnly || isStandingMemberBackend(it) }.also {
                                localBackends.clear()
                                localBackends.addAll(it)
                            }
                        } catch (cancellation: CancellationException) {
                            throw cancellation
                        } catch (_: Throwable) {
                            localBackends.toList()
                        }
                    } else localBackends.toList()
                }
                val keepSelected = membersOnly && requestedBackend == "traex"
                val entry = choices.firstOrNull { it.agent == requestedBackend } ?: choices.firstOrNull()?.takeUnless { keepSelected }
                if (entry == null) {
                    if (version != requestVersion) return@launch
                    backends = choices
                    catalog = emptyList()
                    capabilities = null
                    source = null
                    listed = null
                    this@HomeConfig.settings = resolvedSettings
                    loadedBackend = requestedBackend
                    loadedServerId = serverId
                    loadedProjectId = projectId
                    return@launch
                }
                if (entry.agent != requestedBackend) {
                    requestedBackend = entry.agent
                    agent = entry.agent
                    picksBackend = entry.agent
                }
                val defaults = resolvedSettings?.defaultsFor(requestedBackend)
                val requestedProfile = picks.requestedProfile(entry, defaults)
                val loaded = targetApi.agentCatalog(
                    agentId = requestedBackend,
                    profileId = requestedProfile,
                    projectId = projectId,
                    global = projectId == null,
                )
                if (version != requestVersion) return@launch
                backends = choices
                catalog = loaded.models
                capabilities = loaded.capabilities
                source = loaded
                listed = entry
                this@HomeConfig.settings = resolvedSettings
                settle()
                val profiles = entry.profiles
                knownProfiles = profiles
                if (profiles.size < 2) {
                    providerCatalogs = emptyList()
                    providerCatalogsLoaded = true
                } else {
                    val activeProfile = profiles.firstOrNull { it.id == profileId } ?: profiles.firstOrNull { it.isDefault == true }
                    val active = activeProfile?.let { ProviderCatalog(it, loaded.models, loaded.available, loaded.reason, null, loaded) }
                    if (includeSecondaryProviders) {
                        loadProviderCatalogs(targetApi, requestedBackend, projectId, profiles, active, version, fetch)
                        if (version == requestVersion && fetch == providerFetch) providerCatalogsLoaded = true
                    } else {
                        val sameScope = loadedBackend == requestedBackend && loadedServerId == serverId && loadedProjectId == projectId
                        val preserved = if (force || !sameScope) emptyList() else providerCatalogs.filter { prev ->
                            profiles.any { it.id == prev.profile.id } && prev.profile.id != activeProfile?.id
                        }
                        providerCatalogs = profiles.mapNotNull { profile ->
                            if (profile.id == activeProfile?.id) active else preserved.firstOrNull { it.profile.id == profile.id }
                        }
                        val secondaryCount = profiles.count { it.id != activeProfile?.id }
                        providerCatalogsLoaded = !force && sameScope && providerCatalogsLoaded && preserved.size == secondaryCount
                    }
                }
                if (version == requestVersion) {
                    loadedBackend = requestedBackend
                    loadedServerId = serverId
                    loadedProjectId = projectId
                    loadedConfigs[cacheKey(key)] = LoadedConfig(choices, loaded, entry, profiles, providerCatalogs, providerCatalogsLoaded)
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                if (version == requestVersion) {
                    catalogError = failure.message ?: catalogReadFailed
                    loadedKey = null
                }
            } finally {
                if (version == requestVersion) catalogLoading = false
            }
        }
    }

    /** Lazily loads secondary provider catalogs when the model picker opens; reuses cached results once loaded. */
    fun ensureProviderCatalogsLoaded(projectId: String?, serverId: String = activeServerId) {
        if (catalogLoading || catalogError != null || loadedKey == null || providerCatalogsLoaded || providerCatalogsLoading) return
        if (serverId != activeServerId) return
        val profiles = knownProfiles
        if (profiles.size < 2) {
            providerCatalogsLoaded = true
            return
        }
        val targetApi = serverApi(serverId) ?: return
        val backend = agent
        val version = requestVersion
        val fetch = ++providerFetch
        val loadedEntry = source
        val activeProfile = profiles.firstOrNull { it.id == profileId } ?: profiles.firstOrNull { it.isDefault == true }
        val active = if (activeProfile != null && loadedEntry != null) {
            ProviderCatalog(activeProfile, loadedEntry.models, loadedEntry.available, loadedEntry.reason, null, loadedEntry)
        } else null
        val cacheEntryKey = loadedKey?.let(::cacheKey)
        scope.launch {
            loadProviderCatalogs(targetApi, backend, projectId, profiles, active, version, fetch)
            if (version == requestVersion && fetch == providerFetch) {
                providerCatalogsLoaded = true
                if (cacheEntryKey != null) {
                    loadedConfigs[cacheEntryKey]?.let { existing ->
                        loadedConfigs[cacheEntryKey] = existing.copy(providerCatalogs = providerCatalogs, providerCatalogsLoaded = true)
                    }
                }
            }
        }
    }

    fun selectBackend(id: NativeBackendId, projectId: String?, settings: riffet.contracts.AppSettings?, serverId: String = activeServerId) =
        selectAgent(AgentIds.wire(id), projectId, settings, serverId)

    /** Starts the next conversation on [id], a built-in or a plugin's Agent. */
    fun selectAgent(id: String, projectId: String?, settings: riffet.contracts.AppSettings?, serverId: String = activeServerId) {
        if (id == agent && serverId == activeServerId) return
        userChoseBackend = true
        agent = id
        if (serverId.isNotEmpty()) {
            val savedProfile = remoteSettings[serverId]?.defaultsFor(id)?.profileId
            remoteHome?.set(serverId, id, savedProfile)
        }
        load(projectId, settings, serverId = serverId, includeSecondaryProviders = false)
    }

    private suspend fun loadProviderCatalogs(
        api: RiffetApi,
        backend: String,
        projectId: String?,
        profiles: List<NativeBackendProfile>,
        active: ProviderCatalog?,
        version: Long,
        fetch: Long,
    ) {
        providerCatalogsLoading = true
        val read = mutableMapOf<String, ProviderCatalog>()
        providerCatalogs.forEach { previous -> if (profiles.any { it.id == previous.profile.id }) read[previous.profile.id] = previous }
        if (active != null) read[active.profile.id] = active
        providerCatalogs = profiles.mapNotNull { read[it.id] }
        try {
            supervisorScope {
                profiles.filter { it.id != active?.profile?.id }.map { profile ->
                    async {
                        val catalog = readProviderCatalog(api, backend, projectId, profile, catalogReadFailed)
                        if (version == requestVersion && fetch == providerFetch) {
                            read[profile.id] = catalog
                            providerCatalogs = profiles.mapNotNull { read[it.id] }
                        }
                    }
                }.awaitAll()
            }
        } finally {
            if (version == requestVersion && fetch == providerFetch) providerCatalogsLoading = false
        }
    }
}

private suspend fun readProviderCatalog(
    api: RiffetApi,
    backend: String,
    projectId: String?,
    profile: NativeBackendProfile,
    readFailed: String,
): ProviderCatalog = try {
    val entry = api.agentCatalog(agentId = backend, profileId = profile.id, projectId = projectId, global = projectId == null)
    ProviderCatalog(profile, entry.models, entry.available, entry.reason, null, entry)
} catch (cancellation: CancellationException) {
    throw cancellation
} catch (failure: Throwable) {
    ProviderCatalog(profile, emptyList(), false, null, failure.message ?: readFailed)
}

/**
 * A settings write that saves [defaults] for [agent], keeping what every other Agent has saved: the server replaces
 * the map it is sent, and a plugin's entry travels in the sidecar map that the request layer folds back into it.
 */
internal fun withAgentDefaults(settings: riffet.contracts.AppSettings?, agent: String, defaults: riffet.contracts.NativeBackendDefaults): riffet.contracts.AppSettingsUpdate {
    val builtin = AgentIds.builtin(agent)
    val builtins = settings?.nativeBackendDefaults.orEmpty().let { if (builtin != null) it + (builtin to defaults) else it }
    val plugins = settings?.agentDefaults.orEmpty().let { if (builtin == null) it + (agent to defaults) else it }
    return riffet.contracts.AppSettingsUpdate(nativeBackendDefaults = builtins, agentDefaults = plugins.takeIf { it.isNotEmpty() })
}

/**
 * One chip per Agent [backends] offers, keyed by raw id: the catalog's name (the roster's for a plugin's Agent that
 * names none) and its mark, a plugin's icon included (plugin-clients.md §5.2).
 */
@Composable
internal fun agentChips(backends: List<NativeBackendCatalogEntry>, serverId: String = ""): List<ChipItem> {
    val colors = LocalRiffetColors.current
    val roster = riffet.ui.agents.LocalAgentRoster.current
    return backends.map { entry ->
        val id = entry.agent
        val icon = androidx.compose.runtime.key(id) { riffet.ui.agents.rememberAgentVector(id, serverId) }
        ChipItem(id, entry.label.ifBlank { roster.label(id) }, icon = icon,
            iconTint = colors.agentMarkTint(id) ?: colors.fg2.takeIf { AgentIds.builtin(id) == null }, enabled = entry.available)
    }
}
