package riffet.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject

/*
 * Unified 4-slot tool row presentation across all agents (Claude Code, Codex, Cursor, Droid,
 * DSH, Pi, MCP) — Kotlin port of `packages/timeline/src/toolPresentation.ts`.
 *
 * Pure display summarizer: decoupled from approval / read-only enforcement. Expanding any row still
 * exposes the original full command, diff, locations and output.
 */

data class ToolRowPresentation(
    val icon: String,
    val verb: String,
    /** Runtime prefix (`python3`, `node`, `sqlite3`). */
    val prefix: String? = null,
    val primary: String,
    /** `"path"`, `"code"`, or `"prose"`. */
    val primaryKind: String,
    /** Muted trailing scope or argument (`gen-contracts.ts`, `main`, `actions/runs/…/jobs`). */
    val secondary: String? = null,
    /** Line range for file reads (`L155–194`). */
    val lineRange: String? = null,
    /** Fallback line count for inline scripts (`28`). */
    val lineCount: Int? = null,
    /** Additional sub-commands in a chained shell line (`+2`). */
    val extraCommands: Int? = null,
    /** Additional files beyond those listed inline (`+4`). */
    val extraFiles: Int? = null,
    /** Adjacent completed calls sharing a non-empty `mergeKey` collapse into one `×N` row. */
    val mergeKey: String? = null,
    /** Generalized `secondary` when merged calls differ only by a numeric/UUID segment. */
    val mergedSecondary: String? = null,
) {
    /** Trailing context to display: generalized form when merged, else `secondary`. */
    fun displaySecondary(merged: Boolean = false): String? =
        if (merged) (mergedSecondary ?: secondary) else secondary
}

data class ToolPathParts(val name: String, val dir: String?)

/**
 * Split a display path into primary-first `(name, dir)` (`"Timeline.tsx"` + `"apps/web/src/app/session"`)
 * so every tool row reads left-dark / right-muted, matching command and search rows.
 */
fun splitToolPath(path: String): ToolPathParts {
    val clean = path.trimEnd('/')
    val slash = clean.lastIndexOf('/')
    if (slash <= 0) return ToolPathParts(clean.ifEmpty { path }, null)
    return ToolPathParts(clean.substring(slash + 1), clean.substring(0, slash))
}

private val WHITESPACE_RE = Regex("\\s+")
private val HOME_PREFIX_RE = Regex("^/(?:Users|home)/[^/]+(?=/|$)")
private val HEX_ID_RE = Regex("^[0-9a-f-]{16,}$", RegexOption.IGNORE_CASE)
private val VERSION_TEMP_RE = Regex("-[0-9]+\\.[0-9]+\\.[0-9]+\\.")
private val LINE_RANGE_TITLE_RE = Regex("\\s+(?:lines?\\s+|L)(\\d+)(?:\\s*[-–]\\s*(\\d+))?$", RegexOption.IGNORE_CASE)
private val SIMPLE_EXT_RE = Regex("\\.[a-z0-9]{1,10}$", RegexOption.IGNORE_CASE)
private val GLOB_ALL_RE = Regex("^\\*(?:/\\*+)?$|^\\*\\*$")
internal val URL_SCHEME_RE = Regex("^https?://")
private val URL_EXTRACT_RE = Regex("^https?://([^/?#]+)(/[^#]*)?")
internal val EDGE_QUOTES_RE = Regex("^['\"]|['\"]$")
private val EDGE_WORD_BOUNDARY_RE = Regex("^\\\\b|\\\\b$")
private val VERB_TITLE_RE = Regex("^(?:Read|Search|List|Edit|Write|Run)\\b")
private val READ_TITLE_RE = Regex("^Read\\s+", RegexOption.IGNORE_CASE)
private val READ_TITLE_PREFIX_RE = Regex("^Read(?:\\s+image)?\\s+", RegexOption.IGNORE_CASE)
private val EDIT_TITLE_RE = Regex("^(?:Edit|Write|MultiEdit|NotebookEdit)\\s+", RegexOption.IGNORE_CASE)
private val WRITE_TITLE_RE = Regex("^Write\\b", RegexOption.IGNORE_CASE)
private val FETCH_TITLE_ZH_RE = Regex("^抓取\\s+(\\S+)")
private val SEARCH_TITLE_RE = Regex("^(?:Search|grep|glob|find|ls|List files)\\b", RegexOption.IGNORE_CASE)
private val LIST_TITLE_RE = Regex("^(?:ls|List files)\\b", RegexOption.IGNORE_CASE)
private val ALTERNATION_SPLIT_RE = Regex("\\\\?\\|")
internal val BACKTICKED_TITLE_RE = Regex("^`([^`]*)`$")
private val LIST_TITLE_PREFIX_RE = Regex("^(?:ls|List files)\\s*", RegexOption.IGNORE_CASE)
private val SEARCH_TITLE_PREFIX_RE = Regex("^(?:Search|grep|glob|find)\\s+", RegexOption.IGNORE_CASE)
private val SEARCH_IN_RE = Regex("^(.+?)\\s+in\\s+(.+)$")


