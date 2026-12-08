package riffet.ui.plugins

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import riffet.i18n.L10n
import riffet.shared.DeclaredViewField
import riffet.shared.DeclaredViewItem
import riffet.shared.PluginCommandOutcome
import riffet.shared.PluginCommandResult
import riffet.shared.PluginDescriptor
import riffet.shared.RiffetApi
import riffet.shared.TaskConfirmation
import riffet.shared.TaskParamField
import riffet.shared.ViewDeclaration
import riffet.shared.ViewRenderer
import riffet.shared.outcome
import riffet.shared.runCommand
import kotlin.random.Random

/**
 * Where a declarative command's result lands, matching `DeclarativeView.tsx` and `DeclarativePluginView.swift`:
 * a session or a view, a project-relative file, the plugin's own page, or a task to open and select. The caller
 * reads [DeclarativeViewController.target] once, after the run that set it, and [DeclarativeViewController.consumeTarget]s it.
 */
sealed interface DeclarativeViewTarget {
    data class Session(val sessionId: String) : DeclarativeViewTarget
    data class View(val viewId: String) : DeclarativeViewTarget
    data class File(val path: String) : DeclarativeViewTarget
    data class PluginPage(val pluginId: String) : DeclarativeViewTarget
    data class Task(val taskId: String) : DeclarativeViewTarget
}

/** A 409 `TASK_CONFIRM_REQUIRED` the reader must approve before [retry] (the same request, with that fingerprint) runs for real. */
class DeclarativeViewConfirmation(val confirmation: TaskConfirmation, internal val retry: (fingerprint: String) -> Unit)

data class DeclarativeViewState(
    /** Current field values by [DeclaredViewField.key], for the `form` renderer; untouched fields fall back to [DeclaredViewField.initialValue]. */
    val values: Map<String, String> = emptyMap(),
    val busy: Boolean = false,
    /** The plugin's own word on what the last command did (`done`/`text`), or an empty string for one that said nothing. Null once [DeclarativeViewController.consumeMessage]d. */
    val message: String? = null,
    val error: String? = null,
    val confirmation: DeclarativeViewConfirmation? = null,
)

/**
 * The state behind one declarative view — `ViewDeclaration.renderer` of kind `list`, `detail` or `form`
 * (docs/design/plugin-clients.md §5.1). `tasks` is the task board filtered to this provider and has its
 * own data layer already (`RiffetApiTasks.kt`), not this one; `page` opens the plugin's own page instead
 * of running a command and has no state of its own here. Mirrors `apps/web/src/plugins/DeclarativeView.tsx`
 * and `DeclarativePluginView.swift` so Compose and SwiftUI share one state machine: one change at a time,
 * answered by the server read again, with the same guard both references apply before sending anything —
 * a command must belong to [declaration]'s own plugin, which must be on and still declare it.
 */
