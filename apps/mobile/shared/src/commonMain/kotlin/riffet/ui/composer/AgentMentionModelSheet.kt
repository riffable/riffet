package riffet.ui.composer

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import org.jetbrains.compose.resources.stringResource
import riffet.contracts.AgentMention
import riffet.contracts.ModelInfo
import riffet.contracts.NativeBackendCatalogEntry
import riffet.contracts.RiffetJson
import riffet.shared.AppPreferences
import riffet.shared.RiffetApi
import riffet.shared.agentCatalog
import riffet.shared.agentUsage
import riffet.shared.createAppPreferences
import riffet.ui.pickers.ModelPickerGroup
import riffet.ui.pickers.ModelPickerSheet
import riffet_mobile.shared.generated.resources.Res
import riffet_mobile.shared.generated.resources.composer_mention_model_auto

@Serializable
internal data class RememberedAgentMentionModel(
    val backendProfileId: String? = null,
    val model: String? = null,
)

/**
 * Remembers the last provider & model picked on an `@Agent` mention per `(serverId, backendId)`,
 * mirroring Web's `readRememberedAgentMentionModel` / `rememberAgentMentionModel` and macOS's
 * `RememberedAgentMentionStore`.
 */
internal object RememberedAgentMentionStore {
    private const val KEY = "riffet.agentMentionModel.v1"
    private const val CAP = 32

    private fun entryKey(serverId: String?, backendId: String): String = "${serverId ?: "local"}:$backendId"

    private fun readMap(prefs: AppPreferences): MutableMap<String, RememberedAgentMentionModel> {
        val raw = prefs.string(KEY) ?: return LinkedHashMap()
        return runCatching {
            LinkedHashMap(RiffetJson.instance.decodeFromString<Map<String, RememberedAgentMentionModel>>(raw))
        }.getOrDefault(LinkedHashMap())
    }

    fun read(
        prefs: AppPreferences,
        serverId: String?,
        backendId: String,
    ): RememberedAgentMentionModel? {
        val saved = readMap(prefs)[entryKey(serverId, backendId)] ?: return null
        val profile = saved.backendProfileId?.trim()?.takeIf { it.isNotEmpty() }
        val model = saved.model?.trim()?.takeIf { it.isNotEmpty() }
        if (profile == null && model == null) return null
        return RememberedAgentMentionModel(profile, model)
    }

    fun save(
        prefs: AppPreferences,
        serverId: String?,
        backendId: String,
        choice: RememberedAgentMentionModel,
    ) {
        val map = readMap(prefs)
        val key = entryKey(serverId, backendId)
        map.remove(key)
        val profile = choice.backendProfileId?.trim()?.takeIf { it.isNotEmpty() }
        val model = choice.model?.trim()?.takeIf { it.isNotEmpty() }
        if (profile != null || model != null) {
            map[key] = RememberedAgentMentionModel(profile, model)
        }
        while (map.size > CAP) {
            val oldest = map.keys.firstOrNull() ?: break
            map.remove(oldest)
        }
        prefs.setString(KEY, if (map.isEmpty()) null else RiffetJson.instance.encodeToString(map))
    }
}

/**
 * Model & parameter picker sheet for one inline `@Agent` mention, reusing [ModelPickerSheet] with
 * an "自动" (Auto) top choice that hands model selection back to the caller.
 */
