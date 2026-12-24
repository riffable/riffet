package riffet.shared

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import riffet.contracts.ApiError
import riffet.contracts.RiffetJson
import riffet.contracts.TextRef
import riffet.i18n.L10n

/**
 * Every failure this client distinguishes. The UI branches on the type, never on a message string:
 * a 401 has to send the user back to pairing, while a 500 is a retry.
 */
sealed class RiffetException(message: String, cause: Throwable? = null) : Exception(message, cause)

/**
 * The request was refused with 401. A linked route may carry a refusal from either server,
 * so that response alone cannot establish that this device's token was revoked.
 *
 * [code] carries the server's own code (`UNAUTHENTICATED`, `INVALID_PAIRING_CODE`) so the pairing
 * screen can tell "this code expired" from "this device was revoked".
 */
class RiffetUnauthenticatedException(val code: String?, message: String) : RiffetException(message) {
    override val message: String
        get() = L10n.serverError(code ?: "UNAUTHENTICATED", emptyMap(), super.message.orEmpty())

    // The object locator can change while the response is in flight. Retain only the route kind.
    internal var viaLink = false
        private set

    internal constructor(code: String?, message: String, requestPath: String) : this(code, message) {
        viaLink = isLinkedServerPath(requestPath)
    }
}

internal fun Throwable.rejectsDevice(): Boolean = this is RiffetUnauthenticatedException && !viaLink

/**
 * Any other non-2xx response, carrying the server's typed error body when there was one. [message]
 * is the text [code] names in the interface language ([L10n.serverError]); [serverMessage] is what
 * the server said, English for developers and logs.
 */
class RiffetHttpException(
    val status: Int,
    val code: String?,
    val serverMessage: String,
    val details: JsonElement? = null,
    val params: Map<String, String> = emptyMap(),
) : RiffetException(serverMessage) {
    /** Only an explicit server rejection permits replacing a saved creation request. */
    val creationRejectedBeforeAcceptance: Boolean
        get() = (details as? JsonObject)?.get("accepted") == JsonPrimitive(false)

    /** A string field of the error's `details` object, e.g. `use` on `PLUGIN_MODEL_NOT_CHOSEN`. */
    fun detail(key: String): String? = ((details as? JsonObject)?.get(key) as? JsonPrimitive)?.takeIf { it.isString }?.content

    override val message: String
        get() = if (code.isNullOrBlank() && (status == 0 || status == 502 || status == 503 || status == 504)) {
            L10n.uiText("sync.serverUnreachable")
        } else L10n.serverError(code, params, serverMessage)
}

/** Decode the same error envelope for Ktor, the sync handshake and native URLSession responses.
 * Native downloads supply their own fallback so a proxy error page never becomes interface text. */
fun httpFailure(status: Int, body: String?, fallback: String): RiffetHttpException {
    val error = body?.let { runCatching { RiffetJson.instance.decodeFromString(ApiError.serializer(), it) }.getOrNull() }?.error
    return RiffetHttpException(
        status, error?.code, error?.message?.takeIf(String::isNotBlank) ?: fallback, error?.details,
        error?.params.orEmpty().mapValues { it.value.content },
    )
}