private val LONG_RUN_RANDOM_TAIL_RE = Regex("^(.{4,}?)[._-][A-Za-z0-9]{6,}$")

/** Keep the readable prefix of a long temp/run dir, dropping its random tail (`riffet-a15.gxdK5rvB` -> `riffet-a15…`). */
private fun compactLongRunSegment(segment: String): String {
    if (segment.length <= 18) return segment
    val match = LONG_RUN_RANDOM_TAIL_RE.matchEntire(segment)
    return if (match != null) "${match.groupValues[1]}…" else "${segment.take(10)}…"
}

/** Collapse long absolute paths outside the project root (`~/.cursor/…/terminals/426378.txt`, `/tmp/…/pack.log`). */
fun compactDisplayPath(path: String, root: String? = null): String {
    val rel = stripRoot(path.trim(), root).removePrefix("./")
    if (!rel.startsWith("/") && !rel.startsWith("~")) return rel
    val home = rel.replace(HOME_PREFIX_RE, "~")
    val leadingSlash = home.startsWith("/")
    val parts = home.split('/').filter { it.isNotEmpty() }
    if (parts.size == 3 && leadingSlash && (parts[0] == "tmp" || parts[0] == "var") && parts[1].length > 18) {
        return "/${parts[0]}/${compactLongRunSegment(parts[1])}/${parts[2]}"
    }
    if (parts.size <= 3) return home
    val first = if (leadingSlash) "/${parts[0]}" else parts[0]
    val second = parts[1]
    val last = parts.last()
    val parent = parts[parts.size - 2]
    val head = if (first == "~" && second.startsWith(".") && second.length <= 16) "$first/$second" else first
    val tail = if (parent.length <= 18 && !HEX_ID_RE.matches(parent) && !VERSION_TEMP_RE.containsMatchIn(parent)) {
        "$parent/$last"
    } else {
        last
    }
    return "$head/…/$tail"
}

/** Compact a search regex or query for one-line display: no shell quotes, bounded OR branches. */
fun compactSearchQuery(raw: String): String {
    val fallback = cleanLabel(raw)
    var q = fallback.replace(EDGE_QUOTES_RE, "")
    q = q.replace(EDGE_WORD_BOUNDARY_RE, "")
    if (q.startsWith("(?:") && q.endsWith(")") && isWrappedGroup(q)) {
        q = q.substring(3, q.length - 1)
    } else if (q.startsWith("(") && q.endsWith(")") && isWrappedGroup(q)) {
        q = q.substring(1, q.length - 1)
    }
    if ('|' in q) {
        val parts = q.split(ALTERNATION_SPLIT_RE).map { it.trim() }.filter { it.isNotEmpty() }
        if (parts.size > 2) {
            val two = "${parts[0]}|${parts[1]}"
            q = if (two.length <= 20) "$two…" else "${parts[0].take(18)}…"
        }
    }
    if (q.isEmpty()) q = fallback
    if (q.length > 24) q = "${q.take(22)}…"
    return q
}

private fun isWrappedGroup(text: String): Boolean {
    var depth = 0
    var i = 0
    while (i < text.length) {
        val ch = text[i]
        if (ch == '\\') { i += 2; continue }
        if (ch == '(') depth += 1
        else if (ch == ')') {
            depth -= 1
            if (depth == 0) return i == text.length - 1
        }
        i += 1
    }
    return false
}

