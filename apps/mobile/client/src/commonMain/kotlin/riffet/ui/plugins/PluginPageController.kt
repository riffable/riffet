package riffet.ui.plugins

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import riffet.i18n.L10n
import riffet.shared.ActionStep
import riffet.shared.PluginPage
import riffet.shared.PluginDescriptor
import riffet.shared.PluginPageItem
import riffet.shared.PluginPageResponse
import riffet.shared.PluginPageSection
import riffet.shared.PluginUpdate
import riffet.shared.pluginInventory
import riffet.shared.updatePlugin
import riffet.shared.PluginPageButton
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.shared.pollPluginFlow
import riffet.shared.readPluginPage
import riffet.shared.runPluginAction
import riffet.shared.runPluginPageButton
import riffet.shared.setPluginPageValue
import kotlin.time.Clock

/** Subpages a page may open within one another (docs/design/system/plugins.md §6.5). */
const val PLUGIN_PAGE_MAX_DEPTH = riffet.contracts.PLUGIN_PAGE_BUDGET_SUBPAGE_DEPTH

/** Where a sign-in style action (`runAction`) stands. */
enum class PluginFlowPhase {
    /** The server is starting the flow. */
    STARTING,

    /** [PluginFlowState.userCode] and [PluginFlowState.verificationUri] wait for the user; the controller is polling. */
    SHOW_CODE,

    /** [PluginFlowState.hint] (and perhaps a command) says what to do by hand. */
    HINT,

    /** [PluginFlowState.error] says why; [PluginFlowState.expired] when the code ran out. Offer a retry with [PluginPageController.runAction]. */
    FAILED,
}

data class PluginFlowState(
    val actionId: String,
    val phase: PluginFlowPhase = PluginFlowPhase.STARTING,
    val userCode: String? = null,
    val verificationUri: String? = null,
    /** The server renders this SVG as a QR of [verificationUri]. */
    val qrSvg: String? = null,
    val hint: String? = null,
    val command: String? = null,
    val error: String? = null,
    val expired: Boolean = false,
)

data class PluginPageState(
    val pluginId: String,
    /** The subpage shown, null at the page's root; [trail] holds the subpages opened from the root. */
    val path: String? = null,
    val trail: List<String> = emptyList(),
    /** Null until the first read of [path] answers. */
    val page: PluginPage? = null,
    /** The first read of [path] is in flight: draw a spinner. */
    val loading: Boolean = true,
    /** A change (set or button) is in flight: controls stay disabled and a second change is ignored. */
    val busy: Boolean = false,
    /** The server's error text, or an empty string when it gave none; null when the last read or change worked. */
    val error: String? = null,
    /** The plugin's word on what a button did. */
    val message: String? = null,
    val flow: PluginFlowState? = null,
    val usageInvalidation: riffet.contracts.AccountUsageInvalidation? = null,
) {
    val atRoot: Boolean get() = trail.isEmpty()
    val canOpenSubpage: Boolean get() = trail.size < PLUGIN_PAGE_MAX_DEPTH
}

/**
 * One plugin page on one server: reads it, saves one change at a time (each answered with the page read again),
 * walks subpages, re-reads while the page asks for it (`refreshMs`) and runs sign-in flows. [setVisible] false stops
 * the timed re-read; the page is read once more when it comes back. [root] is the path the page starts at when it is
 * not the plugin's own root; [kinds] adds to the capability header (usually empty). It lives as long as [scope], or,
 * when [PluginServer.pageController] built it over a scope of its own, until [close].
 */
