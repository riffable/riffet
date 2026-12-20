package riffet.ui.mail

import riffet.contracts.MailDraft
import riffet.contracts.MailFolder
import riffet.contracts.MailMessage
import riffet.contracts.MailProviderInfo
import riffet.i18n.L10n
import riffet.shared.PluginDescriptor
import riffet.shared.localizedPluginText
import kotlin.math.roundToInt

/** Whether this plugin declares one or more mail providers backed by `/api/mail`. */
internal val PluginDescriptor.hasMailProviders: Boolean
    get() = !declared?.mailProviders.isNullOrEmpty()

/** Localized title of the plugin's primary mail provider, falling back to the plugin title. */
internal val PluginDescriptor.mailProviderTitle: String
    get() {
        val raw = declared?.mailProviders?.firstOrNull()?.title
        return localizedPluginText(raw, L10n.locale)?.takeIf { it.isNotBlank() }
            ?: localizedPluginText(title, L10n.locale)?.takeIf { it.isNotBlank() }
            ?: name.ifBlank { id }
    }

/** Localized title of a [MailProviderInfo]. */
internal fun MailProviderInfo.shownTitle(): String =
    localizedPluginText(title, L10n.locale)?.takeIf { it.isNotBlank() } ?: id

/**
 * Splits a recipient input string on commas, semicolons, Chinese commas/semicolons,
 * or whitespace, preserving distinct non-empty tokens.
 */
internal fun parseRecipients(raw: String): List<String> =
    raw.split(',', ';', '，', '；', '\n', ' ')
        .map { it.trim() }
        .filter { it.isNotEmpty() }
        .distinct()

/** Compact human-readable byte size for email attachments. */
internal fun formatAttachmentSize(bytes: Long?): String {
    if (bytes == null || bytes < 0L) return ""
    return when {
        bytes < 1024L -> "$bytes B"
        bytes < 1024L * 1024L -> "${(bytes / 1024.0).roundToInt().coerceAtLeast(1)} KB"
        else -> {
            val mb = (bytes * 10.0 / (1024.0 * 1024.0)).roundToInt() / 10.0
            "$mb MB"
        }
    }
}

/** Prefixes a subject with `Re: ` or `Fwd: ` without duplicating an existing prefix. */
internal fun replySubject(original: String, prefix: String): String {
    val clean = original.trim()
    return if (clean.startsWith(prefix, ignoreCase = true)) clean else "$prefix$clean"
}

/** Builds a plain-text quoted reply/forward footer from the source message. */
internal fun quoteMessageBody(message: MailMessage): String {
    val body = message.bodyText?.trim().orEmpty().ifEmpty { message.snippet.trim() }
    val sender = message.from.name?.takeIf { it.isNotBlank() }?.let { "$it <${message.from.email}>" } ?: message.from.email
    val header = buildString {
        append("\n\n---\n")
        if (sender.isNotBlank()) append("From: $sender\n")
        if (message.date.isNotBlank()) append("Date: ${message.date}\n")
        if (message.subject.isNotBlank()) append("Subject: ${message.subject}\n")
    }
    return header + "\n" + body
}

/** Key for a folder chip; keeps system folders stable when comparing selection. */
internal fun MailFolder.matchesId(selectedId: String?): Boolean = selectedId != null && id == selectedId

private val IMG_TAG_REGEX = Regex("<img\\b[^>]*>", RegexOption.IGNORE_CASE)
private val SRC_ATTR_REGEX = Regex("\\bsrc\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s\"'=<>`]+))", RegexOption.IGNORE_CASE)

/**
 * Strips remote http(s) `<img>` tags before passing untrusted email HTML into the sandboxed
 * preview iframe (whose CSP blocks external image requests), avoiding broken-image icons
 * and tracking pixel leaks.
 */
internal fun stripRemoteMailImages(html: String): String =
    IMG_TAG_REGEX.replace(html) { match ->
        val srcMatch = SRC_ATTR_REGEX.find(match.value)
        val src = (srcMatch?.groupValues?.getOrNull(1)?.takeIf { it.isNotEmpty() }
            ?: srcMatch?.groupValues?.getOrNull(2)?.takeIf { it.isNotEmpty() }
            ?: srcMatch?.groupValues?.getOrNull(3).orEmpty()).trim().lowercase()
        if (src.startsWith("http://") || src.startsWith("https://")) "" else match.value
    }

/** Initial recipient/subject/body draft state when composing or editing. */
internal data class MailComposeSeed(
    val mode: String = "new",
    val draftId: String? = null,
    val replyToMessageId: String? = null,
    val to: String = "",
    val cc: String = "",
    val subject: String = "",
    val body: String = "",
) {
    companion object {
        fun fromDraft(draft: MailDraft): MailComposeSeed = MailComposeSeed(
            mode = draft.mode ?: "new",
            draftId = draft.id,
            replyToMessageId = draft.replyToMessageId,
            to = draft.to.joinToString(", ") { it.email },
            cc = draft.cc.orEmpty().joinToString(", ") { it.email },
            subject = draft.subject,
            body = draft.bodyText.orEmpty(),
        )

        fun reply(message: MailMessage, replyAll: Boolean, selfEmail: String?): MailComposeSeed {
            val replyTargets = message.replyTo?.takeIf { it.isNotEmpty() } ?: listOf(message.from)
            val toEmails = replyTargets.map { it.email }.filter { it.isNotBlank() }.distinct()
            val ccEmails = if (replyAll) {
                (message.to + message.cc.orEmpty())
                    .map { it.email }
                    .filter { email ->
                        email.isNotBlank() &&
                            !email.equals(selfEmail, ignoreCase = true) &&
                            toEmails.none { it.equals(email, ignoreCase = true) }
                    }
                    .distinct()
            } else {
                emptyList()
            }
            return MailComposeSeed(
                mode = if (replyAll) "reply_all" else "reply",
                replyToMessageId = message.id,
                to = toEmails.joinToString(", "),
                cc = ccEmails.joinToString(", "),
                subject = replySubject(message.subject, "Re: "),
                body = quoteMessageBody(message),
            )
        }

        fun forward(message: MailMessage): MailComposeSeed = MailComposeSeed(
            mode = "forward",
            replyToMessageId = message.id,
            subject = replySubject(message.subject, "Fwd: "),
            body = quoteMessageBody(message),
        )
    }
}
