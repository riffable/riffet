package riffet.win

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import riffet.i18n.L10n
import riffet.shared.SessionUpdate
import riffet.shared.ToolGroups
import riffet.shared.plugins
import riffet.shared.sessionCatalog

private data class Option(val id: String, val title: String, val kind: String, val available: Boolean = true)

internal fun WinHost.composerTools(args: JsonObject): JsonElement = toolOptions(args, null)

internal fun WinHost.setComposerTool(args: JsonObject): JsonElement =
    toolOptions(args, args.getValue("toolId").jsonPrimitive.content)

/** Local device and plugin permissions never travel to a linked peer. Resolve the
 * catalog again on writes; the tools offered when the menu opened can go offline. */
private fun WinHost.toolOptions(args: JsonObject, change: String?): JsonElement {
    val id = args["sessionId"]?.jsonPrimitive?.contentOrNull
    return storeCommand(args["baseUrl"]?.jsonPrimitive?.contentOrNull, id) { store, api ->
        val opened = store.openSession.value
        val session = if (id != null) requireNotNull(opened.selected) else null
        val peer = store.serverOf(id ?: args["projectId"]?.jsonPrimitive?.contentOrNull)
        val target = api.forServer(peer)
        val catalog = if (id != null) target.sessionCatalog(id) else {
            val projectId = args["projectId"]?.jsonPrimitive?.contentOrNull
            val picks = store.creationOptions(projectId, args)
            store.creationCatalog(api, picks).catalog
        }
        val supports = catalog.capabilities.supportsRiffetTools == true
        val local = peer == null && supports
        val agents = supports && session?.origin?.kind !in listOf("call", "room")
        val groups = session?.toolGroups.orEmpty()
        val devices = if (local) api.devices() else emptyList()
        val plugins = if (local) ToolGroups.pluginGroups(api.plugins(), groups) else emptyList()
        val list = this.store.value?.list?.value ?: store.list.value
        val servers = if (local) list.servers else emptyList()
        val options = buildList {
            if (agents) {
                add(Option(ToolGroups.AGENT_CALL_GROUP, "调用其他 Agent", "agent"))
                add(Option(ToolGroups.SESSION_MESSAGE_GROUP, "发送会话消息", "agent"))
            }
            for (device in devices) {
                val key = ToolGroups.deviceGroup(device.id)
                val available = device.platform != null && device.allowControl && device.online
                if (available || key in groups) add(Option(key, device.name, "device", available))
            }
            for (server in ToolGroups.linkableServers(servers, list.linkedStatus, groups)) {
                add(Option(ToolGroups.serverGroup(server.id), server.alias ?: server.name, "server",
                    ToolGroups.isServerUsable(server, list.linkedStatus)))
            }
            for (plugin in plugins) add(Option(plugin.id, plugin.label(L10n.locale.substringBefore('-')), "plugin", plugin.enabled))
        }
        if (change != null) {
            val enabled = args.getValue("enabled").jsonPrimitive.boolean
            val current = store.openSession.value
            check(id != null && store === sessionStore(id) && current.epoch == opened.epoch &&
                current.sessionId == id && current.selected?.toolGroups.orEmpty() == groups) {
                L10n.uiText("composer.error.sessionMissing")
            }
            check(options.any { it.id == change && (!enabled || it.available) }) { L10n.uiText("sessionDetail.updateError") }
            val next = ToolGroups.toggled(groups, devices, plugins, change, enabled, servers, list.linkedStatus, agents)
            // Preserve groups from newer versions that this client cannot edit.
            val retained = groups - ToolGroups.picks(groups).toSet()
            store.updateSession(id, SessionUpdate(toolGroups = retained + next))
        }
        buildJsonObject {
            put("groups", buildJsonArray { for (group in groups) add(group) })
            put("options", buildJsonArray {
                for (option in options) add(buildJsonObject {
                    put("id", option.id)
                    put("label", option.title)
                    put("kind", option.kind)
                    put("available", option.available)
                })
            })
        }
    }
}
