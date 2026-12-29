package riffet.ios

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.launch
import riffet.contracts.DevicePushRegistration
import riffet.contracts.DevicePushRoute
import riffet.contracts.NativeInteraction
import riffet.contracts.NativeInteractionResponse
import riffet.contracts.NativeInteractionResultStatus
import riffet.contracts.Session
import riffet.i18n.L10n
import riffet.shared.NativeMessageInput
import riffet.shared.RiffetApi
import riffet.shared.RiffetConnection
import riffet.shared.RiffetHealth
import riffet.shared.health
import riffet.shared.nativeCurrentInteraction
import riffet.shared.nativeInteraction
import riffet.shared.nativeSend
import riffet.shared.serverOrigin
import riffet.shared.session
import riffet.ui.composer.newClientId
import riffet.ui.interaction.carriesSelection
import riffet.ui.interaction.sanitizeOtherText
import riffet.ui.state.SessionStore

/**
 * What one paired server answered to this device's report. [route] is null from a server without
 * push; [serverId] (or, from an older server, [instanceId]) is the `server` its pushes name.
 */
class PushReport(val route: DevicePushRoute?, val serverId: String?, val instanceId: String?)

/**
 * Background push on the iPhone (docs/IOS.md): this device's APNs addresses, reported to each paired
 * server, and notification actions answered on the server that sent them. Each call opens a
 * short-lived connection to that server, so neither one switches the server that is open.
 */
class IOSPush(private val host: IOSHost) {

    /** `PUT /api/devices/me` on [origin]; [clearPush] sends `push: null`. Null when [origin] is not paired. */
    @Throws(Exception::class)
    suspend fun report(origin: String, appVersion: String, installationId: String, push: DevicePushRegistration?, clearPush: Boolean): PushReport? =
        withServer(origin) { api ->
            val device = host.appearance.report(api, appVersion, installationId, push, clearPush)
            val health = pushHealth { api }
            PushReport(device.push, health?.serverId, health?.instanceId)
        }

    /** Look up a notification's sender through saved pairings without switching the open server. */
    @Throws(Exception::class)
    suspend fun findOrigin(serverId: String, allowInstanceId: Boolean): String? = withConnection { connection ->
        val paired = connection.pairedServers()
        channelFlow {
            for (server in paired) launch {
                val health = pushHealth { connection.pairedApi(server.origin) } ?: return@launch
                if (health.serverId == serverId || allowInstanceId && health.instanceId == serverId) send(server.origin)
            }
        }.firstOrNull()
    }

    /**
     * A notification button's answer, as the push's `answers` spell it: [action] with [selectedIds],
     * and [text] as the 'Other' answer when the button is a text field. True once the server took
     * it; false when the dialog is no longer the one the notification showed or the result is unknown.
     */
    @Throws(Exception::class)
    suspend fun respond(origin: String, targetServer: String?, sessionId: String, interactionId: String, revision: String, action: String, selectedIds: List<String>?, text: String?): Boolean {
        val store = if (targetServer == null) openStore(origin) else null
        val current = if (store != null) store.currentInteraction(sessionId)
            else withServer(origin) { it.forServer(targetServer).nativeCurrentInteraction(sessionId) }
        if (current == null || current.id != interactionId || current.revision != revision) return false
        val request = pushResponse(current, action, selectedIds, text) ?: return false
        val result = if (store != null && request.otherText == null) {
            store.respondFor(sessionId, request.interactionId, request.revision, request.action, request.selectedIds)
        } else {
            withServer(origin) { it.forServer(targetServer).nativeInteraction(sessionId, request) } ?: return false
        }
        if (openStore(origin) != null) host.poke()
        return result.status != NativeInteractionResultStatus.UNCERTAIN
    }

    /**
     * A finished conversation's reply field: the next message, as the conversation's own composer
     * sends it, against the [configRevision] the push carried.
     */
    @Throws(Exception::class)
    suspend fun reply(origin: String, targetServer: String?, sessionId: String, text: String, configRevision: Long?) {
        val prompt = text.trim()
        if (prompt.isEmpty()) return
        (if (targetServer == null) openStore(origin) else null)?.let { store ->
            store.replyFor(sessionId, prompt)
            host.poke()
            return
        }
        withServer(origin) { entry ->
            val api = entry.forServer(targetServer)
            val revision = configRevision
                ?: api.session(sessionId)?.configRevision
                ?: error(L10n.uiText("composer.error.sessionMissing"))
            api.nativeSend(sessionId, NativeMessageInput(commandId = newClientId(), text = prompt, expectedConfigRevision = revision))
        } ?: error(L10n.uiText("connection.pairingRemoved"))
    }

    /** Resolve a cold notification to its peer before navigation can consult the merged session list. */
    @Throws(Exception::class)
    suspend fun linkedSession(origin: String, targetServer: String, sessionId: String): Session? {
        val api = host.api?.takeIf { serverOrigin(it.baseUrl) == origin } ?: return null
        val session = api.forServer(targetServer).session(sessionId) ?: return null
        if (host.api !== api) return null
        api.locator.locateOne(session.id, targetServer)
        return session
    }

    private suspend fun pushHealth(api: suspend () -> RiffetApi?): RiffetHealth? =
        try { api()?.health() } catch (cancellation: CancellationException) { throw cancellation } catch (_: Exception) { null }

    private suspend fun <T> withServer(origin: String, block: suspend (RiffetApi) -> T): T? =
        withConnection { connection -> connection.pairedApi(origin)?.let { block(it) } }

    private suspend fun <T> withConnection(block: suspend (RiffetConnection) -> T): T {
        val connection = RiffetConnection(host.tokens, config = host.clientConfig)
        return try { block(connection) } finally { connection.close() }
    }

    /** The open store when it is [origin]'s, so the conversation on screen sees its own answer at once. */
    private fun openStore(origin: String): SessionStore? {
        val base = host.api?.baseUrl ?: return null
        return host.store.value?.takeIf { serverOrigin(base) == origin }
    }
}

/**
 * The request a notification button sends: the server's answer, when the dialog still has that
 * action. Typed text goes only to an action that carries a selection, of a dialog that takes it.
 */
internal fun pushResponse(interaction: NativeInteraction, action: String, selectedIds: List<String>?, text: String?): NativeInteractionResponse? {
    if (interaction.actions.none { it.id == action }) return null
    val base = NativeInteractionResponse(interactionId = interaction.id, revision = interaction.revision, requestId = newClientId(), action = action,
        selectedIds = selectedIds?.takeIf { it.isNotEmpty() })
    if (text == null) return base
    if (interaction.allowOther != true || !carriesSelection(interaction, action)) return null
    val other = sanitizeOtherText(text.trim()).takeIf { it.isNotBlank() } ?: return null
    return base.copy(otherText = other)
}