// The server and Web outbox sanitize through packages/plugin-api/src/kit/error-diagnostics.ts.
// Native also accepts older or unstructured responses, so check the text before persisting it.
private const val REDACTED = "[REDACTED]"
private const val SECRET_NAME = "(?:secret|token|password|passwd|credential|authorization|cookie|signature|api[_-]?key|access[_-]?key|private[_-]?key)"
private val secretName = Regex(SECRET_NAME, RegexOption.IGNORE_CASE)
private val errorCode = Regex("[A-Z][A-Z0-9_]{0,127}")
private val parameterName = Regex("[A-Za-z_][A-Za-z0-9_]{0,63}")
private val privateKey = Regex("""-----BEGIN[^\r\n]*PRIVATE KEY-----""")
private val credentialField = Regex(
    """((?<![?&\w-])(?:"[^"\r\n]*$SECRET_NAME[^"\r\n]*"|'[^'\r\n]*$SECRET_NAME[^'\r\n]*'|[\w.-]*$SECRET_NAME[\w.-]*)[ \t]*[:=][ \t]*)([^\r\n]*)""",
    RegexOption.IGNORE_CASE,
)
private val urlCredentials = Regex("""(https?://)[^/@\s]+@""", RegexOption.IGNORE_CASE)
private val urlSecret = Regex("""([?&](?:api[-_]?key|access[-_]?token|auth[-_]?token|token|key|secret|password|passwd|sig|signature|jwt)=)[^&\s#'"]+""", RegexOption.IGNORE_CASE)
private val authHeader = Regex("""\b(Bearer\s+[^\s,;'"`]+|Basic\s+[A-Za-z0-9+/=]{8,})""", RegexOption.IGNORE_CASE)
private val secretToken = Regex("""\b(?:sk-[A-Za-z0-9_-]{4,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{12,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,})\b""")

// Kotlin/Native's regex engine recurses when a repeated group alternates text and escapes.
// A diagnostic may hold a long quoted credential, so look for the closing quote in one pass.
private fun hasClosingQuote(value: String): Boolean {
    val quote = value[0]
    var index = 1
    while (index < value.length) {
        when (value[index++]) {
            quote -> return true
            '\r', '\n' -> return false
            '\\' -> {
                val escaped = value.getOrNull(index++) ?: return false
                if (escaped in "\r\n\u0085\u2028\u2029") return false
            }
        }
    }
    return false
}

fun safeErrorDiagnostic(text: String): String {
    if (privateKey.containsMatchIn(text)) return REDACTED
    if (credentialField.findAll(text).any { match ->
            val value = match.groupValues[2].trimStart()
            value.isEmpty() || (value[0] in "[{|>" && !value.startsWith(REDACTED)) ||
                value.startsWith("\"\"\"") || value.startsWith("'''") ||
                (value[0] in "\"'" && !hasClosingQuote(value))
        }) return REDACTED
    return credentialField.replace(text) { it.groupValues[1] + REDACTED }
        .replace(urlCredentials) { it.groupValues[1] + REDACTED + "@" }
        .replace(urlSecret) { it.groupValues[1] + REDACTED }
        .replace(authHeader, REDACTED)
        .replace(secretToken, REDACTED)
        .take(1000)
}

internal fun RiffetHttpException.safeErrorRef(): TextRef? {
    val code = code?.takeIf(errorCode::matches) ?: return null
    val safeParams = params.asSequence()
        .filter { (key) -> parameterName.matches(key) && !secretName.containsMatchIn(key) }
        .take(16)
        .associate { (key, value) -> key to JsonPrimitive(safeErrorDiagnostic(value)) }
    return TextRef(code, safeParams.ifEmpty { null })
}

/** The request never reached a response: DNS, TCP, TLS or a timeout. */
class RiffetNetworkException(message: String, cause: Throwable) : RiffetException(message, cause)

/** The API was used before a host was paired or connected. */
class RiffetNotConnectedException(message: String = "Pair with a Riffet host before using the API.") :
    RiffetException(message)

/**
 * The QR payload could not be trusted. A [UnknownVersion] is deliberately distinct from [Invalid]:
 * the code is well formed but this build cannot speak its protocol, so the message must tell the
 * user to update the app rather than that they scanned the wrong code.
 */
sealed class PairingPayloadException(message: String) : RiffetException(message) {
    class UnknownVersion(val version: Int?, val rawVersion: JsonElement?) : PairingPayloadException(
        "This QR code is version ${rawVersion ?: version ?: "?"}; this app only understands version " +
            "${PairingPayload.CURRENT_VERSION}. Update the app.",
    )

    class Invalid(message: String) : PairingPayloadException(message)
}
