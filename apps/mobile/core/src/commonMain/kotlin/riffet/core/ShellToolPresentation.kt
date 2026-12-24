package riffet.core

/*
 * Presentation of shell command families for tool rows: inline python/node scripts, heredoc file
 * writes, search/git/gh/runner segments and the shell command orchestrator. Pure display logic
 * (Kotlin port of packages/timeline/src/shellToolPresentation.ts).
 */

internal val SCRIPT_API_RE = Regex("\\b(?:Path|open|readFileSync|writeFileSync|readFile|writeFile|connect|glob|unlink|remove|stat)\\s*\\(\\s*[rfbu]?(['\"])([^'\"\\n]{2,180})\\1")
internal val SCRIPT_LITERAL_RE = Regex("(['\"])((?:~/)?[A-Za-z0-9_./-]+\\.[A-Za-z0-9]{1,12})\\1")
internal val FILE_EXT_RE = Regex("\\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|mdx|mdc|swift|kt|kts|py|rb|go|rs|sh|zsh|bash|yml|yaml|toml|po|xcstrings|plist|xml|html|css|sql|sqlite|db|log|txt|tgz|gz|zip|tar|csv|env|lock)$", RegexOption.IGNORE_CASE)
internal val NON_FILE_LITERAL_RE = Regex("^(?:utf-?8|ascii|latin-?1|r|w|rb|wb|a|ab)$", RegexOption.IGNORE_CASE)
internal val COMMENT_LINE_RE = Regex("^(?:#|//)\\s*(.+)$")
internal val CODING_HEADER_RE = Regex("^coding[:=]", RegexOption.IGNORE_CASE)
internal val IMPORT_STMT_RE = Regex("^(?:import|from)\\s+\\S+")

internal val PATH_SPLIT_RE = Regex("[\\\\/]")
internal val RUNNER_VALUE_FLAG_RE = Regex("^(?:-C|--cwd|--prefix|--pack-destination|--reporter|--config)$")
internal val SEARCH_LONG_VALUE_FLAG_RE = Regex("^--(?:glob|iglob|type|type-not|include|exclude|max-count|max-depth|max-columns|max-columns-duration|context|after-context|before-context|file|ignore-file|color|encoding|sort|sortr|threads|field-match-separator|path-separator|colorscheme|replace|column)$")
internal val FIND_NAME_FLAG_RE = Regex("^-(?:i?name|i?path|i?regex)$")

internal val GH_REPO_PREFIX_RE = Regex("^/?repos/[^/]+/[^/]+/")
internal val GH_NUM_SEG_RE = Regex("/\\d+(?=/|$)")
internal val GH_HEX_SEG_RE = Regex("/[0-9a-f]{12,}(?=/|$)", RegexOption.IGNORE_CASE)
internal val GH_API_VALUE_FLAGS = setOf("-X", "--method", "-q", "--jq", "-H", "--header", "-f", "-F", "--raw-field", "--field", "--input", "--hostname", "--cache", "-t", "--template", "-p", "--preview")

internal val SED_QUIET_FLAG_RE = Regex("^-[a-z]*n")

internal val COMMAND_SUBSTITUTION_RE = Regex("^[\"']?\\$\\(")

internal val INLINE_RUNTIMES = setOf("python", "python3", "node", "ruby", "perl", "tsx", "bun", "deno")

internal val RUNNER_TOOLS = setOf(
    "pnpm", "npm", "yarn", "bun", "npx", "pnpx", "cargo", "go", "swift", "xcodebuild",
    "gradle", "gradlew", "pytest", "vitest", "jest", "make", "docker", "kubectl", "uv", "poetry", "pip", "pip3",
)

internal fun looksLikeFilePath(value: String): Boolean {
    if (value.length < 3 || value.startsWith("/dev/") || URL_SCHEME_RE.containsMatchIn(value)) return false
    if (NON_FILE_LITERAL_RE.matches(value)) return false
    if ('/' in value) return !value.any { it.isWhitespace() }
    return FILE_EXT_RE.containsMatchIn(value)
}

