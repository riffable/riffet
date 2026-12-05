package riffet.shared

import riffet.contracts.LinkedServerStatus
import riffet.contracts.ServerInfo
import riffet.contracts.TOOL_PICKER_BUDGET_REMEMBERED_PROJECTS
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json

/*
 * The tool groups a conversation's agent is launched with (docs/DEVICES.md §2, docs/AGENT-CALLS.md,
 * docs/SERVER-LINKS.md). Riffet's basic tools are always on, so a person picks which paired phones the
 * agent may control (`device:<id>`), which linked servers it may mount (`server:<id>`), which plugin
 * tools it gets (`<pluginId>/<name>`, the browser), and whether it may call other Agents or message
 * other conversations; anything else the server reports is not offered here.
 */
object ToolGroups {
    const val DEVICE_PREFIX = "device:"
    const val SERVER_PREFIX = "server:"
    const val AGENT_CALL_GROUP = "riffet.agents"
    const val SESSION_MESSAGE_GROUP = "riffet.sessions"

    fun deviceGroup(deviceId: String): String = DEVICE_PREFIX + deviceId
    fun serverGroup(serverId: String): String = SERVER_PREFIX + serverId

    /** The phone groups of [groups], in order and without repeats. */
    fun phones(groups: List<String>?): List<String> =
        groups.orEmpty().filter { it.startsWith(DEVICE_PREFIX) && it.length > DEVICE_PREFIX.length }.distinct()

    /** The linked-server groups of [groups], in order and without repeats. */
    fun servers(groups: List<String>?): List<String> =
        groups.orEmpty().filter { it.startsWith(SERVER_PREFIX) && it.length > SERVER_PREFIX.length }.distinct()

    /** Phones that can be offered: paired, reporting a platform, allowing control, and online. */
    fun controllable(devices: List<PublicDevice>): List<PublicDevice> = devices.filter { it.platform != null && it.allowControl && it.online }

    /** Whether [server] is online according to both its own state and the entry server's linked peer status. */
    fun isServerOnline(server: ServerInfo, linkedStatus: Map<String, LinkedServerStatus>): Boolean =
        server.online && linkedStatus[server.id] != LinkedServerStatus.OFFLINE

    /** Whether [server] is a linked peer this conversation may mount for remote command execution. */
    fun isServerUsable(server: ServerInfo, linkedStatus: Map<String, LinkedServerStatus>): Boolean =
        server.self != true && isServerOnline(server, linkedStatus) && server.compatible && server.outbound

    /** Linked peers that can currently be enabled. */
    fun availableServers(servers: List<ServerInfo>, linkedStatus: Map<String, LinkedServerStatus>): List<ServerInfo> =
        servers.filter { isServerUsable(it, linkedStatus) }

    /**
     * Linked peers to list in the picker: non-self peers that are online, compatible and allow outbound
     * control, plus any already selected in [value] so they can still be cleared.
     */
    fun linkableServers(
        servers: List<ServerInfo>,
        linkedStatus: Map<String, LinkedServerStatus>,
        value: List<String>,
    ): List<ServerInfo> {
        val selected = servers(value).toHashSet()
        return servers.filter { server ->
            server.self != true && (isServerUsable(server, linkedStatus) || serverGroup(server.id) in selected)
        }
    }

    /** A plugin's agent tools, `<pluginId>/<name>` (docs/BROWSER.md §2), such as the browser. */
    fun isPluginGroup(id: String): Boolean = PLUGIN_GROUP.matches(id)
    private val PLUGIN_GROUP = Regex("^[a-z0-9][a-z0-9-]*\\.[a-z0-9][a-z0-9.-]*/[a-z0-9][a-z0-9.-]*$")

    /** The phone, linked-server, plugin and agent-call groups of [groups], in order and without repeats. */
    fun picks(groups: List<String>?): List<String> =
        groups.orEmpty().filter {
            (it.startsWith(DEVICE_PREFIX) && it.length > DEVICE_PREFIX.length) ||
                (it.startsWith(SERVER_PREFIX) && it.length > SERVER_PREFIX.length) ||
                isPluginGroup(it) ||
                it == AGENT_CALL_GROUP ||
                it == SESSION_MESSAGE_GROUP
        }.distinct()

    /**
     * The tool groups of the plugins that are on, plus any [value] names whose plugin is off now, so the pick can be
     * switched off. [PluginToolGroup.title] is by BCP-47 tag, as declared.
     */
    fun pluginGroups(plugins: List<PluginDescriptor>, value: List<String>): List<PluginToolGroup> = plugins.flatMap { plugin ->
        plugin.declared?.agentTools.orEmpty().mapNotNull { group ->
            if (plugin.enabled || group.id in value) PluginToolGroup(group.id, group.title, plugin.enabled) else null
        }
    }

