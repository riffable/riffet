package riffet.shared

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import riffet.contracts.RiffetJson

/**
 * The groups of the plugin list, by where in Riffet a plugin shows up (docs/design/system/plugins.md §13), in the order
 * a plugin that shows up in several places is placed by. [BACKGROUND] holds the ones with no place of their own.
 * Mirrors `PLUGIN_GROUPS` of `packages/contracts/src/plugins.ts`; [wire] is its value there.
 */
enum class PluginGroup(val wire: String) {
    AGENTS("agents"),
    MODELS("models"),
    PAGES("pages"),
    PANELS("panels"),
    SESSIONS("sessions"),
    SHARE("share"),
    BOTS("bots"),
    APPEARANCE("appearance"),
    BACKGROUND("background"),
}

/** Each kind of declaration by the place it puts the plugin; null goes by its items' locations and menus (`located`). */
private val DECLARATION_GROUPS: Map<String, PluginGroup?> = mapOf(
    "agentBackends" to PluginGroup.AGENTS,
    "modelSources" to PluginGroup.MODELS,
    "views" to null,
    "commands" to null,
    "tasks" to PluginGroup.PANELS,
    // Dictation and the Agent's tools are both offered in a conversation's composer.
    "speechRecognizer" to PluginGroup.SESSIONS,
    "agentTools" to PluginGroup.SESSIONS,
    "sharePublisher" to PluginGroup.SHARE,
    "imChannels" to PluginGroup.BOTS,
    "appearance" to PluginGroup.APPEARANCE,
    "diagrams" to PluginGroup.SESSIONS,
    "avatarStyles" to PluginGroup.APPEARANCE,
    "actions" to PluginGroup.BACKGROUND,
    "queries" to PluginGroup.BACKGROUND,
    "assistantEvents" to PluginGroup.BACKGROUND,
    "assistantPack" to PluginGroup.BACKGROUND,
    "channels" to PluginGroup.BACKGROUND,
    "page" to PluginGroup.BACKGROUND,
    "mailProviders" to PluginGroup.PAGES,
    "codeHostingProviders" to PluginGroup.PAGES,
    "modelUses" to PluginGroup.BACKGROUND,
)

private val VIEW_LOCATION_GROUPS: Map<String, PluginGroup> = mapOf(
    "main" to PluginGroup.PAGES,
    "navigation" to PluginGroup.PAGES,
    "sidebar" to PluginGroup.PANELS,
    "panel" to PluginGroup.PANELS,
    "file" to PluginGroup.PANELS,
    "session-view" to PluginGroup.SESSIONS,
    "settings" to PluginGroup.BACKGROUND,
)

/** JavaScript truthiness for a declaration's value: an empty list, `null`, `false`, `0` and `""` place nothing. */
private fun JsonElement.present(): Boolean = when (this) {
    is JsonNull -> false
    is JsonArray -> isNotEmpty()
    is JsonObject -> true
    is JsonPrimitive -> if (isString) content.isNotEmpty() else booleanOrNull ?: (contentOrNull?.toDoubleOrNull()?.let { it != 0.0 } ?: true)
}

/**
 * The group of a plugin by its declarations, an installed plugin's `declared` or a manifest's `contributes`, as
 * `pluginGroupOf` in `packages/contracts/src/plugins.ts`; whatever does not parse places nothing.
 */
fun pluginGroupOf(declarations: JsonElement?): PluginGroup {
    val groups = HashSet<PluginGroup>()
    for ((key, value) in (declarations as? JsonObject).orEmpty()) {
        if (key !in DECLARATION_GROUPS || !value.present()) continue
        val group = DECLARATION_GROUPS[key]
        if (group != null) { groups += group; continue }
        for (item in (value as? JsonArray).orEmpty()) {
            val fields = item as? JsonObject ?: continue
            if (key == "views") (fields["locations"] as? JsonArray)?.forEach { location ->
                VIEW_LOCATION_GROUPS[(location as? JsonPrimitive)?.takeIf { it.isString }?.content]?.let { groups += it }
            }
            // A command in a menu sits on an answer or a selection; one without is in the command palette only.
            if (key == "commands" && ((fields["menus"] as? JsonArray)?.isNotEmpty() == true)) groups += PluginGroup.SESSIONS
        }
    }
    return PluginGroup.entries.firstOrNull { it in groups } ?: PluginGroup.BACKGROUND
}

/** [pluginGroupOf] over the decoded declarations; a kind this client does not model in detail is kept as raw JSON for it. */
fun pluginGroupOf(declarations: PluginDeclarations?): PluginGroup =
    pluginGroupOf(declarations?.let { RiffetJson.instance.encodeToJsonElement(PluginDeclarations.serializer(), it) })

/**
 * The plugin's place in the plugin list (plugins.md §13): the server's [PluginDescriptor.group] when it sends one, else
 * [pluginGroupOf] over [PluginDescriptor.declared]. The latter is what this client was sent, without views and menus it
 * cannot show, so a plugin placed by those (a Web-only page) falls into a later group.
 */
val PluginDescriptor.placement: PluginGroup
    get() = group?.let { wire -> PluginGroup.entries.firstOrNull { it.wire == wire } } ?: pluginGroupOf(declared)

/** Older indexes only send contribution names. Use the same priority as the installed catalog. */
val PluginMarketEntry.placement: PluginGroup
    get() = PluginGroup.entries.firstOrNull { it.wire == group }
        ?: pluginGroupOf(JsonObject(contributes.associateWith { JsonPrimitive(true) }))