@Composable
internal fun AgentMentionModelSheet(
    mention: AgentMention,
    api: RiffetApi,
    projectId: String?,
    serverId: String?,
    onSelect: (AgentMention) -> Unit,
    onDismiss: () -> Unit,
) {
    val autoLabel = stringResource(Res.string.composer_mention_model_auto)
    val prefs = remember { createAppPreferences() }
    var reload by remember(mention.backendId) { mutableIntStateOf(0) }
    var baseEntry by remember(mention.backendId, projectId) { mutableStateOf<NativeBackendCatalogEntry?>(null) }
    var loading by remember(mention.backendId, projectId) { mutableStateOf(true) }
    var error by remember(mention.backendId, projectId) { mutableStateOf<String?>(null) }
    var profileCatalogs by remember(mention.backendId, projectId) { mutableStateOf<Map<String, NativeBackendCatalogEntry>>(emptyMap()) }
    var profileErrors by remember(mention.backendId, projectId) { mutableStateOf<Map<String, String>>(emptyMap()) }
    var activeProfileId by remember(mention.backendId, mention.backendProfileId) { mutableStateOf(mention.backendProfileId) }

    val autoModel = remember(autoLabel) { ModelInfo(value = "", name = autoLabel, configOptions = emptyList()) }

    LaunchedEffect(api, mention.backendId, projectId, activeProfileId, reload) {
        loading = baseEntry == null
        error = null
        try {
            val entry = api.agentCatalog(mention.backendId, profileId = activeProfileId, projectId = projectId)
            baseEntry = entry
            val resolvedProfile = activeProfileId
                ?: entry.profiles.firstOrNull { it.isDefault == true }?.id
                ?: entry.profiles.firstOrNull()?.id
            if (resolvedProfile != null) {
                profileCatalogs = profileCatalogs + (resolvedProfile to entry)
                if (activeProfileId == null) activeProfileId = resolvedProfile
            }
            // Also load sibling profiles when the Agent has more than one provider.
            if (entry.profiles.size > 1) {
                for (profile in entry.profiles) {
                    if (profile.id == resolvedProfile || profile.id in profileCatalogs) continue
                    try {
                        val sibling = api.agentCatalog(mention.backendId, profileId = profile.id, projectId = projectId)
                        profileCatalogs = profileCatalogs + (profile.id to sibling)
                        profileErrors = profileErrors - profile.id
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (failure: Throwable) {
                        profileErrors = profileErrors + (profile.id to (failure.message ?: ""))
                    }
                }
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Throwable) {
            error = failure.message ?: ""
        } finally {
            loading = false
        }
    }

    val profiles = baseEntry?.profiles.orEmpty()
    val currentProfile = activeProfileId
        ?: profiles.firstOrNull { it.isDefault == true }?.id
        ?: profiles.firstOrNull()?.id
    val activeCatalogEntry = currentProfile?.let { profileCatalogs[it] } ?: baseEntry
    val catalog = remember(activeCatalogEntry, autoModel) {
        val listed = activeCatalogEntry?.models.orEmpty()
        if (listed.isEmpty()) emptyList() else listOf(autoModel) + listed
    }
    val groups = remember(profiles, profileCatalogs, profileErrors, autoModel) {
        if (profiles.size <= 1) emptyList() else profiles.map { profile ->
            val loaded = profileCatalogs[profile.id]
            val err = profileErrors[profile.id]
            ModelPickerGroup(
                profileId = profile.id,
                name = profile.name,
                models = loaded?.models?.let { listOf(autoModel) + it }.orEmpty(),
                available = loaded?.available != false,
                unavailableReason = loaded?.reason,
                error = err,
                loading = loaded == null && err == null,
            )
        }
    }

    fun commit(profileId: String?, selection: String) {
        val chosenModel = selection.trim().takeIf { it.isNotEmpty() }
        val chosenProfile = if (chosenModel == null) null else profileId
        RememberedAgentMentionStore.save(
            prefs,
            serverId = serverId,
            backendId = mention.backendId,
            choice = RememberedAgentMentionModel(chosenProfile, chosenModel),
        )
        onSelect(
            mention.copy(
                backendProfileId = chosenProfile,
                model = chosenModel,
            ),
        )
    }

    ModelPickerSheet(
        catalog = catalog,
        catalogLoading = loading,
        catalogError = error,
        selection = mention.model.orEmpty(),
        disabledReason = null,
        onDismiss = onDismiss,
        onSelect = { selection -> commit(currentProfile, selection) },
        onParamChange = { selection -> commit(currentProfile, selection) },
        onRetryCatalog = { reload++ },
        loadUsage = { api.agentUsage(mention.backendId, projectId = projectId, profileId = currentProfile) },
        groups = groups,
        activeProfileId = currentProfile,
        usageScopeKey = "${api.baseUrl}|${serverId.orEmpty()}|mention|${mention.backendId}|${projectId.orEmpty()}|${currentProfile.orEmpty()}",
        onSelectChoice = { profileId, selection ->
            activeProfileId = profileId
            commit(profileId, selection)
        },
        onRetryGroup = { reload++ },
    )
}
