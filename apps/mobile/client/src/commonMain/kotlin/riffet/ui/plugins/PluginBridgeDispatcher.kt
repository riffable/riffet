package riffet.ui.plugins

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import riffet.contracts.RiffetJson
import riffet.shared.PluginCommandResult
import riffet.shared.PluginDescriptor
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.shared.ViewDeclaration
import riffet.shared.queryPlugin
import riffet.shared.runCommand
import kotlin.math.min
import kotlin.random.Random
import kotlin.time.Clock

// Serving side of the isolated plugin view bridge (`packages/plugin-web/src/bridge.ts`) shared across native mobile
// hosts (Android WebView, future iOS WKWebView). Transport-agnostic: platform views forward raw JSON strings from
// their message port to [onMessage] and send JSON strings emitted via [send] back to the view.

const val PLUGIN_BRIDGE_VERSION = 1

object PluginBridgeLimits {
    const val REQUEST_BYTES = 64 * 1024
    const val REPLY_BYTES = 1024 * 1024
    const val PENDING = 16
    const val BURST = 60.0
    const val PER_SECOND = 30.0
    const val TEXT_CHARS = 500
    const val URL_CHARS = 2000
}

data class PluginBridgeContext(
    val serviceId: String,
    val instanceId: String,
    val visible: Boolean,
    val locale: String,
    val projectId: String? = null,
    val sessionId: String? = null,
    val path: String? = null,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("serviceId", JsonPrimitive(serviceId))
        put("instanceId", JsonPrimitive(instanceId))
        put("visible", JsonPrimitive(visible))
        put("locale", JsonPrimitive(locale))
        projectId?.let { put("projectId", JsonPrimitive(it)) }
        sessionId?.let { put("sessionId", JsonPrimitive(it)) }
        path?.let { put("path", JsonPrimitive(it)) }
    }
}

data class PluginBridgeTheme(
    val scheme: String,
    val vars: Map<String, String>,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("scheme", JsonPrimitive(scheme))
        put("vars", buildJsonObject {
            for ((name, value) in vars) put(name, JsonPrimitive(value))
        })
    }
}

data class PluginBridgeGrant(
    val pluginId: String,
    val capabilities: Set<String>,
    val commands: Set<String>,
    val queries: Set<String>,
    val externalLinks: Boolean,
) {
    companion object {
        fun from(plugin: PluginDescriptor, view: ViewDeclaration): PluginBridgeGrant {
            val queries = buildSet {
                val raw = plugin.declared?.queries as? JsonArray ?: return@buildSet
                for (item in raw) {
                    val id = ((item as? JsonObject)?.get("id") as? JsonPrimitive)?.takeIf { it.isString }?.content
                    if (!id.isNullOrEmpty()) add(id)
                }
            }
            val commands = plugin.declared?.commands.orEmpty().mapTo(mutableSetOf()) { it.id }
            return PluginBridgeGrant(
                pluginId = plugin.id,
                capabilities = plugin.capabilities.orEmpty().toSet(),
                commands = commands,
                queries = queries,
                externalLinks = "bridge.navigation.openExternal" in view.requires,
            )
        }
    }
}

interface PluginBridgeServices {
    fun context(): PluginBridgeContext
    fun theme(): PluginBridgeTheme
    fun active(): Boolean
    fun notify(tone: String, text: String)
    fun openExternal(url: String)
    suspend fun executeCommand(commandId: String, args: Map<String, JsonElement>): PluginCommandResult
    suspend fun queryPlugin(queryId: String, params: JsonObject?): JsonElement
}