class PluginPageController(
    private val api: RiffetApi,
    private val scope: CoroutineScope,
    val pluginId: String,
    private val root: String? = null,
    private val kinds: List<String> = emptyList(),
    private val now: () -> Long = { Clock.System.now().toEpochMilliseconds() },
    /** Set only by [PluginServer.pageController]'s no-scope overload; [close] cancels it. */
    private val ownedScope: CoroutineScope? = null,
    private val directory: PluginDirectoryStore? = null,
) {
    private val _state = MutableStateFlow(PluginPageState(pluginId, path = root))
    val state: StateFlow<PluginPageState> = _state.asStateFlow()

    private var seq = 0
    private var visible = true
    private var stale = false
    private var timer: Job? = null
    private var flowJob: Job? = null

    private val path: String? get() = _state.value.trail.lastOrNull() ?: root
    private val locale: String get() = L10n.locale

    // A field-only plugin has no /page provider. Render its public fields through the normal
    // editor, retaining the exact descriptor revision behind the displayed values for PATCH.
    private var plain: PluginDescriptor? = null

    private suspend fun read(at: String?, ticket: Int, refresh: Boolean): PluginPage {
        val known = directory?.plugin(pluginId)
        if (at == null && known != null && !known.hasPluginPage) {
            if (ticket == seq) plain = null
            return PluginPage()
        }
        if (at == null && known?.hasPlainSettings == true) {
            val plugin = if (refresh) api.pluginInventory().integrations.firstOrNull { it.id == pluginId } else known
            val source = plugin?.takeIf { it.enabled && it.hasPlainSettings }
            if (ticket == seq) plain = source
            return source?.settingsPage() ?: PluginPage()
        }
        val page = api.readPluginPage(pluginId, locale, at, kinds).page
        if (ticket == seq) plain = null
        return page
    }

    /** Reads the page at the current path, showing the spinner. */
    fun load() {
        timer?.cancel()
        val ticket = ++seq
        val at = path
        _state.update { it.copy(path = at, page = null, loading = true, error = null, message = null) }
        scope.launch {
            try {
                val page = read(at, ticket, refresh = false)
                if (ticket == seq) {
                    _state.update { it.copy(page = page, loading = false, error = null) }
                    scheduleRefresh(page)
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                if (ticket == seq) _state.update { it.copy(loading = false, error = failure.pluginMessage() ?: "") }
            }
        }
    }

    /** Reads again in place, keeping what is shown; an answer that arrives during a change is dropped. */
    fun refresh() {
        if (_state.value.busy || _state.value.loading) return
        val ticket = ++seq
        val at = path
        scope.launch {
            try {
                val page = read(at, ticket, refresh = true)
                if (ticket == seq && !_state.value.busy) {
                    _state.update { it.copy(page = page, error = null) }
                    scheduleRefresh(page)
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                if (ticket == seq) _state.update { it.copy(error = failure.pluginMessage() ?: "") }
            }
        }
    }

    /** The page is on screen or not; off screen it does not re-read by itself. */
    fun setVisible(value: Boolean) {
        if (visible == value) return
        visible = value
        if (!value) {
            timer?.cancel()
        } else if (_state.value.page != null) {
            refresh()
        }
    }

    private fun scheduleRefresh(page: PluginPage) {
        timer?.cancel()
        val wait = page.refreshMs?.takeIf { it > 0 } ?: return
        timer = scope.launch {
            delay(wait.toLong())
            if (visible) refresh()
        }
    }

    /** Opens the subpage [subpath] of a `link` item; ignored past [PLUGIN_PAGE_MAX_DEPTH]. */
    fun openSubpage(subpath: String) {
        val current = _state.value
        if (!current.canOpenSubpage || current.busy) return
        _state.update { it.copy(trail = it.trail + subpath) }
        load()
    }

    /** Back one subpage; false at the root, where the caller closes the screen itself. */
    fun back(): Boolean {
        if (_state.value.trail.isEmpty()) return false
        _state.update { it.copy(trail = it.trail.dropLast(1)) }
        load()
        return true
    }

    fun setText(key: String, value: String?) = set(key, value?.let(::JsonPrimitive))

    fun setToggle(key: String, on: Boolean) = set(key, JsonPrimitive(on))

    fun setList(key: String, values: List<String>) = set(key, JsonArray(values.map(::JsonPrimitive)))

    /** Saves any item's value; null clears it. A second change while one is in flight is ignored. */
    fun set(key: String, value: JsonElement?) { submit(key, value) }

    /** Editors that dismiss on success wait for this particular save, independent of toast consumption. */
    @Throws(Exception::class)
    suspend fun saveText(key: String, value: String?): Boolean = submit(key, value?.let(::JsonPrimitive))?.await() == true

    @Throws(Exception::class)
    suspend fun saveList(key: String, values: List<String>): Boolean = submit(key, JsonArray(values.map(::JsonPrimitive)))?.await() == true

    private fun submit(key: String, value: JsonElement?) = change { at ->
        val source = plain
        if (source == null) api.setPluginPageValue(pluginId, locale, at, key, value, kinds)
        else {
            require(source.settings.any { it.key == key && it.kind in listOf("text", "secret") })
            val patch = PluginUpdate(settings = mapOf(key to (value as? JsonPrimitive)?.content), configRevision = source.configRevision)
            val saved = api.updatePlugin(pluginId, patch)
            plain = saved
            directory?.refresh()
            PluginPageResponse(page = saved.settingsPage())
        }
    }

    /**
     * Presses a button. A button with [PluginPageButton.confirm] must be confirmed by the screen first; this sends
     * [PluginPageButton.action] and [PluginPageButton.item] as they are.
     */
    fun press(button: PluginPageButton) {
        if (_state.value.page?.offers(button) != true) {
            _state.update { it.copy(error = "") }
            return
        }
        change { at -> api.runPluginPageButton(pluginId, locale, at, button.action, button.item, kinds) }
    }

    fun consumeMessage() {
        _state.update { it.copy(message = null, error = null) }
    }

    fun consumeUsageInvalidation() {
        _state.update { it.copy(usageInvalidation = null) }
    }

    private fun change(send: suspend (String?) -> PluginPageResponse): kotlinx.coroutines.Deferred<Boolean>? {
        if (_state.value.busy || _state.value.loading) return null
        val ticket = ++seq
        val at = path
        timer?.cancel()
        _state.update { it.copy(busy = true, error = null, message = null) }
        return scope.async {
            try {
                val answer = send(at)
                if (ticket == seq) {
                    _state.update { it.copy(page = answer.page, message = answer.message, usageInvalidation = answer.usageInvalidation) }
                    scheduleRefresh(answer.page)
                }
                ticket == seq
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                if (ticket == seq) _state.update { it.copy(error = failure.pluginMessage() ?: "") }
                false
            } finally {
                _state.update { it.copy(busy = false) }
            }
        }
    }

    /* ------------------------------------------------------------------------------------- */
    /* Actions with a flow (device-code sign-in)                                              */
    /* ------------------------------------------------------------------------------------- */

    /**
     * Runs the plugin action [actionId] (`POST .../actions/:action`). A sign-in answers a code to show, which this
     * then polls (`.../flows/:flowId/poll`) at the server's interval, widened on `slow_down`, until it is done,
     * fails or expires. When it finishes the page is read again. Starting another action cancels the current one.
     */
    fun runAction(actionId: String) {
        flowJob?.cancel()
        _state.update { it.copy(flow = PluginFlowState(actionId)) }
        flowJob = scope.launch {
            try {
                apply(actionId, api.runPluginAction(pluginId, actionId))
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                setFlow(PluginFlowState(actionId, PluginFlowPhase.FAILED, error = failure.pluginMessage() ?: ""))
            }
        }
    }

    /** Closes the flow dialog and stops polling; the server's flow expires on its own. */
    fun cancelFlow() {
        flowJob?.cancel()
        flowJob = null
        _state.update { it.copy(flow = null) }
    }

    private suspend fun apply(actionId: String, step: ActionStep) {
        when (step) {
            ActionStep.Done -> {
                _state.update { it.copy(flow = null) }
                directory?.refresh()
                if (directory?.plugin(pluginId)?.hasPluginPage != false) refresh()
            }
            is ActionStep.ShowCode -> {
                setFlow(PluginFlowState(actionId, PluginFlowPhase.SHOW_CODE, userCode = step.userCode, verificationUri = step.verificationUri, qrSvg = step.qrSvg))
                poll(actionId, step)
            }
            is ActionStep.Hint -> setFlow(PluginFlowState(actionId, PluginFlowPhase.HINT, hint = step.text, command = step.command))
            is ActionStep.Failed -> setFlow(PluginFlowState(actionId, PluginFlowPhase.FAILED, error = step.message))
            // Pending and slow_down only mean something while polling; an unknown step has nothing to draw.
            ActionStep.Pending, ActionStep.SlowDown, is ActionStep.Unknown -> _state.update { it.copy(flow = null) }
        }
    }

    private suspend fun poll(actionId: String, code: ActionStep.ShowCode) {
        var interval = maxOf(1_000L, code.intervalMs)
        while (true) {
            // The last wait ends at the deadline, so an expired code is reported when it expires.
            val untilExpiry = code.expiresAt - now()
            if (untilExpiry <= 0) return setFlow(PluginFlowState(actionId, PluginFlowPhase.FAILED, expired = true))
            delay(minOf(interval, untilExpiry))
            if (now() >= code.expiresAt) return setFlow(PluginFlowState(actionId, PluginFlowPhase.FAILED, expired = true))
            val step = try {
                api.pollPluginFlow(pluginId, code.flowId)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                // The server forgot the flow: its code has expired.
                val gone = failure is RiffetHttpException && failure.code == "INTEGRATION_FLOW_NOT_FOUND"
                return setFlow(PluginFlowState(actionId, PluginFlowPhase.FAILED, error = failure.pluginMessage().takeIf { !gone } ?: "", expired = gone))
            }
            when (step) {
                ActionStep.SlowDown -> interval += 5_000
                ActionStep.Pending -> Unit
                else -> return apply(actionId, step)
            }
        }
    }

    private fun setFlow(flow: PluginFlowState) {
        _state.update { it.copy(flow = flow) }
    }

    /**
     * Ends this controller's own work: cancels the scope it owns (built by [PluginServer.pageController]'s
     * three-argument overload, for a host with no [CoroutineScope] of its own to hand in). A no-op for the
     * Compose variant, which shares a scope the caller still owns and cancels itself.
     */
    fun close() {
        ownedScope?.cancel()
    }
}

private fun PluginDescriptor.settingsPage(): PluginPage {
    val items = settings.mapNotNull { field ->
        when (field.kind) {
            "text" -> PluginPageItem("text", key = field.key, label = field.label, value = field.value)
            "secret" -> PluginPageItem("text", key = field.key, label = field.label, secret = true, set = field.set == true, secretHint = field.secretHint)
            else -> null
        }
    }
    return PluginPage(sections = listOf(PluginPageSection("settings", items = items)))
}