    /**
     * [value] with [group] switched [on] or off. A phone, linked server or plugin group that is gone is dropped
     * with the change, so the server never gets a group it would refuse; one that went offline or stopped
     * allowing control stays until switched off. Only an enabled option can be switched on.
     */
    fun toggled(
        value: List<String>,
        devices: List<PublicDevice>?,
        plugins: List<PluginToolGroup>?,
        group: String,
        on: Boolean,
        servers: List<ServerInfo> = emptyList(),
        linkedStatus: Map<String, LinkedServerStatus> = emptyMap(),
        agents: Boolean = false,
    ): List<String> {
        // Until the device or plugin list is read (null), existing picks of that kind are kept as they are.
        val paired = devices?.mapTo(HashSet()) { deviceGroup(it.id) }
        val listedPlugins = plugins?.mapTo(HashSet()) { it.id }
        val listedServers = linkableServers(servers, linkedStatus, value).mapTo(HashSet()) { serverGroup(it.id) }
        val kept = picks(value).filter {
            it != group && (
                it == AGENT_CALL_GROUP ||
                    it == SESSION_MESSAGE_GROUP ||
                    (it.startsWith(DEVICE_PREFIX) && (paired == null || it in paired)) ||
                    it in listedServers ||
                    (isPluginGroup(it) && (listedPlugins == null || it in listedPlugins))
                )
        }
        val usable = (agents && (group == AGENT_CALL_GROUP || group == SESSION_MESSAGE_GROUP)) ||
            devices?.let(::controllable).orEmpty().any { deviceGroup(it.id) == group } ||
            plugins.orEmpty().any { it.id == group && it.enabled } ||
            servers.any { isServerUsable(it, linkedStatus) && serverGroup(it.id) == group }
        return if (on && usable) kept + group else kept
    }

    /**
     * The last pick, as kept in the local preferences. `server:*` grants are left out: they are remembered per
     * project (see [decodeServers]), so another project's conversations do not inherit a machine.
     */
    fun decode(raw: String?): List<String> = picks(raw?.split(',')).filterNot { it.startsWith(SERVER_PREFIX) }

    fun encode(groups: List<String>): String? =
        picks(groups).filterNot { it.startsWith(SERVER_PREFIX) }.joinToString(",").ifEmpty { null }

    /** The scope of conversations without a project (the `task-workspace` system project). */
    const val PROJECTLESS_SCOPE = "(projectless)"

    private val serverPicksSerializer = MapSerializer(String.serializer(), ListSerializer(String.serializer()))

    private fun readServerPicks(raw: String?): Map<String, List<String>> =
        runCatching { Json.decodeFromString(serverPicksSerializer, raw ?: "{}") }.getOrDefault(emptyMap())

    /** The linked servers last picked in [scope] (a project id or [PROJECTLESS_SCOPE]), from the stored [raw] map. */
    fun decodeServers(raw: String?, scope: String?): List<String> =
        scope?.let { servers(readServerPicks(raw)[it]) }.orEmpty()

    /**
     * The stored map after [groups]' linked servers were picked in [scope]: that scope moves to the end, an empty pick
     * removes it, and the scopes picked longest ago are dropped beyond the cap. Null when nothing is left to keep.
     */
    fun encodeServers(raw: String?, scope: String, groups: List<String>): String? {
        val picks = readServerPicks(raw).filterKeys { it != scope }.toMutableMap()
        servers(groups).takeIf { it.isNotEmpty() }?.let { picks[scope] = it }
        val kept = picks.entries.toList().takeLast(TOOL_PICKER_BUDGET_REMEMBERED_PROJECTS).associate { it.key to it.value }
        return if (kept.isEmpty()) null else Json.encodeToString(serverPicksSerializer, kept)
    }
}

/** One plugin's agent tools as the picker lists them; [enabled] is false for a picked group whose plugin is off. */
data class PluginToolGroup(val id: String, val title: Map<String, String>, val enabled: Boolean) {
    /** The title in [language] (`zh`, `en`…), falling back to `zh-Hans`, `en`, then any. */
    fun label(language: String): String =
        title.entries.firstOrNull { it.key.substringBefore('-').equals(language, ignoreCase = true) }?.value
            ?: title["zh-Hans"] ?: title["en"] ?: title.values.firstOrNull() ?: id
}
