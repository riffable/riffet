package riffet.i18n

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import riffet.contracts.SessionBlockage
import riffet.contracts.Run
import riffet.contracts.TextRef

/**
 * The language the shared layer words its text in: `zh-Hans` (the default) or `en`.
 *
 * Apple targets read it from the app bundle's preferred localization, so the macOS and iOS apps
 * follow their own language setting with no Swift wiring; Android keeps the process locale in
 * sync with its app-language preference (or the system when no preference is set).
 *
 * The getter asks the platform every time, so a language change is picked up by the next string
 * lookup instead of staying frozen at process start. [locale]'s setter only pins an override, which
 * is what tests use; production code never sets it.
 */
object L10n {
    private var pinnedLocale: String? = null
    private val localeChanges = MutableStateFlow(platformLocale())
    /** Invalidates derived presentation text without restarting a store or an in-flight action. */
    val changes: StateFlow<String> = localeChanges.asStateFlow()

    fun refreshLocale() {
        localeChanges.value = locale
    }

    var locale: String
        get() = pinnedLocale ?: platformLocale()
        set(value) {
            pinnedLocale = value
            // `core` carries its own catalog (it cannot depend on this module); keep it in step.
            // Its setter only records its own override, so this cannot recurse.
            riffet.core.UiText.locale = value
            refreshLocale()
        }

    /**
     * The display text [key] names in [UiText], with `{0}`, `{1}`, … filled from [args].
     *
     * A missing key returns the key itself, so a typo is visible in the interface instead of
     * silently falling back to another language.
     */
    fun uiText(key: String, vararg args: Any?): String {
        val pattern = (if (locale == "en") UiText.en else UiText.zhHans)[key] ?: return key
        if (args.isEmpty()) return pattern
        // Replacing through the pattern only keeps an argument that itself contains `{1}` intact.
        return UI_PLACEHOLDER.replace(pattern) { match ->
            args.getOrNull(match.groupValues[1].toInt())?.toString().orEmpty()
        }
    }

    fun blockageTitle(blockage: SessionBlockage): String {
        val key = when (blockage.reason) {
            "stop_waiting_for_cli" -> "stop.waiting"
            "stop_release_unconfirmed" -> "release.unconfirmed"
            "stop_held_by_terminal" -> "release.terminal"
            "send_waiting_for_terminal" -> "send.terminal"
            "config_pending", "send_waiting_for_config" -> when (blockage.context["cause"]?.content) {
                "applying" -> "config.applying"
                "next_launch" -> "config.nextLaunch"
                "next_turn" -> "config.nextTurn"
                "live_background_work" -> "config.background"
                "background_unknown" -> "config.unknownBackground"
                "foreground_busy" -> "config.foreground"
                "interaction" -> "config.interaction"
                "write_in_progress" -> "config.write"
                "starting" -> "config.starting"
                "surface_unknown" -> "config.surface"
                "composer_draft" -> "config.draft"
                "binding_changed" -> "config.binding"
                "profile_pending" -> "config.profile"
                else -> "config.pending"
            }
            else -> when (blockage.operation) {
                "stop" -> "stop.pending"
                "release_input" -> "release.waiting"
                "send" -> "send.pending"
                "reconfigure" -> "config.pending"
                else -> "unknown"
            }
        }
        return uiText("blockage." + key)
    }

    fun blockageActionTitle(kind: String): String? = when (kind) {
        "apply-config" -> uiText("blockage.action.apply")
        "discard-pending-config" -> uiText("blockage.action.keep")
        "restart-backend" -> uiText("blockage.action.restart")
        "end-runtime" -> uiText("blockage.action.end")
        "check-status" -> uiText("blockage.action.check")
        "return-after-terminal-exit" -> uiText("blockage.action.return")
        "open-terminal" -> openTerminalLabel()
        else -> null
    }

    fun blockageConfirmationTitle(kind: String): String = uiText(when (kind) {
        "apply-config" -> "blockage.confirm.apply"
        "restart-backend" -> "blockage.confirm.restart"
        else -> "blockage.confirm.end"
    })

    fun blockageConfirmation(kind: String): String? = when (kind) {
        "apply-config" -> uiText("blockage.impact.apply")
        "restart-backend" -> uiText("blockage.impact.restart")
        "end-runtime" -> uiText("blockage.impact.end")
        else -> null
    }

    fun blockageQueueLabel(): String = uiText("blockage.queue")

    fun requiredActionTitle(reason: String, target: String, agent: String): String? {
        if (target != "terminal" && target != "settings" && target != "provider" && target != "interaction") return null
        return when (reason) {
            "setup" -> uiText("requiredAction.setup", agent)
            "login" -> uiText("requiredAction.login", agent)
            "trust" -> uiText("requiredAction.trust")
            "configuration" -> uiText("requiredAction.configuration", agent)
            "terminal" -> uiText("badge.waitingTerminal")
            else -> null
        }
    }

    fun turnProgressTitle(kind: String?, agent: String?): String? = when (kind) {
        "awaiting_turn_end" -> if (agent.isNullOrBlank()) uiText("turn.awaitingEnd") else uiText("turn.awaitingAgent", agent)
        "retrying" -> uiText("turn.retrying")
        else -> null
    }

