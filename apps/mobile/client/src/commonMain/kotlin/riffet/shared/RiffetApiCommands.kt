package riffet.shared

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive

// RiffetApi endpoints — plugin commands (docs/design/plugin-system.md §4.3). The command ID is `<pluginId>/<name>`; a client lists the commands from `PluginDescriptor.declared` and runs one here.

/**
 * What a command did, by [kind]: `done` (with a [message] to show, BCP-47 tag -> text), `open` (a sidebar
 * [view], a [sessionId], a project-relative [path]; each optional, and [pluginPage] true when a client
 * that sent its capabilities cannot draw the named view and the server substitutes its plugin's page instead),
 * `task` (a [taskId] it started) or, for a command run on a message, `text` (Markdown to show under that
 * message, labelled by [title]). [outcome] turns this into something a screen switches on without
 * re-deriving these rules, and a [kind] this client does not know yet reads as `done`.
 */
@Serializable
data class PluginCommandResult(
    val kind: String,
    val message: Map<String, String>? = null,
    val view: String? = null,
    val sessionId: String? = null,
    val path: String? = null,
    val pluginPage: Boolean? = null,
    val taskId: String? = null,
    val text: String? = null,
    val title: Map<String, String>? = null,
)

/** [PluginCommandResult] normalised for a screen to switch on; see [PluginCommandResult.outcome]. */
sealed interface PluginCommandOutcome {
    data class Done(val message: String?) : PluginCommandOutcome
    data class OpenView(val view: String) : PluginCommandOutcome
    data class OpenSession(val sessionId: String) : PluginCommandOutcome
    data class OpenFile(val path: String) : PluginCommandOutcome
    /** The named view could not be drawn here; open [pluginId]'s own page instead. */
    data class OpenPluginPage(val pluginId: String) : PluginCommandOutcome
    data class OpenTask(val taskId: String) : PluginCommandOutcome
    data class Text(val text: String, val title: String?) : PluginCommandOutcome
}

/**
 * [kind] `open` with [PluginCommandResult.pluginPage] true (or a [view] this client cannot draw — there is no
 * way to tell that apart from here, so the caller that did send capabilities trusts the flag) opens
 * [pluginId]'s page; otherwise the first of [PluginCommandResult.sessionId], [PluginCommandResult.view],
 * [PluginCommandResult.path] that is present. `task` with no [PluginCommandResult.taskId], `text` with no
 * [PluginCommandResult.text], and any [kind] this build does not recognise, all read as [PluginCommandOutcome.Done]
 * with no message — the same as an explicit `done` that gave none.
 */
fun PluginCommandResult.outcome(pluginId: String, locale: String): PluginCommandOutcome = when (kind) {
    "open" -> when {
        pluginPage == true -> PluginCommandOutcome.OpenPluginPage(pluginId)
        sessionId != null -> PluginCommandOutcome.OpenSession(sessionId)
        view != null -> PluginCommandOutcome.OpenView(view)
        path != null -> PluginCommandOutcome.OpenFile(path)
        else -> PluginCommandOutcome.Done(null)
    }
    "task" -> taskId?.let(PluginCommandOutcome::OpenTask) ?: PluginCommandOutcome.Done(null)
    "text" -> text?.let { PluginCommandOutcome.Text(it, localizedPluginText(title, locale)) } ?: PluginCommandOutcome.Done(null)
    else -> PluginCommandOutcome.Done(localizedPluginText(message, locale))
}

/** The message a command of the `message` menu runs on: the answer's Markdown as the transcript shows it. */
@Serializable
data class PluginCommandMessage(val role: String, val text: String, val runId: String? = null)

/** What running a command came to: its [result], or the [confirmation] of a task it starts that the reader must approve first. */
class PluginCommandRun(val result: PluginCommandResult?, val confirmation: TaskConfirmation?)

@Serializable
internal data class PluginCommandBody(
    val requestId: String,
    val projectId: String? = null,
    val sessionId: String? = null,
    val args: Map<String, JsonElement> = emptyMap(),
    val confirm: String? = null,
    val message: PluginCommandMessage? = null,
    val locale: String? = null,
)

/**
 * The values of [params] as the server takes them: a field the reader filled in keeps that value (a
 * boolean as one), an empty one takes its default, and a field with neither is left out.
 */
internal fun commandArgs(values: Map<String, String>, params: List<TaskParamField>): Map<String, JsonElement> = buildMap {
    for (field in params) {
        val value = values[field.key]
        when {
            value.isNullOrEmpty() -> field.default?.let { put(field.key, it) }
            field.kind == "boolean" -> put(field.key, JsonPrimitive(value == "true"))
            else -> put(field.key, JsonPrimitive(value))
        }
    }
}

/**
 * Runs the command `<pluginId>/<name>`. A repeat with the same [requestId] returns the same result
 * without running it twice; [confirm] is the fingerprint of a [TaskConfirmation] the reader approved.
 * [values] are the reader's input by [TaskParamField.key], as text.
 */
@Throws(Exception::class)
suspend fun RiffetApi.runCommand(
    commandId: String,
    requestId: String,
    projectId: String?,
    sessionId: String?,
    values: Map<String, String>,
    params: List<TaskParamField>,
    confirm: String?,
    message: PluginCommandMessage? = null,
    locale: String? = null,
): PluginCommandRun = runCommand(commandId, requestId, projectId, sessionId, commandArgs(values, params), confirm, message, locale)

/**
 * [runCommand] for arguments that are already typed values rather than the reader's text — a declarative
 * list or detail item's own declared `args` (`DeclaredViewItem.args`), which need none of [commandArgs]'
 * defaulting or boolean coercion because they came off the wire already in their final shape.
 */
@Throws(Exception::class)
suspend fun RiffetApi.runCommand(
    commandId: String,
    requestId: String,
    projectId: String?,
    sessionId: String?,
    args: Map<String, JsonElement>,
    confirm: String?,
    message: PluginCommandMessage? = null,
    locale: String? = null,
): PluginCommandRun {
    val split = commandId.indexOf('/')
    require(split > 0 && split < commandId.length - 1) { "not a command id: $commandId" }
    val path = "/api/integrations/${commandId.substring(0, split).enc()}/commands/${commandId.substring(split + 1).enc()}"
    val body = PluginCommandBody(requestId, projectId, sessionId, args, confirm, message, locale)
    return try {
        PluginCommandRun(post(path, wireBody(body)).decode<PluginCommandResult>(), null)
    } catch (refused: RiffetHttpException) {
        PluginCommandRun(null, refused.taskConfirmation() ?: throw refused)
    }
}