internal fun extractScriptFiles(body: String, root: String?): List<String> {
    val candidates = ArrayList<String>()
    for (match in SCRIPT_API_RE.findAll(body)) {
        val candidate = match.groupValues[2].trim()
        if (looksLikeFilePath(candidate)) candidates += candidate
    }
    if (candidates.isEmpty()) {
        for (match in SCRIPT_LITERAL_RE.findAll(body)) {
            // Check segments without making the regex recurse for every slash.
            val candidate = match.groupValues[2]
            if ("//" in candidate || candidate.lastIndexOf('.') <= candidate.lastIndexOf('/') + 1) continue
            if (looksLikeFilePath(candidate)) candidates += candidate
        }
    }
    val seen = HashSet<String>()
    val unique = ArrayList<String>()
    for (raw in candidates) {
        val clean = stripRoot(raw, root)
        if (seen.add(clean)) unique += clean
    }
    return unique
}

internal fun extractScriptComment(body: String): String? {
    val lines = body.lineSequence().map { it.trim() }.filter { it.isNotEmpty() }.take(2).toList()
    for (line in lines) {
        if (line.startsWith("#!")) continue
        val match = COMMENT_LINE_RE.matchEntire(line)
        if (match != null) {
            val note = cleanLabel(match.groupValues[1])
            if (note.length in 4..72 && !CODING_HEADER_RE.containsMatchIn(note)) return note
        }
        break
    }
    return null
}

internal data class InlineScript(val body: String, val lines: Int)

internal fun parseInlineScript(
    program: String,
    chosenSegment: String,
    words: List<String>,
    fullCommand: String,
): InlineScript? {
    if (program !in INLINE_RUNTIMES) return null
    val heredoc = findUnquotedHeredoc(chosenSegment)
    if (heredoc != null) {
        val markerIdx = fullCommand.indexOf(heredoc.raw).coerceAtLeast(0)
        val firstNl = fullCommand.indexOf('\n', markerIdx)
        if (firstNl >= 0) {
            val rest = fullCommand.substring(firstNl + 1)
            val endMatch = Regex("(?:^|\\r?\\n)[ \\t]*${Regex.escape(heredoc.marker)}(?:\\r?\\n|$)").find(rest)
            val body = (if (endMatch != null) rest.substring(0, endMatch.range.first) else rest).trim()
            val lines = if (body.isEmpty()) 0 else body.split(LINE_BREAK_RE).size
            return InlineScript(body, lines)
        }
        return InlineScript("", 0)
    }
    val flagIdx = words.indexOfFirst { it == "-c" || it == "-e" || it == "--eval" }
    if (flagIdx > 0) {
        var rawBody = words.getOrNull(flagIdx + 1)
        if ('\n' in fullCommand) {
            for (fullSeg in splitChainedCommands(fullCommand)) {
                val fullWords = shellWords(cleanSegment(fullSeg))
                if (programOf(fullWords.firstOrNull()) != program) continue
                val fullFlagIdx = fullWords.indexOfFirst { it == "-c" || it == "-e" || it == "--eval" }
                if (fullFlagIdx > 0 && fullFlagIdx + 1 < fullWords.size) {
                    rawBody = fullWords[fullFlagIdx + 1]
                    break
                }
            }
        }
        if (rawBody != null) {
            val body = rawBody.trim()
            val lines = if (body.isEmpty()) 0 else body.split(LINE_BREAK_RE).size
            return InlineScript(body, lines)
        }
    }
    return null
}

internal fun shortFileLabelsList(paths: List<String>): List<String> {
    val split = paths.map { it.split(PATH_SPLIT_RE).filter { part -> part.isNotEmpty() } }
    val baseCounts = HashMap<String, Int>()
    for (parts in split) {
        val base = parts.lastOrNull().orEmpty()
        baseCounts[base] = (baseCounts[base] ?: 0) + 1
    }
    return split.mapIndexed { index, parts ->
        val base = parts.lastOrNull() ?: return@mapIndexed paths[index]
        if ((baseCounts[base] ?: 0) <= 1 || parts.size <= 1) base else parts.takeLast(2).joinToString("/")
    }
}

internal fun formatShortTargetList(items: List<String>, limit: Int = 2): String =
    if (items.size <= limit) items.joinToString(", ")
    else "${items.take(limit).joinToString(", ")} +${items.size - limit}"