    fun requiredActionDetail(target: String, canOpen: Boolean, hasQueuedMessages: Boolean): String? = when {
        !canOpen && (target == "settings" || target == "provider") -> uiText("requiredAction.webSettings")
        !canOpen && target == "terminal" -> uiText("requiredAction.agentComputer")
        hasQueuedMessages -> uiText("requiredAction.queued")
        else -> null
    }

    fun openTerminalLabel(): String = uiText("requiredAction.openTerminal")

    fun requiredSettingsLabel(agentSettings: Boolean): String =
        uiText(if (agentSettings) "requiredAction.agentSettings" else "requiredAction.providerSettings")

    fun startupSyncLabel(): String = uiText("startup.check")

    fun startupNotice(text: String): String = if (text == "Agent startup is taking longer than usual.") uiText("startup.slow") else text

    /**
     * The text the server's error [code] names (`i18n/errors`, generated into [ErrorText]), filled
     * from [params]; null for a code without one. `{message}` in a text is [message].
     */
    fun errorText(code: String, params: Map<String, String> = emptyMap(), message: String = ""): String? {
        val pattern = (if (locale == "en") ErrorText.en else ErrorText.zhHans)[code] ?: return null
        return IcuMessage(pattern, params + ("message" to message), locale).render()
    }

    fun errorRecoveryTarget(code: String?): String? = code?.let(ErrorText.recoveryTarget::get)

    /**
     * What to show for a server error: the text [code] names, else [message] as the server sent it.
     * A message the server still words in Chinese predates the catalogs and is shown as it is, until
     * its domain moves to codes; the [params] it quotes do not count.
     */
    fun serverError(code: String?, params: Map<String, String>, message: String): String {
        val own = params.values.filter { it.isNotEmpty() }.fold(message) { text, value -> text.replace(value, "") }
        if (own.any { it in '㐀'..'䶿' || it in '一'..'鿿' || it in '豈'..'﫿' }) return message
        return code?.let { errorText(it, params, message) } ?: message
    }

    /**
     * A stored message beside its [ref] (`Run.error` and `errorRef`): the text [ref] names, else
     * [message] as stored. The server attached [ref] to this very message, so its text wins even where
     * [message] is Chinese.
     */
    fun storedText(ref: TextRef?, message: String): String =
        ref?.let { errorText(it.code, it.params.orEmpty().mapValues { param -> param.value.content }, message) } ?: message
}

/** The run's failure as shown: the text its `errorRef` names, else `error` as sent. */
fun Run.localizedError(): String? = error?.let { L10n.storedText(errorRef, it) }

/** `zh-Hans` or `en`, from the platform's current language setting; read on every access. */
internal expect fun platformLocale(): String

/** `{0}`, `{1}`, … in a UI text pattern. */
private val UI_PLACEHOLDER = Regex("""\{(\d+)\}""")

/**
 * The ICU subset `scripts/gen-i18n.ts` admits: `{name}`, `{name, select, …}` and
 * `{name, plural, …}` with `=N`, `one`, `other` and `#`. Apostrophes are plain text.
 */
private class IcuMessage(private val text: String, private val params: Map<String, String>, private val locale: String) {
    private var at = 0

    fun render(): String = StringBuilder().also { message(it, null) }.toString()

    /** Reads up to the `}` that closes the current branch; appends to [out] unless only skipping. */
    private fun message(out: StringBuilder?, number: String?) {
        while (at < text.length) {
            val char = text[at]
            when {
                char == '}' -> return
                char == '{' -> argument(out, number)
                else -> {
                    if (char == '#' && number != null) out?.append(number) else out?.append(char)
                    at++
                }
            }
        }
    }

    /** `{name}`, or `{name, kind, key {…} …}`; [at] is on the opening brace. */
    private fun argument(out: StringBuilder?, number: String?) {
        at++
        val name = word()
        if (text[at] == '}') {
            at++
            out?.append(params[name].orEmpty())
            return
        }
        at++ // ,
        val kind = word()
        at++ // ,
        val value = params[name].orEmpty()
        // Each branch's key and where its text starts; the one to show is known once all are read.
        val branches = mutableListOf<Pair<String, Int>>()
        while (true) {
            skipSpaces()
            if (text[at] == '}') break
            val key = word()
            at++ // {
            branches += key to at
            message(null, null)
            at++ // }
        }
        at++ // }
        if (out == null) return
        val category = if (locale == "en" && value.toDoubleOrNull() == 1.0) "one" else "other"
        val chosen = if (kind == "plural") {
            branches.find { it.first == "=$value" } ?: branches.find { it.first == category }
        } else {
            branches.find { it.first == value }
        } ?: branches.find { it.first == "other" } ?: return
        val resume = at
        at = chosen.second
        message(out, if (kind == "plural") value else number)
        at = resume
    }

    /** A name, keyword or branch key, with the spaces around it. */
    private fun word(): String {
        skipSpaces()
        val start = at
        while (at < text.length && (text[at].isLetterOrDigit() || text[at] == '_' || text[at] == '=')) at++
        val word = text.substring(start, at)
        skipSpaces()
        return word
    }

    private fun skipSpaces() {
        while (at < text.length && text[at].isWhitespace()) at++
    }
}
