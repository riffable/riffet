package riffet.shared

import riffet.contracts.AgentIds
import riffet.contracts.ExtensionToggles
import riffet.contracts.LoadedExtensions
import riffet.contracts.NativeBackendCapabilities
import riffet.contracts.NativeBackendId
import riffet.contracts.TOOL_PICKER_BUDGET_REMEMBERED_PROJECTS

/*
 * The MCP servers and Skills a conversation's agent is launched without (docs/EXTENSIONS.md, 按对话开关).
 * An entry is `mcp:<name>` or `skill:<name>`; the list is what is off, so empty means everything the
 * user installed is on. Riffet's own `riffet` MCP is never listed and never switched off.
 */
object ExtensionsOff {
    const val MCP_PREFIX = "mcp:"
    const val SKILL_PREFIX = "skill:"
    const val RULE_PREFIX = "rule:"
    private const val OWN_MCP = "riffet"

    fun mcp(name: String): String = MCP_PREFIX + name

    fun skill(name: String): String = SKILL_PREFIX + name

    fun rule(id: String): String = RULE_PREFIX + id

    /** [value] without repeats, unknown shapes, and the `riffet` MCP. */
    fun clean(value: List<String>?): List<String> = value.orEmpty().filter(::valid).distinct()

    private fun valid(item: String): Boolean = when {
        item.startsWith(MCP_PREFIX) -> item.length > MCP_PREFIX.length && item != mcp(OWN_MCP)
        item.startsWith(SKILL_PREFIX) -> item.length > SKILL_PREFIX.length
        item.startsWith(RULE_PREFIX) -> item.length > RULE_PREFIX.length
        else -> false
    }

    /** The names in [value] behind [prefix], in order. */
    fun names(value: List<String>?, prefix: String): List<String> =
        clean(value).filter { it.startsWith(prefix) }.map { it.substring(prefix.length) }

    /** [value] with [item] switched [on] (removed) or off (added). */
    fun toggled(value: List<String>?, item: String, on: Boolean): List<String> {
        val kept = clean(value).filter { it != item }
        return if (on) kept else clean(kept + item)
    }

    /** The kinds this backend can switch off, or null when it has none. */
    fun toggles(capabilities: NativeBackendCapabilities?): ExtensionToggles? =
        capabilities?.extensionToggles?.takeIf { it.mcp || it.skills }

    /** What the listing shows for one kind: the loaded names, then the switched-off ones the listing no longer has. */
    fun listed(loaded: List<String>, value: List<String>?, prefix: String): List<String> {
        val known = loaded.filter { prefix != MCP_PREFIX || it != OWN_MCP }.distinct()
        return known + names(value, prefix).filter { it !in known }
    }
}

/**
 * What a launch loads, kept in memory for the app session per backend, provider and project or member session; the
 * server caches it too, and a first read may take seconds. A different [RiffetApi] (another account
 * or server) starts empty.
 */
object LoadedExtensionsCache {
    private var owner: RiffetApi? = null
    private val entries = LinkedHashMap<String, LoadedExtensions>()

    private fun key(agentId: String, profileId: String?, projectId: String, sessionId: String?) =
        "$agentId|${profileId.orEmpty()}|$projectId|${sessionId.orEmpty()}"

    private fun forApi(api: RiffetApi) {
        if (owner !== api) {
            owner = api
            entries.clear()
        }
    }

    fun peek(api: RiffetApi, backendId: NativeBackendId, profileId: String?, projectId: String): LoadedExtensions? =
        peek(api, AgentIds.wire(backendId), profileId, projectId)

    /** [peek] for any Agent id, built-in or a plugin's. */
    fun peek(api: RiffetApi, agentId: String, profileId: String?, projectId: String, sessionId: String? = null): LoadedExtensions? {
        forApi(api)
        return entries[key(agentId, profileId, projectId, sessionId)]
    }

    @Throws(Exception::class)
    suspend fun load(api: RiffetApi, backendId: NativeBackendId, profileId: String?, projectId: String, force: Boolean): LoadedExtensions =
        load(api, AgentIds.wire(backendId), profileId, projectId, force)

    /** [load] for any Agent id. */
    @Throws(Exception::class)
    suspend fun load(api: RiffetApi, agentId: String, profileId: String?, projectId: String, force: Boolean, sessionId: String? = null): LoadedExtensions {
        forApi(api)
        val key = key(agentId, profileId, projectId, sessionId)
        if (!force) entries[key]?.let { return it }
        val loaded = api.loadedAgentExtensions(agentId, profileId, projectId, sessionId)
        if (owner === api) {
            entries[key] = loaded
            if (entries.size > TOOL_PICKER_BUDGET_REMEMBERED_PROJECTS) entries.remove(entries.keys.first())
        }
        return loaded
    }
}