class DeclarativeViewController(
    private val api: RiffetApi,
    private val scope: CoroutineScope,
    val declaration: ViewDeclaration,
    private val projectId: String?,
    private val sessionId: String?,
    /** The plugin list this server last read, for the guard every run applies. */
    private val plugins: () -> List<PluginDescriptor>,
    private val locale: () -> String = { L10n.locale },
) {
    val renderer: ViewRenderer? get() = declaration.renderer
    val pluginId: String = declaration.id.substringBefore('/', missingDelimiterValue = declaration.id)

    private val _state = MutableStateFlow(DeclarativeViewState(values = defaultValues()))
    val state: StateFlow<DeclarativeViewState> = _state.asStateFlow()

    /** Set by the last run that opened something; the caller reads it once and [consumeTarget]s it. */
    var target: DeclarativeViewTarget? = null
        private set

    private fun defaultValues(): Map<String, String> =
        renderer?.fields.orEmpty().associate { it.key to it.initialValue() }

    fun setValue(key: String, value: String) {
        _state.update { it.copy(values = it.values + (key to value)) }
    }

    /** Runs a `list` item's or a `detail` action's own declared command, with its own declared (already-typed) arguments. */
    fun runItem(item: DeclaredViewItem) {
        val commandId = item.command ?: return
        runLiteral(commandId, item.args, confirm = null)
    }

    /** Submits the `form`: every field's current value, or its default when untouched; a blank value is left out, as Web does. */
    fun submitForm() {
        val form = renderer?.takeIf { it.kind == "form" } ?: return
        val fields = form.fields
        val values = fields.associate { it.key to (_state.value.values[it.key] ?: it.initialValue()) }
        runForm(form.command, values, fields, confirm = null)
    }

    /** The reader approved the plan a 409 asked about: retries the exact same request with that fingerprint. */
    fun confirm() {
        val pending = _state.value.confirmation ?: return
        _state.update { it.copy(confirmation = null) }
        pending.retry(pending.confirmation.fingerprint)
    }

    fun dismissConfirmation() {
        _state.update { it.copy(confirmation = null) }
    }

    fun consumeMessage() {
        _state.update { it.copy(message = null, error = null) }
    }

    fun consumeTarget() {
        target = null
    }

    private fun runLiteral(commandId: String, args: Map<String, JsonElement>, confirm: String?) {
        run(commandId, confirm, retry = { fingerprint -> runLiteral(commandId, args, fingerprint) }) {
            api.runCommand(commandId, randomRequestId(), projectId, sessionId, args, confirm, locale = locale())
        }
    }

    private fun runForm(commandId: String, values: Map<String, String>, fields: List<DeclaredViewField>, confirm: String?) {
        val params = fields.map { it.asParam() }
        run(commandId, confirm, retry = { fingerprint -> runForm(commandId, values, fields, fingerprint) }) {
            api.runCommand(commandId, randomRequestId(), projectId, sessionId, values, params, confirm, locale = locale())
        }
    }

    /** The guard, the busy gate and the common outcome handling shared by [runLiteral] and [runForm]. */
    private fun run(commandId: String, confirm: String?, retry: (fingerprint: String) -> Unit, request: suspend () -> riffet.shared.PluginCommandRun) {
        if (!canRun(commandId) || _state.value.busy) return
        _state.update { it.copy(busy = true, message = null, error = null) }
        scope.launch {
            try {
                val run = request()
                val confirmation = run.confirmation
                if (confirmation != null) {
                    _state.update { it.copy(confirmation = DeclarativeViewConfirmation(confirmation, retry)) }
                } else {
                    applyResult(run.result)
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                _state.update { it.copy(error = failure.pluginMessage() ?: "") }
            } finally {
                _state.update { it.copy(busy = false) }
            }
        }
    }

    private fun applyResult(result: PluginCommandResult?) {
        when (val outcome = result?.outcome(pluginId, locale())) {
            null -> Unit
            is PluginCommandOutcome.Done -> _state.update { it.copy(message = outcome.message ?: "") }
            is PluginCommandOutcome.Text -> _state.update { it.copy(message = outcome.text) }
            is PluginCommandOutcome.OpenSession -> target = DeclarativeViewTarget.Session(outcome.sessionId)
            is PluginCommandOutcome.OpenView -> target = DeclarativeViewTarget.View(outcome.view)
            is PluginCommandOutcome.OpenFile -> target = DeclarativeViewTarget.File(outcome.path)
            is PluginCommandOutcome.OpenPluginPage -> target = DeclarativeViewTarget.PluginPage(outcome.pluginId)
            is PluginCommandOutcome.OpenTask -> target = DeclarativeViewTarget.Task(outcome.taskId)
        }
    }

    /** The guard both references apply: a command must belong to this view's own plugin, which must be on and still declare it. */
    private fun canRun(commandId: String): Boolean {
        val split = commandId.indexOf('/')
        if (split <= 0 || commandId.substring(0, split) != pluginId) return false
        val plugin = plugins().firstOrNull { it.id == pluginId && it.enabled } ?: return false
        return plugin.declared?.commands?.any { it.id == commandId } == true
    }

    private fun DeclaredViewField.asParam(): TaskParamField = TaskParamField(key = key, label = label, kind = kind, options = options, default = default, required = required)
}

private fun randomRequestId(): String = (1..16).map { "0123456789abcdef"[Random.nextInt(16)] }.joinToString("")