/** Compact a search target path: basename for a single file, last 2 segments for a directory. */
fun compactSearchScope(path: String?, root: String? = null): String? {
    if (path == null) return null
    val clean = stripRoot(path.trim(), root).removePrefix("./").trimEnd('/')
    if (clean.isEmpty() || clean == ".") return null
    if (clean.startsWith("/") || clean.startsWith("~")) return compactDisplayPath(clean, root)
    val parts = clean.split('/').filter { it.isNotEmpty() }
    if (parts.size <= 1) return clean
    val last = parts.last()
    if (SIMPLE_EXT_RE.containsMatchIn(last)) return last
    return parts.takeLast(2).joinToString("/")
}


private data class LineRangeResult(val range: String?, val cleanedTitle: String)

private fun extractLineRange(title: String, input: JsonObject?, locationLine: Long?): LineRangeResult {
    val match = LINE_RANGE_TITLE_RE.find(title)
    if (match != null) {
        val start = match.groupValues[1]
        val end = match.groupValues[2].takeIf { it.isNotEmpty() }
        val range = if (end != null) "L$start–$end" else "L$start"
        return LineRangeResult(range, title.substring(0, match.range.first).trim())
    }
    val offset = finiteNumber(input?.get("offset"))?.toInt()?.takeIf { it > 0 }
    val limit = finiteNumber(input?.get("limit"))?.toInt()?.takeIf { it > 0 }
    if (offset != null && limit != null) return LineRangeResult("L$offset–${offset + limit - 1}", title)
    if (offset != null) return LineRangeResult("L$offset+", title)
    if (locationLine != null && locationLine > 0) return LineRangeResult("L$locationLine", title)
    return LineRangeResult(null, title)
}

private fun presentUrl(rawUrl: String): Pair<String, String?> {
    val match = URL_EXTRACT_RE.find(rawUrl.trim())
    if (match != null) {
        val host = match.groupValues[1]
        val path = match.groupValues[2].trimEnd('/')
        val secondary = if (path.isNotEmpty() && path != "/") {
            if (path.length > 42) "${path.take(40)}…" else path
        } else null
        return host to secondary
    }
    return rawUrl.replace(URL_SCHEME_RE, "").take(48) to null
}

private fun summarizeDeviceStep(step: JsonObject): String? {
    val action = str(step["action"]) ?: return null
    return when (action) {
        "scroll", "swipe" -> str(step["direction"])?.let { "$action $it" } ?: action
        "wait_stable", "wait_for", "wait_change" -> "wait"
        "tap_when" -> "tap"
        "type_when" -> "type"
        else -> action
    }
}