class DefaultPluginBridgeServices(
    private val api: RiffetApi,
    private val contextProvider: () -> PluginBridgeContext,
    private val themeProvider: () -> PluginBridgeTheme,
    private val activeProvider: () -> Boolean,
    private val onNotify: (tone: String, text: String) -> Unit,
    private val onOpenExternal: (url: String) -> Unit,
) : PluginBridgeServices {
    override fun context(): PluginBridgeContext = contextProvider()
    override fun theme(): PluginBridgeTheme = themeProvider()
    override fun active(): Boolean = activeProvider()
    override fun notify(tone: String, text: String) = onNotify(tone, text)
    override fun openExternal(url: String) = onOpenExternal(url)

    override suspend fun executeCommand(commandId: String, args: Map<String, JsonElement>): PluginCommandResult {
        val ctx = contextProvider()
        val requestId = "m-" + Random.nextBytes(12).joinToString("") { byte ->
            (byte.toInt() and 0xff).toString(16).padStart(2, '0')
        }
        val run = api.runCommand(
            commandId = commandId,
            requestId = requestId,
            projectId = ctx.projectId,
            sessionId = ctx.sessionId,
            args = args,
            confirm = null,
            locale = ctx.locale,
        )
        return run.result ?: throw BridgeFailure("denied", "This command requires confirmation")
    }

    override suspend fun queryPlugin(queryId: String, params: JsonObject?): JsonElement {
        val ctx = contextProvider()
        return api.queryPlugin(
            queryId = queryId,
            params = params,
            projectId = ctx.projectId,
            sessionId = ctx.sessionId,
            locale = ctx.locale,
        )
    }
}

class BridgeFailure(val code: String, override val message: String) : Exception(message)

/**
 * Serves one isolated view's bridge channel (`packages/plugin-web/src/bridge.ts`) until [close].
 * All mutable state (`closed`, `requests`, token bucket) is confined to a single actor loop over [inbox]
 * so callers may invoke [onMessage], [pushContext], [pushTheme] and [close] from any thread without races.
 */
