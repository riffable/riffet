package riffet.shared

import riffet.contracts.AgentIds
import riffet.contracts.ModelInfo
import riffet.contracts.NativeBackendCapabilities
import riffet.contracts.NativeBackendCatalogEntry
import riffet.i18n.L10n

/** How an Agent's mark is drawn. */
enum class AgentIconKind {
    /** The generated mark of a built-in Agent, looked up by [AgentRosterEntry.id]. */
    BUILTIN,

    /** A plugin's declared `icon.svg`, read as paths with [RiffetApi.agentIconPaths] by [AgentRosterEntry.id]. */
    PLUGIN,

    /** Nothing declared: draw the generic Agent icon. */
    NONE,
}

/** One Agent a server offers (docs/design/plugin-clients.md §5.1). [id] is the raw wire id, built-in or a plugin's. */
data class AgentRosterEntry(
    val id: String,
    val label: String,
    val isPlugin: Boolean,
    val available: Boolean,
    val needsLogin: Boolean,
    val reason: String?,
    val models: List<ModelInfo>,
    val defaultModel: String?,
    val capabilities: NativeBackendCapabilities,
    val iconKind: AgentIconKind,
    /** The catalog entry itself, for callers that still read the typed fields. */
    val catalog: NativeBackendCatalogEntry,
)

/**
 * The Agents of one server: `/api/backends` in the server's order, with names and icons completed from
 * the plugins' declarations. Immutable; [AgentRosterStore] builds a new one when either input changes.
 *
 * Name order, as on Web and the Mac: the built-in name, the catalog label, the title the plugin declares
 * for the current language, the id's last segment capitalised. A declaration outlives its plugin being
 * off, so [label] and [iconKind] also answer for an Agent that [entries] no longer lists.
 */
class AgentRoster(
    private val catalog: List<NativeBackendCatalogEntry> = emptyList(),
    private val plugins: List<PluginDescriptor> = emptyList(),
    private val locale: String = L10n.locale,
) {
    private val declared: Map<String, AgentBackendDeclaration> =
        plugins.flatMap { it.declared?.agentBackends.orEmpty() }.associateBy { it.id }

    /** The Agents the server offers, in its order. */
    val entries: List<AgentRosterEntry> = catalog.map { entry ->
        val id = entry.agent
        AgentRosterEntry(
            id = id,
            label = labelOf(id, entry.label),
            isPlugin = AgentIds.isPlugin(id),
            available = entry.available,
            needsLogin = entry.needsLogin == true,
            reason = entry.reason,
            models = entry.models,
            defaultModel = entry.defaultModel,
            capabilities = entry.capabilities,
            iconKind = iconKindOf(id),
            catalog = entry,
        )
    }

    fun entry(id: String): AgentRosterEntry? = entries.firstOrNull { it.id == id }

    /** The name of any Agent id, listed or not. */
    fun label(id: String): String = labelOf(id, catalog.firstOrNull { it.agent == id }?.label)

    fun iconKind(id: String): AgentIconKind = iconKindOf(id)

    private fun labelOf(id: String, catalogLabel: String?): String =
        BUILTIN_LABELS[id]
            ?: catalogLabel?.takeIf { it.isNotBlank() }
            ?: localizedPluginText(declared[id]?.title, locale)
            ?: fallbackAgentName(id)

    private fun iconKindOf(id: String): AgentIconKind = when {
        AgentIds.builtin(id) != null -> AgentIconKind.BUILTIN
        declared[id]?.icon?.svg != null -> AgentIconKind.PLUGIN
        else -> AgentIconKind.NONE
    }

    override fun equals(other: Any?): Boolean =
        this === other || (other is AgentRoster && entries == other.entries && declared == other.declared && locale == other.locale)

    override fun hashCode(): Int {
        var result = entries.hashCode()
        result = 31 * result + declared.hashCode()
        result = 31 * result + locale.hashCode()
        return result
    }

    companion object {
        /** Built-in Agents whose long name differs from the catalog's label (the Mac's `builtinAgentNames`). */
        private val BUILTIN_LABELS = mapOf(
            "cursor" to "Cursor",
            "codex" to "Codex",
            "claude" to "Claude Code",
            "dsh" to "DeepSeek Harness",
            "droid" to "Droid",
            "traex" to "TRAE CLI",
            "pi" to "pi",
            "antigravity" to "Antigravity",
        )

        /** An id nothing describes: its last segment, capitalised. */
        fun fallbackAgentName(id: String): String {
            val last = id.substringAfterLast('.')
            return last.replaceFirstChar { it.uppercase() }.ifEmpty { id }
        }
    }
}