private fun presentDeviceTool(tool: String, input: JsonObject?): ToolRowPresentation? = when (tool) {
    "device_observe" -> {
        val shot = input?.get("includeScreenshot")?.toString() == "true"
        val annotated = shot && input?.get("annotateRefs")?.toString() == "true"
        val since = !str(input?.get("since")).isNullOrEmpty()
        ToolRowPresentation(
            icon = if (shot) "image" else "read",
            verb = if (shot) "Image" else "Read",
            prefix = "phone",
            primary = if (shot) "screenshot" else if (since) "screen diff" else "screen",
            primaryKind = "prose",
            secondary = if (annotated) "annotated" else null,
            mergeKey = if (shot) "mcp:device_observe:shot" else "mcp:device_observe:tree",
        )
    }
    "device_act" -> {
        val labels = records(input?.get("steps")).mapNotNull(::summarizeDeviceStep)
        val shown = labels.take(3)
        val primary = if (shown.isNotEmpty()) shown.joinToString(" · ").take(56) else "act"
        ToolRowPresentation(
            icon = "execute",
            verb = "Run",
            prefix = "phone",
            primary = primary,
            primaryKind = "code",
            extraCommands = if (labels.size > 3) labels.size - 3 else null,
            mergeKey = if (labels.size == 1) "mcp:device_act:${labels[0]}" else null,
        )
    }
    "device_launch_app" -> {
        val target = str(input?.get("name")) ?: str(input?.get("package")) ?: "app"
        val observe = input?.get("observe")?.toString() == "true"
        ToolRowPresentation(
            icon = "execute",
            verb = "Run",
            prefix = "phone",
            primary = target.take(56),
            primaryKind = "code",
            secondary = if (observe) "open · observe" else "open",
        )
    }
    "device_list_apps" -> {
        val query = str(input?.get("query"))
        ToolRowPresentation(
            icon = "search",
            verb = "List",
            prefix = "phone",
            primary = (query ?: "apps").take(56),
            primaryKind = "code",
            mergeKey = "mcp:device_list_apps:${query.orEmpty()}",
        )
    }
    "device_authorize" -> {
        val primary = (str(input?.get("summary")) ?: str(input?.get("action")) ?: "authorize").take(56)
        ToolRowPresentation(
            icon = "question",
            verb = "Ask",
            prefix = "phone",
            primary = primary,
            primaryKind = "prose",
            secondary = str(input?.get("app"))?.take(40),
        )
    }
    "device_help" -> {
        val topic = str(input?.get("topic"))
        ToolRowPresentation(
            icon = "read",
            verb = "Read",
            prefix = "phone",
            primary = if (topic != null) "help · $topic" else "help",
            primaryKind = "prose",
            mergeKey = "mcp:device_help:${topic.orEmpty()}",
        )
    }
    "device_notify" -> {
        val title = str(input?.get("title")) ?: str(input?.get("body")) ?: "notify"
        ToolRowPresentation(icon = "message", verb = "Send", prefix = "phone", primary = title.take(56), primaryKind = "prose")
    }
    "device_open_url" -> {
        val url = str(input?.get("url"))
        val (primary, secondary) = if (url != null) presentUrl(url) else "open url" to null
        ToolRowPresentation(icon = "fetch", verb = "Fetch", prefix = "phone", primary = primary, primaryKind = "code", secondary = secondary)
    }
    "device_clipboard_read" -> ToolRowPresentation(
        icon = "read", verb = "Read", prefix = "phone", primary = "clipboard", primaryKind = "prose", mergeKey = "mcp:device_clipboard_read",
    )
    "device_clipboard_write" -> ToolRowPresentation(
        icon = "edit", verb = "Write", prefix = "phone", primary = "clipboard", primaryKind = "prose",
    )
    "device_take_photo" -> ToolRowPresentation(
        icon = "image", verb = "Image", prefix = "phone", primary = "photo", primaryKind = "prose",
    )
    "device_location" -> ToolRowPresentation(
        icon = "read", verb = "Read", prefix = "phone", primary = "location", primaryKind = "prose", mergeKey = "mcp:device_location",
    )
    "device_set_alarm" -> ToolRowPresentation(
        icon = "execute", verb = "Run", prefix = "phone", primary = (str(input?.get("label")) ?: "alarm").take(56), primaryKind = "prose",
    )
    else -> null
}

