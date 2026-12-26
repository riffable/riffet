package riffet.win

import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.map
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import riffet.contracts.NativeBackendCatalogEntry
import riffet.i18n.L10n
import riffet.shared.AppLog
import riffet.shared.RiffetApi
import riffet.shared.sessionCatalog
import riffet.ui.pickers.catalogParams
import riffet.ui.pickers.cleanLabel
import riffet.ui.pickers.listValues
import riffet.ui.pickers.optionLabel
import riffet.ui.pickers.pickedSelection
import riffet.ui.pickers.resolveModelSelection
import riffet.ui.pickers.selectionWithParam
import riffet.ui.state.OpenSessionState
import riffet.ui.state.SessionStore

private data class CatalogTarget(
    val id: String,
    val epoch: Int,
    val agent: String?,
    val profile: String?,
    val project: String,
)

private fun OpenSessionState.catalogTarget() = selected?.let {
    CatalogTarget(it.id, epoch, it.agent, it.backendProfileId, it.projectId)
}

internal data class ComposerSelection(val model: String?, val approval: String?, val canStop: Boolean?)

/** The catalog and its defaults belong to one visit to one provider on this store. */
internal suspend fun SessionStore.observeComposer(api: RiffetApi, emit: (String) -> Unit) {
    openSession.map { it.catalogTarget() }.distinctUntilChanged().collectLatest { target ->
        if (target == null) return@collectLatest
        val catalog = flow {
            emit(null)
            emit(api.forServer(serverOf(target.id)).sessionCatalog(target.id))
        }.catch { failure ->
            AppLog.log("win-host", "session catalog unavailable: ${failure::class.simpleName}")
        }
        val choices = openSession.map { opened ->
            val canStop = when {
                !opened.working || opened.sendState.interrupting -> false
                opened.canStopStartingRun -> true
                else -> opened.canStop
            }
            ComposerSelection(opened.selected?.model, opened.selected?.approval, canStop)
        }.distinctUntilChanged()
        combine(choices, catalog) { choice, entry ->
            choice.payload(api.baseUrl, target.id, entry).toString()
        }.distinctUntilChanged().collect { payload ->
            if (openSession.value.catalogTarget() == target) emit(payload)
        }
    }
}

internal fun ComposerSelection.payload(baseUrl: String, sessionId: String, entry: NativeBackendCatalogEntry?): JsonObject {
    val caps = entry?.capabilities
    val catalog = entry?.models?.takeIf { caps?.supportsModelSelection == true }.orEmpty()
    val current = model?.takeIf { it.isNotBlank() } ?: entry?.defaultModel.orEmpty()
    val selected = resolveModelSelection(catalog, current)
    val selectors = catalog.associate { item ->
        item.value to pickedSelection(catalog, item.value, current, remembered = null)
    }
    val permissions = caps?.permissions?.takeIf { caps.supportsPermissionSelection }.orEmpty()
    return buildJsonObject {
        put("baseUrl", baseUrl)
        put("sessionId", sessionId)
        put("canStop", canStop ?: (caps?.supportsInterrupt == true))
        put("modelId", selectors[selected.model].orEmpty())
        put("models", buildJsonArray {
            for (item in catalog) add(buildJsonObject {
                put("id", selectors.getValue(item.value))
                put("label", cleanLabel(item.name).ifBlank { item.value })
                put("family", caps?.label.orEmpty())
            })
        })
        put("parameters", buildJsonArray {
            for (param in catalogParams(catalog, selected.model, selected.params)) {
                // Each option is already a complete wire selector. Preserve all other option
                // values, including parameters encoded in a provider-native model variant.
                val options = listValues(param).associateBy { option ->
                    selectionWithParam(catalog, current, param.id, option.value)
                }
                if (options.size < 2) continue
                add(buildJsonObject {
                    put("id", param.id)
                    put("label", param.name)
                    put("value", selectionWithParam(catalog, current, param.id, param.value))
                    put("options", buildJsonArray {
                        for ((id, option) in options) add(buildJsonObject {
                            put("id", id)
                            put("label", optionLabel(param, option.value))
                        })
                    })
                })
            }
        })
        put("approval", approval?.takeIf { it.isNotBlank() } ?: caps?.defaultPermission.orEmpty())
        put("approvalModes", buildJsonArray {
            for (mode in permissions) add(buildJsonObject {
                put("id", mode.id)
                put("label", mode.label)
            })
        })
    }
}

/** SessionStore routes to the original peer and applies the returned Session before we reply. */
internal suspend fun SessionStore.configureSelected(sessionId: String, model: String?, approval: String?) =
    coroutineScope {
        val details = sessionDetails(sessionId, this)
        if (model != null) details.setModel(model) else details.setApproval(requireNotNull(approval))
        val result = details.state.first { !it.switching }
        check(result.error == null) { L10n.uiText("sessionDetail.updateError") }
    }