class PluginBridgeDispatcher(
    private val scope: CoroutineScope,
    private val grant: PluginBridgeGrant,
    private val services: PluginBridgeServices,
    private val baseStyleVersion: Int,
    private val viewport: String = "compact",
    private val pointer: String = "coarse",
    private val send: (String) -> Unit,
    dataEvents: SharedFlow<String>? = null,
    private val nowMillis: () -> Long = { Clock.System.now().toEpochMilliseconds() },
) {
    private sealed interface Event {
        data class Incoming(val raw: String) : Event
        data class Push(val name: String, val data: JsonObject) : Event
        data class DataFrame(val raw: String) : Event
        data class Reply(val id: Int, val job: Job, val payload: String) : Event
        data class ErrorReply(val id: Int, val job: Job, val code: String, val message: String) : Event
        data object Close : Event
    }

    private val supportedMethods = listOf(
        "host.info",
        "context.get",
        "theme.get",
        "commands.execute",
        "plugin.query",
        "navigation.openExternal",
        "notify.info",
        "notify.error",
    )

    private val inbox = Channel<Event>(capacity = 256)
    private var closed = false
    private val requests = mutableMapOf<Int, Job>()
    private var tokens = PluginBridgeLimits.BURST
    private var refilledAt = nowMillis()

    private val actorJob: Job = scope.launch {
        for (event in inbox) {
            when (event) {
                is Event.Incoming -> processIncoming(event.raw)
                is Event.Push -> if (!closed) {
                    send(buildJsonObject {
                        put("event", JsonPrimitive(event.name))
                        put("data", event.data)
                    }.toString())
                }
                is Event.DataFrame -> processDataFrame(event.raw)
                is Event.Reply -> {
                    if (!closed && requests[event.id] === event.job) {
                        requests.remove(event.id)
                        send(event.payload)
                    }
                }
                is Event.ErrorReply -> {
                    if (!closed && requests[event.id] === event.job) {
                        requests.remove(event.id)
                        replyError(event.id, event.code, event.message)
                    }
                }
                Event.Close -> {
                    shutdown()
                    break
                }
            }
        }
        shutdown()
    }

    private val dataCollector: Job? = dataEvents?.let { flow ->
        scope.launch {
            flow.collect { raw -> inbox.trySend(Event.DataFrame(raw)) }
        }
    }

    fun onMessage(raw: String) {
        inbox.trySend(Event.Incoming(raw))
    }

    fun pushContext(context: PluginBridgeContext) {
        inbox.trySend(Event.Push("context", context.toJson()))
    }

    fun pushTheme(theme: PluginBridgeTheme) {
        inbox.trySend(Event.Push("theme", theme.toJson()))
    }

    fun pushPluginData(topic: String? = null) {
        inbox.trySend(Event.Push("plugin.data", buildJsonObject {
            if (topic != null) put("topic", JsonPrimitive(topic))
        }))
    }

    fun close() {
        inbox.trySend(Event.Close)
        inbox.close()
        dataCollector?.cancel()
    }

    private fun shutdown() {
        if (closed) return
        closed = true
        dataCollector?.cancel()
        val active = requests.values.toList()
        requests.clear()
        for (job in active) job.cancel()
    }

    private fun processIncoming(raw: String) {
        if (closed) return
        if (raw.encodeToByteArray().size > PluginBridgeLimits.REQUEST_BYTES) {
            val id = parseIdOnly(raw)
            if (id != null) replyError(id, "too_large", "The request is too large")
            return
        }
        val obj = try {
            RiffetJson.instance.parseToJsonElement(raw) as? JsonObject
        } catch (_: Throwable) {
            return
        } ?: return

        if (obj.primitive("close")?.booleanOrNull == true) {
            shutdown()
            inbox.close()
            return
        }
        val cancelId = obj.primitive("cancel")?.intOrNull
        if (cancelId != null && obj["id"] == null) {
            val active = requests.remove(cancelId)
            if (active != null) {
                active.cancel()
                replyError(cancelId, "aborted", "The call was cancelled")
            }
            return
        }
        val id = obj.primitive("id")?.intOrNull ?: return
        if (id < 0) return
        if (id in requests) {
            replyError(id, "invalid_request", "Request id is already pending")
            return
        }
        if (requests.size >= PluginBridgeLimits.PENDING || !takeToken()) {
            replyError(id, "rate_limited", "Too many requests")
            return
        }
        val method = obj.primitive("method")?.takeIf { it.isString }?.content
        if (method == null) {
            replyError(id, "invalid_request", "method must be text")
            return
        }
        val params = obj["params"]
        lateinit var job: Job
        job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                val result = dispatch(method, params)
                if (!isActive) return@launch
                val reply = buildJsonObject {
                    put("id", JsonPrimitive(id))
                    put("result", result)
                }.toString()
                if (reply.encodeToByteArray().size > PluginBridgeLimits.REPLY_BYTES) {
                    inbox.trySend(Event.ErrorReply(id, job, "too_large", "The result is too large"))
                } else {
                    inbox.trySend(Event.Reply(id, job, reply))
                }
            } catch (_: CancellationException) {
                inbox.trySend(Event.ErrorReply(id, job, "aborted", "The call was cancelled"))
            } catch (failure: BridgeFailure) {
                inbox.trySend(Event.ErrorReply(id, job, failure.code, failure.message))
            } catch (http: RiffetHttpException) {
                val message = if (http.status in 400..499 && !http.serverMessage.isNullOrBlank()) {
                    http.serverMessage
                } else if (http.status > 0) {
                    "The request failed (${http.status})"
                } else {
                    "The request failed"
                }
                inbox.trySend(Event.ErrorReply(id, job, "failed", message))
            } catch (_: Throwable) {
                inbox.trySend(Event.ErrorReply(id, job, "failed", "The request failed"))
            }
        }
        requests[id] = job
        job.start()
    }

    private fun processDataFrame(raw: String) {
        if (closed) return
        if (raw.isBlank()) {
            send(buildJsonObject {
                put("event", JsonPrimitive("plugin.data"))
                put("data", buildJsonObject {})
            }.toString())
            return
        }
        val obj = try {
            RiffetJson.instance.parseToJsonElement(raw) as? JsonObject
        } catch (_: Throwable) {
            null
        } ?: return
        val pluginId = obj.primitive("pluginId")?.takeIf { it.isString }?.content
        if (pluginId != null && pluginId != grant.pluginId) return
        val topic = obj.primitive("topic")?.takeIf { it.isString }?.content
        send(buildJsonObject {
            put("event", JsonPrimitive("plugin.data"))
            put("data", buildJsonObject {
                if (topic != null) put("topic", JsonPrimitive(topic))
            })
        }.toString())
    }

    private suspend fun dispatch(method: String, params: JsonElement?): JsonElement = when (method) {
        "host.info" -> {
            requireNoParams(params)
            val ctx = services.context()
            buildJsonObject {
                put("platform", JsonPrimitive("web"))
                put("webApiVersion", JsonPrimitive(1))
                put("bridgeVersion", JsonPrimitive(PLUGIN_BRIDGE_VERSION))
                put("baseStyleVersion", JsonPrimitive(baseStyleVersion))
                put("viewport", JsonPrimitive(viewport))
                put("pointer", JsonPrimitive(pointer))
                put("renderers", buildJsonArray { add(JsonPrimitive("page")) })
                put("methods", buildJsonArray { supportedMethods.forEach { add(JsonPrimitive(it)) } })
                put("execution", buildJsonObject {
                    put("server", JsonPrimitive(ctx.serviceId))
                    put("client", JsonPrimitive("web"))
                })
            }
        }
        "context.get" -> {
            requireNoParams(params)
            services.context().toJson()
        }
        "theme.get" -> {
            requireNoParams(params)
            services.theme().toJson()
        }
        "notify.info" -> {
            val input = requireOnly(params, setOf("text"))
            services.notify("info", requireText(input, "text", PluginBridgeLimits.TEXT_CHARS))
            JsonNull
        }
        "notify.error" -> {
            val input = requireOnly(params, setOf("text"))
            services.notify("error", requireText(input, "text", PluginBridgeLimits.TEXT_CHARS))
            JsonNull
        }
        "navigation.openExternal" -> {
            val input = requireOnly(params, setOf("url"))
            val url = requireExternalUrl(input)
            if (!services.active()) throw BridgeFailure("denied", "Tap in the view first")
            if (!grant.externalLinks) throw BridgeFailure("forbidden", "The view does not require bridge.navigation.openExternal")
            services.openExternal(url)
            JsonNull
        }
        "commands.execute" -> {
            val input = requireOnly(params, setOf("id", "args"))
            val commandId = requireText(input, "id", 200)
            if (commandId !in grant.commands) throw BridgeFailure("forbidden", "The package does not declare this command")
            val rawArgs = input["args"]
            val args = if (rawArgs == null || rawArgs is JsonNull) {
                emptyMap()
            } else {
                val obj = rawArgs as? JsonObject ?: throw BridgeFailure("invalid_params", "args must map names to text, numbers or booleans")
                for ((_, value) in obj) {
                    val prim = value as? JsonPrimitive ?: throw BridgeFailure("invalid_params", "args must map names to text, numbers or booleans")
                    val valid = prim.isString || prim.booleanOrNull != null || prim.doubleOrNull != null
                    if (!valid) throw BridgeFailure("invalid_params", "args must map names to text, numbers or booleans")
                }
                obj
            }
            commandResultToJson(services.executeCommand(commandId, args))
        }
        "plugin.query" -> {
            val input = requireOnly(params, setOf("id", "params"))
            val queryId = requireText(input, "id", 200)
            if (queryId !in grant.queries) throw BridgeFailure("forbidden", "The package does not declare this query")
            val rawParams = input["params"]
            val queryParams = when (rawParams) {
                null, is JsonNull -> null
                is JsonObject -> rawParams
                else -> throw BridgeFailure("invalid_params", "params must be an object")
            }
            services.queryPlugin(queryId, queryParams)
        }
        in KNOWN_UNSUPPORTED_METHODS -> throw BridgeFailure("unsupported", "This host does not provide $method")
        else -> throw BridgeFailure("unknown_method", "Unknown method")
    }

    private fun commandResultToJson(result: PluginCommandResult): JsonObject = buildJsonObject {
        put("kind", JsonPrimitive(result.kind))
        result.message?.let { map ->
            put("message", buildJsonObject {
                for ((tag, text) in map) put(tag, JsonPrimitive(text))
            })
        }
        result.view?.let { put("view", JsonPrimitive(it)) }
        result.sessionId?.let { put("sessionId", JsonPrimitive(it)) }
        result.path?.let { put("path", JsonPrimitive(it)) }
        result.taskId?.let { put("taskId", JsonPrimitive(it)) }
    }

    private fun JsonObject.primitive(key: String): JsonPrimitive? = this[key] as? JsonPrimitive

    private fun requireNoParams(params: JsonElement?) {
        if (params == null || params is JsonNull) return
        if (params is JsonObject && params.isEmpty()) return
        throw BridgeFailure("invalid_params", "takes no params")
    }

    private fun requireOnly(params: JsonElement?, allowed: Set<String>): JsonObject {
        val obj = params as? JsonObject ?: throw BridgeFailure("invalid_params", "params must be an object")
        val extra = obj.keys.firstOrNull { it !in allowed }
        if (extra != null) throw BridgeFailure("invalid_params", "unknown param $extra")
        return obj
    }

    private fun requireText(obj: JsonObject, key: String, max: Int): String {
        val prim = obj.primitive(key)
        val value = if (prim != null && prim.isString) prim.content else null
        if (value.isNullOrEmpty() || value.length > max || value.any { it.code < 0x20 || it.code == 0x7f }) {
            throw BridgeFailure("invalid_params", "$key must be text of at most $max characters")
        }
        return value
    }

    private fun requireExternalUrl(obj: JsonObject): String {
        val value = requireText(obj, "url", PluginBridgeLimits.URL_CHARS)
        val lower = value.lowercase()
        if (!lower.startsWith("https://") && !lower.startsWith("http://")) {
            throw BridgeFailure("invalid_params", "url must be an http or https address")
        }
        val authority = value.substringAfter("://").substringBefore('/').substringBefore('?').substringBefore('#')
        if (authority.isEmpty() || '@' in authority) {
            throw BridgeFailure("invalid_params", "url must be an http or https address without credentials")
        }
        return value
    }

    private fun takeToken(): Boolean {
        val now = nowMillis()
        val elapsedSec = ((now - refilledAt).coerceAtLeast(0L)) / 1000.0
        tokens = min(PluginBridgeLimits.BURST, tokens + elapsedSec * PluginBridgeLimits.PER_SECOND)
        refilledAt = now
        if (tokens < 1.0) return false
        tokens -= 1.0
        return true
    }

    private fun replyError(id: Int, code: String, message: String) {
        if (closed) return
        send(buildJsonObject {
            put("id", JsonPrimitive(id))
            put("error", buildJsonObject {
                put("code", JsonPrimitive(code))
                put("message", JsonPrimitive(message))
            })
        }.toString())
    }

    private fun parseIdOnly(raw: String): Int? = ID_PATTERN.find(raw)?.groupValues?.getOrNull(1)?.toIntOrNull()

    companion object {
        private val ID_PATTERN = Regex("\"id\"\\s*:\\s*(\\d+)")
        private val KNOWN_UNSUPPORTED_METHODS = setOf(
            "projects.list", "sessions.list", "sessions.runs", "sessions.get", "sessions.outline",
            "sessions.turnSummary", "sessions.turnSummaries", "sessions.timeline",
            "files.read", "navigation.openSession", "navigation.openPath", "navigation.openView", "navigation.openAssistant",
        )
    }
}