private fun parseMcpTool(rawName: String, input: JsonObject?, allowDotHeuristic: Boolean): ToolRowPresentation? {
    var server: String? = null
    var tool: String? = null
    if (rawName.startsWith("mcp__")) {
        val parts = rawName.removePrefix("mcp__").split("__").filter { it.isNotEmpty() }
        if (parts.size >= 2) {
            server = parts[0].removePrefix("plugin_").removeSuffix("_tools").replace('_', '-')
            tool = parts.drop(1).joinToString("_")
        }
    } else if (allowDotHeuristic && " · " in rawName && !VERB_TITLE_RE.containsMatchIn(rawName)) {
        val idx = rawName.indexOf(" · ")
        val left = rawName.substring(0, idx).trim()
        val right = rawName.substring(idx + 3).trim()
        if (left.isNotEmpty() && right.isNotEmpty()) {
            server = left
            tool = right
        }
    }
    if (server == null || tool == null) return null
    if (server.contains("riffet", ignoreCase = true) && tool.startsWith("remote_")) {
        val target = str(input?.get("server")) ?: "remote"
        when (tool) {
            "remote_exec" -> {
                val argvCmd = (input?.get("argv") as? JsonArray)
                    ?.mapNotNull { str(it) }
                    ?.filter { it.isNotEmpty() }
                    ?.joinToString(" ")
                    ?.takeIf { it.isNotEmpty() }
                val cmd = str(input?.get("command")) ?: argvCmd
                val label = str(input?.get("label"))
                val cwd = str(input?.get("cwd"))
                val primary = (label ?: cmd?.replace(WHITESPACE_RE, " ")?.trim() ?: "remote_exec").take(56)
                return ToolRowPresentation(
                    icon = "execute", verb = "Run", prefix = target,
                    primary = primary, primaryKind = "code",
                    secondary = cwd?.take(40),
                )
            }
            "remote_list" -> return ToolRowPresentation(
                icon = "mcp", verb = "List",
                primary = if (target == "remote") "remote servers" else target,
                primaryKind = "code", mergeKey = "mcp:remote_list:$target",
            )
            "remote_wait" -> {
                val jobId = str(input?.get("jobId"))
                return ToolRowPresentation(
                    icon = "execute", verb = "Run", prefix = target,
                    primary = jobId?.let { "wait ${it.take(12)}" } ?: "wait remote job",
                    primaryKind = "code", mergeKey = "mcp:remote_wait:$target:${jobId.orEmpty()}",
                )
            }
            "remote_read" -> {
                val jobId = str(input?.get("jobId"))
                val pattern = str(input?.get("pattern"))
                val mode = str(input?.get("mode")) ?: if (pattern != null) "grep" else "log"
                val primary = (pattern ?: jobId?.let { "${it.take(12)} ($mode)" } ?: "remote log").take(56)
                return ToolRowPresentation(
                    icon = if (pattern != null) "search" else "read",
                    verb = if (pattern != null) "Search" else "Read",
                    prefix = target, primary = primary, primaryKind = "code",
                    secondary = if (pattern != null) jobId?.take(12) else null,
                )
            }
            "remote_stop" -> {
                val jobId = str(input?.get("jobId"))
                return ToolRowPresentation(
                    icon = "execute", verb = "Run", prefix = target,
                    primary = jobId?.let { "stop ${it.take(12)}" } ?: "stop remote job", primaryKind = "code",
                )
            }
            "remote_input" -> {
                val jobId = str(input?.get("jobId"))
                return ToolRowPresentation(
                    icon = "execute", verb = "Run", prefix = target,
                    primary = jobId?.let { "input ${it.take(12)}" } ?: "input remote job", primaryKind = "code",
                )
            }
            "remote_transfer" -> {
                val dir = str(input?.get("direction")) ?: "push"
                val path = str(input?.get("remotePath")) ?: str(input?.get("localPath")) ?: "file"
                return ToolRowPresentation(
                    icon = if (dir == "pull") "read" else "edit",
                    verb = if (dir == "pull") "Read" else "Write",
                    prefix = target, primary = path.take(56), primaryKind = "path",
                )
            }
            "remote_sync" -> {
                val dir = str(input?.get("direction")) ?: "push"
                val path = str(input?.get("remoteDir")) ?: str(input?.get("localDir")) ?: "directory"
                val dryRun = input?.get("dryRun")?.toString() == "true"
                return ToolRowPresentation(
                    icon = if (dir == "pull") "read" else "edit",
                    verb = if (dir == "pull") "Read" else "Write",
                    prefix = target, primary = path.take(56), primaryKind = "path",
                    secondary = if (dryRun) "sync · dry run" else "sync",
                )
            }
        }
    }
    if (server.contains("riffet", ignoreCase = true) && tool.startsWith("device_")) {
        presentDeviceTool(tool, input)?.let { return it }
    }
    var label = "$server · $tool"
    val underscore = tool.indexOf('_')
    if (underscore > 0 && server.contains("riffet", ignoreCase = true)) {
        label = "${tool.substring(0, underscore)} · ${tool.substring(underscore + 1)}"
    }
    val argVal = str(input?.get("url")) ?: str(input?.get("path")) ?: str(input?.get("query"))
        ?: str(input?.get("selector")) ?: str(input?.get("name")) ?: str(input?.get("id"))
    val secondary = argVal?.let {
        if (URL_SCHEME_RE.containsMatchIn(it)) it.replace(URL_SCHEME_RE, "").take(40) else it.take(40)
    }
    return ToolRowPresentation(
        icon = "mcp", verb = "MCP", primary = label, primaryKind = "code",
        secondary = secondary, mergeKey = "mcp:$label:${secondary.orEmpty()}",
    )
}

private fun toolDataKindFromData(data: JsonObject): String {
    val input = (data["rawInput"] ?: data["input"]) as? JsonObject
    if (data["subagent"] is JsonObject ||
        (str(data["kind"]) == "think" && !str(input?.get("subagent_type")).isNullOrEmpty())
    ) return "agent"
    val kind = str(data["kind"])
    if (kind == null || kind == "other") {
        val actions = records(input?.get("commandActions"))
        if (actions.isNotEmpty()) {
            val kinds = actions.map { action ->
                when (str(action["type"])) {
                    "read" -> "read"
                    "search", "listFiles" -> "search"
                    else -> "execute"
                }
            }
            val allSame = kinds.all { it == kinds[0] }
            return if (allSame || "execute" !in kinds) kinds[0] else "other"
        }
    }
    return kind ?: "other"
}

