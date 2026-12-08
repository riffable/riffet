package riffet.shared

import riffet.contracts.AgentIds
import riffet.contracts.AppSettingsUpdate
import riffet.contracts.NativeBackendDefaults

// The default Agent as a raw wire id (docs/design/plugin-clients.md §5.1). Reading is
// `AppSettings.defaultAgent` and `AppSettings.defaultsFor(agent)` in `:contracts`; these build the write.

/**
 * A settings PATCH that makes [agent] the one new conversations start on. A built-in id goes in the typed
 * field; a plugin's goes in the sidecar that [AgentWire] folds back onto the field the server reads, so
 * the caller never branches on [riffet.contracts.NativeBackendId].
 */
fun defaultAgentUpdate(agent: String): AppSettingsUpdate =
    AgentIds.builtin(agent)?.let { AppSettingsUpdate(defaultBackendId = it) } ?: AppSettingsUpdate(defaultAgentId = agent)

/** A settings PATCH that saves what new conversations of [agent] start with (provider, model, mode). */
fun agentDefaultsUpdate(agent: String, defaults: NativeBackendDefaults): AppSettingsUpdate =
    AgentIds.builtin(agent)?.let { AppSettingsUpdate(nativeBackendDefaults = mapOf(it to defaults)) }
        ?: AppSettingsUpdate(agentDefaults = mapOf(agent to defaults))