internal fun presentInlineScript(
    program: String,
    script: InlineScript,
    diffPaths: List<String>,
    extraCommands: Int?,
    root: String?,
): ToolRowPresentation {
    // Tier 1: observed file edits -> Edit
    if (diffPaths.isNotEmpty()) {
        if (diffPaths.size == 1) {
            val display = compactDisplayPath(diffPaths[0], root)
            return ToolRowPresentation(
                icon = "edit", verb = "Edit", prefix = program, primary = display, primaryKind = "path",
                extraCommands = extraCommands, mergeKey = if (extraCommands == null) "edit:$program:${diffPaths[0]}" else null,
            )
        }
        val labels = shortFileLabelsList(diffPaths)
        return ToolRowPresentation(
            icon = "edit", verb = "Edit", prefix = program,
            primary = labels.take(2).joinToString(", "), primaryKind = "code",
            extraFiles = if (diffPaths.size > 2) diffPaths.size - 2 else null,
            extraCommands = extraCommands,
        )
    }
    // Tier 2: meaningful leading comment
    extractScriptComment(script.body)?.let { note ->
        return ToolRowPresentation(
            icon = "execute", verb = "Run", prefix = program, primary = note, primaryKind = "prose",
            extraCommands = extraCommands,
        )
    }
    // Tier 3: static scan of file references
    val files = extractScriptFiles(script.body, root)
    if (files.size == 1) {
        return ToolRowPresentation(
            icon = "execute", verb = "Run", prefix = program, primary = compactDisplayPath(files[0], root),
            primaryKind = "path", extraCommands = extraCommands,
            mergeKey = if (extraCommands == null) "script:$program:${files[0]}" else null,
        )
    }
    if (files.size > 1) {
        val labels = shortFileLabelsList(files)
        return ToolRowPresentation(
            icon = "execute", verb = "Run", prefix = program, primary = labels.take(2).joinToString(", "),
            primaryKind = "code", extraFiles = if (files.size > 2) files.size - 2 else null,
            extraCommands = extraCommands,
        )
    }
    // Tier 4: short one-liner
    if (script.lines <= 1 && script.body.isNotEmpty()) {
        val statements = script.body.split(';').map { it.trim() }.filter { it.isNotEmpty() }
        val nonImports = statements.filterNot { IMPORT_STMT_RE.containsMatchIn(it) }
        val expr = cleanLabel((nonImports.ifEmpty { statements }).joinToString("; "))
        val isFragment = expr.contains("<<") || COMMAND_SUBSTITUTION_RE.containsMatchIn(expr)
        if (expr.isNotEmpty() && expr.length <= 32 && !isFragment) {
            return ToolRowPresentation(
                icon = "execute", verb = "Run", prefix = program, primary = expr, primaryKind = "code",
                extraCommands = extraCommands,
            )
        }
    }
    // Tier 5: fallback line count
    return ToolRowPresentation(
        icon = "execute", verb = "Run", primary = program, primaryKind = "code",
        lineCount = if (script.lines > 1) script.lines else null,
        extraCommands = extraCommands,
    )
}

internal fun presentSearchSegment(
    program: String,
    args: List<String>,
    extraCommands: Int?,
    root: String?,
): ToolRowPresentation? {
    val shortVal = when (program) {
        "rg" -> "efgtTABCmMjEr"
        "fd" -> "etEdSocj"
        else -> "efABCmdD"
    }
    if (program == "find") {
        val start = args.indexOfFirst { it.startsWith("-") || it == "!" || it == "(" }
        val paths = if (start < 0) args else args.subList(0, start)
        val names = ArrayList<String>()
        for (idx in args.indices) {
            if (FIND_NAME_FLAG_RE.matches(args[idx]) && idx + 1 < args.size) names += args[idx + 1]
        }
        val scope = compactSearchScope(paths.firstOrNull { it != "." && it != "./" }, root)
        if (names.isEmpty()) {
            return ToolRowPresentation(
                icon = "read", verb = "List", primary = scope ?: ".", primaryKind = "code",
                extraCommands = extraCommands,
            )
        }
        return ToolRowPresentation(
            icon = "search", verb = "Search", primary = compactSearchQuery(names.joinToString("|")),
            primaryKind = "code", secondary = scope, extraCommands = extraCommands,
        )
    }
    val patterns = ArrayList<String>()
    val operands = ArrayList<String>()
    var listFiles = false
    var i = 0
    while (i < args.size) {
        val arg = args[i]
        if (arg == "--files") {
            listFiles = true
            i += 1
            continue
        }
        if (arg == "--") {
            operands.addAll(args.drop(i + 1))
            break
        }
        if (arg == "-e" || arg == "--regexp") {
            if (i + 1 < args.size) patterns += args[i + 1]
            i += 2
            continue
        }
        if (arg.startsWith("--regexp=")) {
            patterns += arg.removePrefix("--regexp=")
            i += 1
            continue
        }
        if (arg.startsWith("--")) {
            if ('=' !in arg && SEARCH_LONG_VALUE_FLAG_RE.matches(arg)) i += 2 else i += 1
            continue
        }
        if (arg.startsWith("-") && arg.length > 1) {
            val last = arg.last()
            if (arg.length == 2 && last in shortVal) i += 2 else i += 1
            continue
        }
        operands += arg
        i += 1
    }
    if (listFiles) {
        val scope = compactSearchScope(operands.firstOrNull(), root)
        return ToolRowPresentation(
            icon = "read", verb = "List", primary = scope ?: ".",
            primaryKind = "code", extraCommands = extraCommands,
        )
    }
    val query = if (patterns.isNotEmpty()) patterns.joinToString("|") else operands.removeFirstOrNull() ?: return null
    val scope = compactSearchScope(operands.firstOrNull(), root)
    return ToolRowPresentation(
        icon = "search", verb = "Search", primary = compactSearchQuery(query), primaryKind = "code",
        secondary = scope, extraCommands = extraCommands,
    )
}