/** Produce the unified 4-slot presentation for any tool call event across all backends. */
fun describeToolRow(
    data: JsonObject,
    fallbackTitle: String,
    root: String? = null,
    skipLeadingSegments: Int = 0,
): ToolRowPresentation {
    val rawInput = data["rawInput"] ?: data["input"]
    val input = rawInput as? JsonObject
    val rawCommand = str(input?.get("command"))
        ?: (input?.get("command") as? JsonArray)?.joinToString(" ") { str(it) ?: "" }
        ?: str(data["command"])
    val command = rawCommand?.let { normalizeShellCommand(it, root) }
    val contents = records(data["content"])
    val diffPaths = contents.mapNotNull { entry ->
        if (str(entry["type"]) == "diff") str(entry["path"])?.let { stripRoot(it, root) } else null
    }.distinct()
    val locations = records(data["locations"]).mapNotNull { loc ->
        val path = str(loc["path"]) ?: return@mapNotNull null
        ToolLocation(path = stripRoot(path, root), line = finiteNumber(loc["line"])?.toLong())
    }
    val kind = toolDataKindFromData(data)
    val rawToolName = str(data["toolName"]) ?: str(data["name"]).orEmpty()
    val rawTitle = cleanLabel(str(data["title"]) ?: rawToolName.ifEmpty { fallbackTitle }).replace(BACKTICKED_TITLE_RE, "$1")
    val description = str(input?.get("description"))?.trim()
    val actions = records(input?.get("commandActions"))

    // 1. Subagent rows keep dedicated prose rendering
    if (kind == "agent") {
        return ToolRowPresentation(icon = "agent", verb = "Agent", primary = rawTitle.ifEmpty { fallbackTitle }, primaryKind = "prose")
    }
    if (rawToolName.equals("Skill", ignoreCase = true)) {
        return ToolRowPresentation(icon = "skill", verb = "Skill", primary = str(input?.get("skill"))?.trim().orEmpty(), primaryKind = "code")
    }
    // 2. MCP tools (` · ` heuristic restricted to other/mcp without a shell command)
    parseMcpTool(rawToolName.ifEmpty { rawTitle }, input, command == null && (kind == "other" || kind == "mcp"))?.let { return it }

    // 3. Explicit prose description on a shell command
    if (command != null && !description.isNullOrEmpty() && !isCommandTitle(description, command) && kind == "execute") {
        return ToolRowPresentation(icon = "execute", verb = "Run", primary = description, primaryKind = "prose")
    }

    // 4. Structured Read
    if (kind == "read" || READ_TITLE_RE.containsMatchIn(rawTitle)) {
        val (range, cleanedTitle) = extractLineRange(rawTitle, input, locations.firstOrNull()?.line)
        if (" · " !in cleanedTitle) {
            val explicitTarget = str(input?.get("file_path")) ?: str(input?.get("path"))
            if (explicitTarget == null && locations.size > 1) {
                val uniqueLocs = locations.map { it.path }.distinct()
                val labels = shortFileLabelsList(uniqueLocs)
                return ToolRowPresentation(
                    icon = "read", verb = "Read", primary = labels.take(2).joinToString(", "), primaryKind = "code",
                    extraFiles = if (uniqueLocs.size > 2) uniqueLocs.size - 2 else null,
                )
            }
            val targetRaw = explicitTarget ?: locations.firstOrNull()?.path
                ?: cleanedTitle.replace(READ_TITLE_PREFIX_RE, "").trim()
            if (targetRaw.isNotEmpty() && targetRaw != "file" && ", " !in targetRaw) {
                return ToolRowPresentation(
                    icon = "read", verb = "Read", primary = compactDisplayPath(targetRaw, root), primaryKind = "path",
                    lineRange = range, mergeKey = "read:${stripRoot(targetRaw, root)}",
                )
            }
            if (targetRaw.isNotEmpty()) {
                return ToolRowPresentation(icon = "read", verb = "Read", primary = targetRaw, primaryKind = "code", lineRange = range)
            }
        }
    }

    // 5. Structured Edit / Write / Delete / Move
    if (kind in setOf("edit", "delete", "move") ||
        EDIT_TITLE_RE.containsMatchIn(rawTitle)
    ) {
        val verb = when {
            kind == "delete" -> "Delete"
            kind == "move" -> "Move"
            WRITE_TITLE_RE.containsMatchIn(rawToolName.ifEmpty { rawTitle }) -> "Write"
            else -> "Edit"
        }
        val icon = when (kind) {
            "delete" -> "delete"
            "move" -> "move"
            else -> "edit"
        }
        val paths = when {
            diffPaths.isNotEmpty() -> diffPaths
            locations.isNotEmpty() -> locations.map { it.path }
            else -> listOfNotNull(
                str(input?.get("file_path")) ?: str(input?.get("path")) ?: str(input?.get("target_file"))
                    ?: rawTitle.replace(EDIT_TITLE_RE, "").trim().takeIf { it.isNotEmpty() },
            )
        }.map { stripRoot(it, root) }.distinct()
        if (paths.size == 1) {
            val target = paths[0]
            return ToolRowPresentation(
                icon = icon, verb = verb, primary = compactDisplayPath(target, root), primaryKind = "path",
                mergeKey = "${verb.lowercase()}:$target",
            )
        }
        if (paths.size > 1) {
            val labels = shortFileLabelsList(paths)
            return ToolRowPresentation(
                icon = icon, verb = verb, primary = labels.take(2).joinToString(", "), primaryKind = "code",
                extraFiles = if (paths.size > 2) paths.size - 2 else null,
            )
        }
    }

    // 6. Web fetch & Web search
    if (kind == "fetch" || rawToolName.equals("WebFetch", ignoreCase = true) || rawTitle.startsWith("抓取 ")) {
        val url = str(input?.get("url"))
            ?: FETCH_TITLE_ZH_RE.find(rawTitle)?.groupValues?.get(1)
            ?: rawTitle.takeIf { URL_SCHEME_RE.containsMatchIn(it) }
        if (url != null) {
            val (primary, secondary) = presentUrl(url)
            return ToolRowPresentation(
                icon = "fetch", verb = "Fetch", primary = primary, primaryKind = "code",
                secondary = secondary, mergeKey = "fetch:$primary:${secondary.orEmpty()}",
            )
        }
        val query = str(input?.get("query")) ?: rawTitle
        return ToolRowPresentation(icon = "fetch", verb = "Search", primary = compactSearchQuery(query), primaryKind = "code", secondary = "web")
    }
    if (rawToolName.equals("WebSearch", ignoreCase = true) || rawToolName.equals("web_search", ignoreCase = true) || rawTitle.startsWith("网页搜索")) {
        val query = str(input?.get("query")) ?: rawTitle.removePrefix("网页搜索").trim()
        return ToolRowPresentation(icon = "fetch", verb = "Search", primary = compactSearchQuery(query.ifEmpty { rawTitle }), primaryKind = "code", secondary = "web")
    }

    // 7. Shell command
    if (command != null) {
        if (actions.isNotEmpty() && actions.all { str(it["type"]) == "listFiles" }) {
            val targets = actions.mapNotNull { str(it["path"]) }.distinct()
            val primary = when {
                targets.size == 1 -> compactSearchScope(targets[0], root) ?: "."
                targets.size > 1 -> formatShortTargetList(shortFileLabelsList(targets), 2)
                else -> "."
            }
            return ToolRowPresentation(icon = "read", verb = "List", primary = primary, primaryKind = "code")
        }
        if (actions.size == 1 && str(actions[0]["type"]) == "search") {
            val query = str(actions[0]["query"])
            val scope = compactSearchScope(str(actions[0]["path"]), root)
            if (query != null) {
                return ToolRowPresentation(icon = "search", verb = "Search", primary = compactSearchQuery(query), primaryKind = "code", secondary = scope)
            }
        }
        return presentShellCommand(rawCommand, diffPaths, root, skipLeadingSegments)
    }

    // 8. Native Search / Glob / Grep / List
    if (kind == "search" || SEARCH_TITLE_RE.containsMatchIn(rawTitle)) {
        val rawTargetDir = str(input?.get("target_directory")) ?: str(input?.get("path")) ?: locations.firstOrNull()?.path
        if (LIST_TITLE_RE.containsMatchIn(rawTitle)) {
            val dir = rawTargetDir ?: rawTitle.replace(LIST_TITLE_PREFIX_RE, "").trim().takeIf { it.isNotEmpty() }
            return ToolRowPresentation(icon = "read", verb = "List", primary = compactSearchScope(dir, root) ?: ".", primaryKind = "code")
        }
        val pattern = str(input?.get("pattern")) ?: str(input?.get("glob_pattern")) ?: str(input?.get("query"))
        if (pattern != null) {
            val trimmedPattern = pattern.trim()
            if (GLOB_ALL_RE.matches(trimmedPattern)) {
                return ToolRowPresentation(icon = "read", verb = "List", primary = compactSearchScope(rawTargetDir, root) ?: ".", primaryKind = "code")
            }
            val scope = compactSearchScope(rawTargetDir, root)
            return ToolRowPresentation(icon = "search", verb = "Search", primary = compactSearchQuery(pattern), primaryKind = "code", secondary = scope)
        }
        val stripped = rawTitle.replace(SEARCH_TITLE_PREFIX_RE, "").trim()
        val inMatch = SEARCH_IN_RE.matchEntire(stripped)
        if (inMatch != null) {
            val queryPart = inMatch.groupValues[1].trim()
            if (GLOB_ALL_RE.matches(queryPart)) {
                return ToolRowPresentation(icon = "read", verb = "List", primary = compactSearchScope(inMatch.groupValues[2], root) ?: ".", primaryKind = "code")
            }
            val scope = compactSearchScope(inMatch.groupValues[2], root)
            return ToolRowPresentation(icon = "search", verb = "Search", primary = compactSearchQuery(queryPart), primaryKind = "code", secondary = scope)
        }
        if (GLOB_ALL_RE.matches(stripped)) {
            return ToolRowPresentation(icon = "read", verb = "List", primary = compactSearchScope(rawTargetDir, root) ?: ".", primaryKind = "code")
        }
        val scope = compactSearchScope(rawTargetDir, root)
        return ToolRowPresentation(icon = "search", verb = "Search", primary = compactSearchQuery(stripped.ifEmpty { rawTitle }), primaryKind = "code", secondary = scope)
    }

    // 9. Workflow tools
    when (kind) {
        "plan" -> return ToolRowPresentation(icon = "plan", verb = "Plan", primary = rawTitle.ifEmpty { fallbackTitle }, primaryKind = "prose")
        "question" -> return ToolRowPresentation(icon = "question", verb = "Ask", primary = rawTitle.ifEmpty { fallbackTitle }, primaryKind = "prose")
        "message" -> return ToolRowPresentation(icon = "message", verb = "Send", primary = rawTitle.ifEmpty { fallbackTitle }, primaryKind = "prose")
        "switch_mode" -> return ToolRowPresentation(icon = "switch_mode", verb = "Mode", primary = rawTitle.ifEmpty { fallbackTitle }, primaryKind = "prose")
        "image_generation" -> return ToolRowPresentation(icon = "image", verb = "Image", primary = rawTitle.ifEmpty { fallbackTitle }, primaryKind = "prose")
    }

    // 10. Generic fallback
    return ToolRowPresentation(
        icon = kind.ifEmpty { "other" },
        verb = "Tool",
        primary = stripRoot(rawTitle, root).ifEmpty { fallbackTitle },
        primaryKind = "code",
    )
}

/**
 * Unified 4-slot presentation for a background shell job or background task row.
 * Uses a natural-language title when distinct from the raw command, otherwise summarizes the command.
 */
fun describeJobRow(
    title: String?,
    command: String?,
    root: String? = null,
): ToolRowPresentation {
    val cleanTitle = title?.trim()?.takeIf { it.isNotEmpty() }
    val cleanCommand = command?.trim()?.takeIf { it.isNotEmpty() }
    if (cleanTitle != null && !isCommandTitle(stripRoot(cleanTitle, root), cleanCommand?.let { stripRoot(it, root) })) {
        return ToolRowPresentation(icon = "execute", verb = "Run", primary = cleanTitle, primaryKind = "prose")
    }
    if (cleanCommand != null) return presentShellCommand(cleanCommand, emptyList(), root)
    return ToolRowPresentation(icon = "execute", verb = "Run", primary = cleanTitle ?: "shell", primaryKind = "code")
}

/** One-line plain string for search-in-page or non-rich surfaces. */
fun formatToolPresentationText(p: ToolRowPresentation): String =
    listOfNotNull(p.verb, p.prefix, p.primary, p.secondary, p.lineRange).joinToString(" ")