internal fun presentGitSegment(
    args: List<String>,
    fetchRef: String?,
    extraCommands: Int?,
    root: String?,
): ToolRowPresentation {
    val sub = gitSubcommand(args)
    if (sub.name.isEmpty()) {
        return ToolRowPresentation(icon = "git", verb = "Git", primary = "git", primaryKind = "code", extraCommands = extraCommands)
    }
    val subLabel = (listOf(sub.name) + sub.modifiers.take(1)).joinToString(" ")
    val cleanedOps = sub.operands
        .map { op -> if (op == "FETCH_HEAD" && fetchRef != null) fetchRef else stripRoot(op, root) }
        .filter { it.isNotEmpty() && it != "." }
    var secondary: String? = when {
        cleanedOps.size == 1 -> {
            val op = cleanedOps[0]
            if ('/' in op && !op.startsWith("refs/")) compactDisplayPath(op, root) else op
        }
        cleanedOps.size > 1 -> formatShortTargetList(shortFileLabelsList(cleanedOps), 2)
        else -> null
    }
    if (secondary != null && secondary.length > 44) secondary = "${secondary.take(42)}…"
    return ToolRowPresentation(
        icon = "git", verb = "Git", primary = subLabel, primaryKind = "code",
        secondary = secondary, extraCommands = extraCommands,
        mergeKey = if (extraCommands == null) "git:$subLabel:${secondary.orEmpty()}" else null,
    )
}

internal fun presentGhSegment(args: List<String>, extraCommands: Int?): ToolRowPresentation {
    val sub = args.firstOrNull().orEmpty()
    if (sub == "api") {
        var endpoint = ""
        var i = 1
        while (i < args.size) {
            val arg = args[i]
            if (arg in GH_API_VALUE_FLAGS) { i += 2; continue }
            if (arg.startsWith("-")) { i += 1; continue }
            endpoint = arg
            break
        }
        val shortEndpoint = endpoint.replace(GH_REPO_PREFIX_RE, "")
        val generalized = shortEndpoint.replace(GH_NUM_SEG_RE, "/…").replace(GH_HEX_SEG_RE, "/…")
        return ToolRowPresentation(
            icon = "execute", verb = "Run", primary = "gh api", primaryKind = "code",
            secondary = shortEndpoint.ifEmpty { null },
            extraCommands = extraCommands,
            mergeKey = if (extraCommands == null && shortEndpoint.isNotEmpty()) "gh-api:$generalized" else null,
            mergedSecondary = if (generalized != shortEndpoint) generalized else null,
        )
    }
    val rest = args.drop(1).filter { !it.startsWith("-") }
    val subCmd = when {
        rest.isNotEmpty() -> "gh $sub ${rest[0]}"
        sub.isNotEmpty() -> "gh $sub"
        else -> "gh"
    }
    val arg = rest.getOrNull(1)
    return ToolRowPresentation(
        icon = "execute", verb = "Run", primary = subCmd, primaryKind = "code",
        secondary = arg, extraCommands = extraCommands,
        mergeKey = if (extraCommands == null) "gh:$subCmd:${arg.orEmpty()}" else null,
    )
}

internal fun presentRunnerSegment(
    program: String,
    args: List<String>,
    extraCommandsIn: Int?,
    root: String?,
): ToolRowPresentation {
    val kept = ArrayList<String>()
    var testFilter: String? = null
    var extraCommands = extraCommandsIn
    var i = 0
    while (i < args.size) {
        val arg = args[i]
        if ((arg == "--tests" || arg == "-k") && i + 1 < args.size) {
            testFilter = args[i + 1].replace(EDGE_QUOTES_RE, "")
            i += 2
            continue
        }
        if (RUNNER_VALUE_FLAG_RE.matches(arg)) { i += 2; continue }
        if (arg.startsWith("--")) { i += 1; continue }
        if (arg.startsWith("-") && arg.length <= 3) { i += 1; continue }
        kept += stripRoot(arg, root)
        i += 1
    }
    var primary = program
    var secondary: String? = null
    var extraFiles: Int? = null
    if (program == "npx" || program == "pnpx") {
        val tool = kept.removeFirstOrNull()
        val sub = kept.removeFirstOrNull()
        primary = listOfNotNull(tool, sub).joinToString(" ").ifEmpty { program }
        secondary = kept.firstOrNull()?.let { compactDisplayPath(it, root) }
        if (kept.size > 1) extraFiles = kept.size - 1
    } else if (kept.isNotEmpty()) {
        val sub1 = kept[0]
        val sub2 = kept.getOrNull(1)?.takeIf { '/' !in it && '.' !in it && !it.startsWith(":") && it.length <= 16 }
        primary = if (sub2 != null) "$program $sub1 $sub2" else "$program $sub1"
        val rest = kept.drop(if (sub2 != null) 2 else 1)
        if (testFilter != null) {
            secondary = if ('.' in testFilter) testFilter.substringAfterLast('.') else testFilter
            if (rest.isNotEmpty()) extraCommands = (extraCommands ?: 0) + rest.size
        } else if (rest.isNotEmpty()) {
            secondary = if ('/' in rest[0]) compactDisplayPath(rest[0], root) else rest[0]
            if (rest.size > 1) extraFiles = rest.size - 1
        }
    }
    if (secondary != null && secondary.length > 44) secondary = "${secondary.take(42)}…"
    return ToolRowPresentation(
        icon = "execute", verb = "Run", primary = primary, primaryKind = "code",
        secondary = secondary, extraFiles = extraFiles, extraCommands = extraCommands,
        mergeKey = if (extraCommands == null && extraFiles == null) "run:$primary:${secondary.orEmpty()}" else null,
    )
}

internal fun presentShellCommand(
    rawCommand: String,
    diffPaths: List<String>,
    root: String?,
    skipLeadingSegments: Int = 0,
): ToolRowPresentation {
    val full = normalizeShellCommand(rawCommand, root)
    val headline = commandHeadline(full)
    val leadSegments = commandLeadSegments(rawCommand, root)
    val rawSegments = if (skipLeadingSegments > 0) leadSegments.drop(skipLeadingSegments) else leadSegments
    var activeSegments = stripLeadingPrologue(rawSegments.filter { seg ->
        val words = shellWords(cleanSegment(seg))
        words.isNotEmpty() && programOf(words.firstOrNull()) !in SILENT_PROGRAMS
    })
    if (activeSegments.isEmpty() || activeSegments.all { isPrimaryFillerSegment(it) }) {
        val later = meaningfulSegmentsAfterHeadline(full)
        if (later.isNotEmpty()) activeSegments = later
    }
    if (activeSegments.isEmpty()) {
        return ToolRowPresentation(icon = "execute", verb = "Run", primary = headline.take(48), primaryKind = "code")
    }
    val extraCommands = if (activeSegments.size > 1) activeSegments.size - 1 else null
    val picked = pickPrimarySegment(activeSegments)
    val cleaned = cleanSegment(picked.primary)
    val words = shellWords(cleaned)
    val program = programOf(words.firstOrNull())
    val args = words.drop(1)

    // 1. Inline scripts (`python3 - <<'PY'`, `python3 -c`, `node -e`)
    parseInlineScript(program, picked.primary, words, full)?.let { script ->
        return presentInlineScript(program, script, diffPaths, extraCommands, root)
    }
    // 2. Git commands
    if (program == "git") return presentGitSegment(args, picked.fetchRef, extraCommands, root)
    // 3. GitHub CLI
    if (program == "gh") return presentGhSegment(args, extraCommands)
    // 4. Search commands
    if (program in setOf("rg", "grep", "egrep", "fgrep", "find", "fd", "fdfind")) {
        presentSearchSegment(program, args, extraCommands, root)?.let { return it }
    }
    // 4b. Heredoc file writes (`cat > file <<'EOF'`, `tee file <<EOF`): the artifact is the redirect
    //     target (cat) or first positional file (tee); the delimiter is syntax, not a path.
    if ((program == "cat" || program == "tee") && findUnquotedHeredoc(picked.primary) != null) {
        val outFile = if (program == "cat") {
            extractOutputRedirectTarget(picked.primary)
        } else {
            args.firstOrNull { !it.startsWith("-") }
        }
        if (outFile != null) {
            val target = compactDisplayPath(outFile, root)
            return ToolRowPresentation(
                icon = "edit", verb = "Write", primary = target, primaryKind = "path",
                extraCommands = extraCommands,
                mergeKey = if (extraCommands == null) "write:$target" else null,
            )
        }
    }
    // 5. File reading commands
    if (program in setOf("cat", "head", "tail", "nl", "less") ||
        (program == "sed" && args.any { it == "-n" || SED_QUIET_FLAG_RE.matches(it) })
    ) {
        val files = args.filter { isConcreteFileArg(it, program) }
        if (files.size == 1) {
            return ToolRowPresentation(
                icon = "read", verb = "Read", primary = compactDisplayPath(files[0], root),
                primaryKind = "path", extraCommands = extraCommands,
            )
        }
        if (files.size > 1) {
            return ToolRowPresentation(
                icon = "read", verb = "Read", primary = formatShortTargetList(shortFileLabelsList(files), 2),
                primaryKind = "code", extraCommands = extraCommands,
            )
        }
    }
    // 6. Directory listings
    if (program == "ls" || program == "tree") {
        val positional = args.filter { !it.startsWith("-") }
        if (positional.isEmpty()) {
            return ToolRowPresentation(
                icon = "read", verb = "List", primary = ".",
                primaryKind = "code", extraCommands = extraCommands,
            )
        }
        val concrete = positional.filter { !it.contains("\$(") && !it.contains('`') && !it.startsWith("<(") }
        if (concrete.isNotEmpty()) {
            return ToolRowPresentation(
                icon = "read", verb = "List",
                primary = compactSearchScope(concrete.first(), root) ?: ".",
                primaryKind = "code", extraCommands = extraCommands,
            )
        }
        // Only substitution args (`ls $(dirname …)`): fall through to the generic Run label.
    }
    // 7. Package managers, test runners & build tools
    if (program in RUNNER_TOOLS) return presentRunnerSegment(program, args, extraCommands, root)
    // 7b. SQLite CLI
    if (program == "sqlite3") {
        val positional = args.filter { !it.startsWith("-") }
        val db = positional.firstOrNull()
        val sql = positional.getOrNull(1)?.trim()
        val shortSql = sql?.takeIf { it.startsWith(".") && it.length <= 20 }
        val target = db?.let { compactDisplayPath(it, root) }
        return if (target != null) {
            ToolRowPresentation(
                icon = "execute", verb = "Run", prefix = "sqlite3", primary = target, primaryKind = "path",
                secondary = shortSql, extraCommands = extraCommands,
                mergeKey = if (extraCommands == null) "sqlite3:${stripRoot(db, root)}:${shortSql.orEmpty()}" else null,
            )
        } else {
            ToolRowPresentation(
                icon = "execute", verb = "Run", primary = "sqlite3", primaryKind = "code",
                secondary = shortSql, extraCommands = extraCommands,
            )
        }
    }
    // 8. Script file invocation
    if (program in INLINE_RUNTIMES && args.firstOrNull()?.startsWith("-") == false) {
        val arg1 = args.getOrNull(1)?.takeIf { !it.startsWith("-") }
        return ToolRowPresentation(
            icon = "execute", verb = "Run", prefix = program, primary = compactDisplayPath(args[0], root),
            primaryKind = "path", secondary = arg1, extraCommands = extraCommands,
        )
    }
    // 9. Cleaned fallback
    val compact = cleanLabel(cleaned)
    return ToolRowPresentation(
        icon = "execute", verb = "Run",
        primary = if (compact.length > 56) "${compact.take(54)}…" else compact,
        primaryKind = "code", extraCommands = extraCommands,
    )
}
