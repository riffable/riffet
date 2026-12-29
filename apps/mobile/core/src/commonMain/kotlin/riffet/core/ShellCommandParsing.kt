package riffet.core

/*
 * Shell command parsing for tool-row summaries: quote-aware chain splitting, word tokenization,
 * redirection/assignment/heredoc cleanup, prologue/segment role detection, git subcommand parsing
 * and run-common prologue detection. Pure JVM/core logic shared by all clients (Kotlin port of
 * packages/timeline/src/shellCommandParsing.ts).
 */

internal val REDIR_OP_RE = Regex("^(?:\\d*>>?|&>>?)")
internal val FORMAT_PIPE_RE = Regex("^(?:tail|head|sed|awk|cut|sort|uniq|wc|tr|tee|jq|cat|less|more|column|xargs|nl|fold|fmt|grep|rg)\\b")
internal val HEREDOC_OP_RE = Regex("^<<-?\\s*\\\\?['\"]?([A-Za-z_][A-Za-z0-9_]*)['\"]?")

internal val ROOT_CD_RE = Regex("^cd\\s+\\.?\\s*(?:&&|;)\\s*")
internal val SHELL_WRAPPER_RE = Regex("^(?:/(?:usr/)?bin/)?(?:z|ba|da|k|a)?sh\\s+-[a-z]*c\\s+([\\s\\S]+)$")

internal val ENV_ASSIGNMENT_RE = Regex("[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|\"[^\"]*\"|\\S*)\\s+")

internal val NUMERIC_RE = Regex("^\\d+$")
internal val SED_PRINT_RE = Regex("^\\d+(?:,\\d+)?p;?$")

internal val ESCAPED_QUOTE_RE = Regex("\\\\([\"'\\\\])")

internal val LOG_COUNT_FLAG_RE = Regex("^-\\d+$")

internal val LINE_BREAK_RE = Regex("\\r?\\n")

internal val SILENT_PROGRAMS = setOf("cd", "echo", "printf", "true", ":", "pwd", "export", "set", "unset", "umask")

internal val GIT_ACTION_PRIORITY = setOf("merge", "rebase", "commit", "push", "pull", "cherry-pick", "checkout", "switch", "reset", "tag", "stash")
internal val GIT_GLOBAL_VALUE_FLAGS = setOf("-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env")
internal val GIT_NOISE_FLAGS = setOf(
    "--quiet", "-q", "--no-tags", "--no-edit", "--short", "-s", "--branch", "-b", "-uall", "--porcelain",
    "--reset-author", "--no-verify", "--no-pager", "--no-ext-diff", "--no-color", "--color=never",
)

internal fun unwrapShell(raw: String): String {
    val trimmed = raw.trim()
    val match = SHELL_WRAPPER_RE.matchEntire(trimmed) ?: return trimmed
    val inner = match.groupValues[1].trim()
    if (inner.length >= 2 && ((inner.startsWith("'") && inner.endsWith("'")) || (inner.startsWith("\"") && inner.endsWith("\"")))) {
        return inner.substring(1, inner.length - 1).replace(ESCAPED_QUOTE_RE, "$1")
    }
    return inner
}

/*
 * Shell scanning keeps quote and look-ahead state as plain `Char`, never `Char?`: Kotlin/Native 2.4.20
 * release builds devirtualize `==` on a boxed `Char` wrongly and abort with "Unexpected receiver
 * type: kotlin.Char" (debug builds and the JVM are unaffected).
 */
internal const val NO_QUOTE = '\u0000'

internal fun CharSequence.charOr(index: Int): Char = if (index in indices) this[index] else NO_QUOTE

internal fun splitChainedCommands(headline: String): List<String> {
    val parts = ArrayList<String>()
    val current = StringBuilder()
    var quote = NO_QUOTE
    var parenDepth = 0
    var i = 0
    while (i < headline.length) {
        val ch = headline[i]
        if (quote == '\'') {
            current.append(ch)
            if (ch == '\'') quote = NO_QUOTE
            i += 1
            continue
        }
        if (ch == '\\' && i + 1 < headline.length) {
            current.append(ch).append(headline[i + 1])
            i += 2
            continue
        }
        if (quote == '"') {
            current.append(ch)
            if (ch == '"') quote = NO_QUOTE
            i += 1
            continue
        }
        if (ch == '\'' || ch == '"') {
            quote = ch
            current.append(ch)
            i += 1
            continue
        }
        if (ch == '(') parenDepth += 1
        else if (ch == ')' && parenDepth > 0) parenDepth -= 1
        if (parenDepth == 0) {
            val next = headline.charOr(i + 1)
            if (ch == ';') {
                val seg = current.toString().trim()
                if (seg.isNotEmpty()) parts += seg
                current.clear()
                i += 1
                continue
            }
            if ((ch == '&' && next == '&') || (ch == '|' && next == '|')) {
                val seg = current.toString().trim()
                if (seg.isNotEmpty()) parts += seg
                current.clear()
                i += 2
                continue
            }
        }
        current.append(ch)
        i += 1
    }
    val tail = current.toString().trim()
    if (tail.isNotEmpty()) parts += tail
    return parts
}

internal fun shellWords(segment: String): List<String> {
    val words = ArrayList<String>()
    val current = StringBuilder()
    var quote = NO_QUOTE
    var hasWord = false
    var i = 0
    while (i < segment.length) {
        val ch = segment[i]
        if (quote == '\'') {
            if (ch == '\'') quote = NO_QUOTE else current.append(ch)
            i += 1
            continue
        }
        if (quote == '"') {
            if (ch == '\\' && i + 1 < segment.length && segment[i + 1] in "\"\\$`") {
                current.append(segment[i + 1])
                i += 2
                continue
            }
            if (ch == '"') quote = NO_QUOTE else current.append(ch)
            i += 1
            continue
        }
        if (ch == '\\' && i + 1 < segment.length) {
            current.append(segment[i + 1])
            hasWord = true
            i += 2
            continue
        }
        // Keep an unquoted command substitution (`$(…)` / `$((…))`) as one word.
        if (ch == '$' && segment.charOr(i + 1) == '(') {
            var j = i + 2
            var depth = 1
            var substQuote = NO_QUOTE
            while (j < segment.length && depth > 0) {
                val c = segment[j]
                if (substQuote == '\'') { if (c == '\'') substQuote = NO_QUOTE; j += 1; continue }
                if (substQuote == '"') {
                    if (c == '"') substQuote = NO_QUOTE else if (c == '\\' && j + 1 < segment.length) j += 1
                    j += 1
                    continue
                }
                if (c == '\'' || c == '"') { substQuote = c; j += 1; continue }
                if (c == '(') depth += 1
                else if (c == ')') { depth -= 1; if (depth == 0) { j += 1; break } }
                j += 1
            }
            current.append(segment.substring(i, j))
            hasWord = true
            i = j
            continue
        }
        if (ch == '\'' || ch == '"') {
            quote = ch
            hasWord = true
            i += 1
            continue
        }
        if (ch.isWhitespace()) {
            if (hasWord) {
                words += current.toString()
                current.clear()
                hasWord = false
            }
            i += 1
            continue
        }
        current.append(ch)
        hasWord = true
        i += 1
    }
    if (hasWord) words += current.toString()
    return words
}

internal fun findTopLevelPipe(text: String): Int {
    var quote = NO_QUOTE
    var depth = 0
    var i = 0
    while (i < text.length) {
        val ch = text[i]
        if (quote == '\'') { if (ch == '\'') quote = NO_QUOTE; i += 1; continue }
        if (ch == '\\') { i += 2; continue }
        if (quote == '"') { if (ch == '"') quote = NO_QUOTE; i += 1; continue }
        if (ch == '\'' || ch == '"') { quote = ch; i += 1; continue }
        if (ch == '(') depth += 1
        else if (ch == ')' && depth > 0) depth -= 1
        if (depth == 0 && ch == '|' && text.charOr(i + 1) != '|' && text.charOr(i - 1) != '|') return i
        i += 1
    }
    return -1
}

/** Strip output redirections (`> file`, `2>/dev/null`, `2>&1`, `&>log`) only outside quotes. */
internal fun stripRedirections(segment: String): String {
    val out = StringBuilder(segment.length)
    var quote = NO_QUOTE
    var i = 0
    while (i < segment.length) {
        val ch = segment[i]
        if (quote == '\'') {
            out.append(ch)
            if (ch == '\'') quote = NO_QUOTE
            i += 1
            continue
        }
        if (ch == '\\' && i + 1 < segment.length) {
            out.append(ch).append(segment[i + 1])
            i += 2
            continue
        }
        if (quote == '"') {
            out.append(ch)
            if (ch == '"') quote = NO_QUOTE
            i += 1
            continue
        }
        if (ch == '\'' || ch == '"') {
            quote = ch
            out.append(ch)
            i += 1
            continue
        }
        val atTokenStart = i == 0 || segment[i - 1].isWhitespace()
        if (atTokenStart) {
            val op = REDIR_OP_RE.find(segment.substring(i))
            if (op != null) {
                var j = i + op.value.length
                if (segment.charOr(j) == '&' && segment.charOr(j + 1).isDigit()) {
                    j += 1
                    while (j < segment.length && segment[j].isDigit()) j += 1
                } else {
                    while (j < segment.length && (segment[j] == ' ' || segment[j] == '\t')) j += 1
                    var targetQuote = NO_QUOTE
                    while (j < segment.length) {
                        val c = segment[j]
                        if (targetQuote == '\'') { j += 1; if (c == '\'') targetQuote = NO_QUOTE; continue }
                        if (c == '\\' && j + 1 < segment.length) { j += 2; continue }
                        if (targetQuote == '"') { j += 1; if (c == '"') targetQuote = NO_QUOTE; continue }
                        if (c == '\'' || c == '"') { targetQuote = c; j += 1; continue }
                        if (c.isWhitespace()) break
                        j += 1
                    }
                }
                i = j
                continue
            }
        }
        out.append(ch)
        i += 1
    }
    return out.toString().trim()
}

/** Remove leading `NAME=value` assignments with balanced quotes/`$()`/`${}` values. */
internal fun stripLeadingAssignments(seg: String): String {
    var i = 0
    var removed = false
    while (true) {
        while (i < seg.length && seg[i].isWhitespace()) i += 1
        if (!ASSIGNMENT_PREFIX_RE.containsMatchIn(seg.substring(i))) break
        removed = true
        val eq = seg.indexOf('=', i)
        i = eq + 1
        var quote = NO_QUOTE
        var depth = 0
        while (i < seg.length) {
            val c = seg[i]
            if (quote == '\'') { if (c == '\'') quote = NO_QUOTE; i += 1; continue }
            if (quote == '"') {
                if (c == '\\' && i + 1 < seg.length) { i += 2; continue }
                if (c == '"') quote = NO_QUOTE
                i += 1
                continue
            }
            if (c == '\'' || c == '"') { quote = c; i += 1; continue }
            if (c == '(' || c == '{') depth += 1
            else if (c == ')' || c == '}') { if (depth > 0) depth -= 1 }
            else if (c.isWhitespace() && depth == 0) break
            i += 1
        }
    }
    return if (removed) seg.substring(i).trim() else seg.trim()
}

internal fun cleanSegment(segment: String): String {
    var out = segment.trim()
    val pipeIndex = findTopLevelPipe(out)
    if (pipeIndex > 0) {
        val right = out.substring(pipeIndex + 1).trim()
        if (FORMAT_PIPE_RE.containsMatchIn(right)) {
            out = out.substring(0, pipeIndex).trim()
        }
    }
    // Drop output redirections like `> /tmp/foo.log 2>&1`, `2>/dev/null`, `1>&2`.
    out = stripRedirections(out)
    // Drop heredoc introducers/delimiters so they are not parsed as file arguments.
    out = stripHeredocIntroducers(out)
    // Drop leading env assignments with balanced values (`FOO=$(… …) npm test` -> `npm test`).
    return stripLeadingAssignments(out)
}

/** True for a literal path arg, excluding flags/stdin/ranges/`$(…)` substitutions. */
internal fun isConcreteFileArg(arg: String, program: String): Boolean {
    if (arg.isEmpty() || arg.startsWith("-") || arg == "-") return false
    if (NUMERIC_RE.matches(arg)) return false
    if (arg.contains("\$(") || arg.contains('`') || arg.startsWith("<")) return false
    if (program == "sed" && SED_PRINT_RE.matches(arg)) return false
    return true
}

internal fun programOf(word: String?): String {
    if (word.isNullOrEmpty()) return ""
    return if ('/' in word) word.substringAfterLast('/') else word
}

internal data class GitSubcommand(val name: String, val modifiers: List<String>, val operands: List<String>)

internal fun gitSubcommand(args: List<String>): GitSubcommand {
    var i = 0
    while (i < args.size) {
        val arg = args[i]
        if (arg in GIT_GLOBAL_VALUE_FLAGS) { i += 2; continue }
        if (arg.startsWith("--git-dir=") || arg.startsWith("--work-tree=") || (arg.startsWith("-C") && arg.length > 2)) {
            i += 1; continue
        }
        if (arg.startsWith("-")) { i += 1; continue }
        break
    }
    val name = args.getOrNull(i).orEmpty()
    val rest = if (i + 1 < args.size) args.subList(i + 1, args.size) else emptyList()
    val modifiers = ArrayList<String>()
    val operands = ArrayList<String>()
    var afterDoubleDash = false
    var j = 0
    while (j < rest.size) {
        val arg = rest[j]
        if (!afterDoubleDash && arg == "--") { afterDoubleDash = true; j += 1; continue }
        if (!afterDoubleDash && arg.startsWith("-")) {
            if (arg in GIT_NOISE_FLAGS || arg.startsWith("--format") || arg.startsWith("--pretty")) { j += 1; continue }
            if (arg == "-n" && rest.getOrNull(j + 1)?.let { NUMERIC_RE.matches(it) } == true) {
                modifiers += "-${rest[j + 1]}"
                j += 2
                continue
            }
            if (LOG_COUNT_FLAG_RE.matches(arg) && name == "log") { modifiers += arg; j += 1; continue }
            if (arg in setOf("--stat", "--amend", "--cached", "--staged", "--hard", "--soft", "--force", "-f")) {
                modifiers += arg
                j += 1
                continue
            }
            if (arg == "-m" && j + 1 < rest.size) { operands += rest[j + 1]; j += 2; continue }
            j += 1
            continue
        }
        operands += arg
        j += 1
    }
    return GitSubcommand(name, modifiers, operands)
}

internal data class PickedSegment(val primary: String, val fetchRef: String?)

/** Pure variable assignment (`PORT=$(… …)`) vs env-prefixed command (`FOO=bar npm test`). */
internal fun isPureAssignmentSegment(segment: String): Boolean {
    val s = segment.trim()
    if (!ASSIGNMENT_PREFIX_RE.containsMatchIn(s)) return false
    var quote = NO_QUOTE
    var depth = 0
    var i = 0
    while (i < s.length) {
        val ch = s[i]
        if (quote == '\'') { if (ch == '\'') quote = NO_QUOTE; i += 1; continue }
        if (ch == '\\' && quote != '"' && i + 1 < s.length) { i += 2; continue }
        if (quote == '"') { if (ch == '"') quote = NO_QUOTE; i += 1; continue }
        if (ch == '\'' || ch == '"') { quote = ch; i += 1; continue }
        if (ch == '(' && s.charOr(i - 1) == '$') depth += 1
        else if (ch == '{' && s.charOr(i - 1) == '$') depth += 1
        else if ((ch == ')' || ch == '}') && depth > 0) depth -= 1
        else if (ch.isWhitespace() && depth == 0) {
            val rest = s.substring(i + 1).trim()
            return rest.isEmpty() || ASSIGNMENT_PREFIX_RE.containsMatchIn(rest)
        }
        i += 1
    }
    return true
}

/** Bare build/action verbs that are real default-target commands, not opaque helpers. */
internal val BARE_ACTION_TOOLS = setOf(
    "make", "gmake", "build", "deploy", "serve", "dev", "start", "stop", "restart", "run",
    "lint", "test", "check", "clean", "install", "release", "ship", "up", "down", "logs",
    "doctor", "format", "typecheck", "bundle", "watch", "publish",
)

/** Filler that should not own the headline when a substantive segment follows. */
internal fun isPrimaryFillerSegment(segment: String): Boolean {
    if (isPureAssignmentSegment(segment)) return true
    val rawWords = shellWords(segment)
    val program = programOf(rawWords.firstOrNull())
    if (program in MARKER_PROGRAMS || program in FLOW_PROGRAMS || program in GUARD_PROGRAMS) return true
    if (rawWords.size == 1 && program.isNotEmpty() && !program.startsWith("-") &&
        program.none { it == '/' || it == '$' || it == '.' || it == '~' } &&
        program !in BARE_ACTION_TOOLS
    ) return true
    return false
}

internal fun pickPrimarySegment(segments: List<String>): PickedSegment {
    var fetchRef: String? = null
    for (seg in segments) {
        val words = shellWords(cleanSegment(seg))
        if (programOf(words.firstOrNull()) == "git") {
            val sub = gitSubcommand(words.drop(1))
            if (sub.name == "fetch") {
                val ref = sub.operands.firstOrNull { it.contains("refs/heads/") || (it != "." && !it.startsWith("-")) }
                if (ref != null) fetchRef = ref.removePrefix("refs/heads/")
            }
        }
    }
    for (seg in segments) {
        val words = shellWords(cleanSegment(seg))
        if (programOf(words.firstOrNull()) == "git") {
            val rest = words.drop(1)
            val sub = gitSubcommand(rest)
            if (sub.name == "tag" && ("--list" in rest || "-l" in rest || sub.operands.isEmpty())) continue
            if (sub.name in GIT_ACTION_PRIORITY) return PickedSegment(seg, fetchRef)
        }
    }
    // Prefer the first substantive segment over a leading marker/flow/assignment/bare helper.
    for (seg in segments) {
        if (!isPrimaryFillerSegment(seg)) return PickedSegment(seg, fetchRef)
    }
    return PickedSegment(segments.first(), fetchRef)
}

internal data class HeredocRef(val marker: String, val raw: String)

internal fun findUnquotedHeredoc(segment: String): HeredocRef? {
    var quote = NO_QUOTE
    var i = 0
    while (i < segment.length) {
        val ch = segment[i]
        if (quote == '\'') { if (ch == '\'') quote = NO_QUOTE; i += 1; continue }
        if (ch == '\\') { i += 2; continue }
        if (quote == '"') { if (ch == '"') quote = NO_QUOTE; i += 1; continue }
        if (ch == '\'' || ch == '"') { quote = ch; i += 1; continue }
        if (ch == '<' && segment.charOr(i + 1) == '<' && segment.charOr(i + 2) != '<') {
            val match = HEREDOC_OP_RE.find(segment.substring(i))
            if (match != null) return HeredocRef(match.groupValues[1], match.value)
        }
        i += 1
    }
    return null
}

/**
 * Remove heredoc/herestring introducers (`<<[-]DELIM`, `<<<WORD`) quote-aware so the delimiter is
 * never parsed as a positional file argument (`cat <<'EOF'` must not become `Read <<EOF`).
 */
internal fun stripHeredocIntroducers(segment: String): String {
    val out = StringBuilder()
    var quote = NO_QUOTE
    var i = 0
    while (i < segment.length) {
        val ch = segment[i]
        if (quote == '\'') { out.append(ch); if (ch == '\'') quote = NO_QUOTE; i += 1; continue }
        if (ch == '\\' && quote != '"' && i + 1 < segment.length) { out.append(ch).append(segment[i + 1]); i += 2; continue }
        if (quote == '"') { out.append(ch); if (ch == '"') quote = NO_QUOTE; i += 1; continue }
        if (ch == '\'' || ch == '"') { quote = ch; out.append(ch); i += 1; continue }
        if (ch == '<' && segment.charOr(i + 1) == '<') {
            if (segment.charOr(i + 2) == '<') {
                var j = i + 3
                while (j < segment.length && segment[j].isWhitespace()) j += 1
                while (j < segment.length && segment[j] !in " \t;|&<>()\n") j += 1
                i = j
                continue
            }
            var j = i + 2
            if (segment.charOr(j) == '-') j += 1
            while (j < segment.length && segment[j].isWhitespace()) j += 1
            if (segment.charOr(j) == '\'' || segment.charOr(j) == '"') {
                val q = segment[j]
                j += 1
                while (j < segment.length && segment[j] != q) j += 1
                if (j < segment.length) j += 1
            } else {
                if (segment.charOr(j) == '\\') j += 1 // `<<\EOF` backslash-quoted delimiter
                while (j < segment.length && (segment[j].isLetterOrDigit() || segment[j] == '_')) j += 1
            }
            out.append(' ')
            i = j
            continue
        }
        out.append(ch)
        i += 1
    }
    return out.toString()
}

/** Target of the first top-level output redirection (`> file` / `>> file`); FD targets ignored. */
internal fun extractOutputRedirectTarget(segment: String): String? {
    var quote = NO_QUOTE
    var i = 0
    while (i < segment.length) {
        val ch = segment[i]
        if (quote == '\'') { if (ch == '\'') quote = NO_QUOTE; i += 1; continue }
        if (ch == '\\' && i + 1 < segment.length) { i += 2; continue }
        if (quote == '"') { if (ch == '"') quote = NO_QUOTE; i += 1; continue }
        if (ch == '\'' || ch == '"') { quote = ch; i += 1; continue }
        if (ch == '>' && segment.charOr(i - 1) != '<' && !segment.charOr(i - 1).isDigit()) {
            var j = i + 1
            if (segment.charOr(j) == '>') j += 1
            if (segment.charOr(j) == '&') {
                if (segment.charOr(j + 1).isDigit()) { i += 1; continue }
                j += 1
            }
            while (j < segment.length && segment[j].isWhitespace()) j += 1
            val target = StringBuilder()
            var targetQuote = NO_QUOTE
            while (j < segment.length) {
                val c = segment[j]
                if (targetQuote == '\'') { if (c == '\'') targetQuote = NO_QUOTE else target.append(c); j += 1; continue }
                if (targetQuote == '"') {
                    if (c == '"') targetQuote = NO_QUOTE
                    else if (c == '\\' && j + 1 < segment.length) { target.append(segment[j + 1]); j += 2; continue }
                    else target.append(c)
                    j += 1
                    continue
                }
                if (c == '\'' || c == '"') { targetQuote = c; j += 1; continue }
                if (c.isWhitespace() || c in ";|&<>()") break
                target.append(c)
                j += 1
            }
            val value = target.toString()
            if (value.isNotEmpty() && !value.all { it.isDigit() } && value != "/dev/null" && !value.endsWith("/dev/null")) return value
        }
        i += 1
    }
    return null
}

/** Join lines continued by a trailing operator so a split heredoc introducer is one construct. */
internal fun joinShellContinuations(text: String): List<String> {
    val logical = mutableListOf<String>()
    var buffer = ""
    for (rawLine in text.split(LINE_BREAK_RE)) {
        val line = rawLine.trim()
        buffer = if (buffer.isEmpty()) line else "$buffer $line"
        val trimmed = buffer.trimEnd()
        val continues = trimmed.endsWith('\\') || trimmed.charOr(trimmed.lastIndex) in "|<>" || trimmed.endsWith("&&")
        if (continues) {
            if (trimmed.endsWith('\\')) buffer = trimmed.dropLast(1)
            continue
        }
        logical.add(buffer)
        buffer = ""
    }
    if (buffer.isNotBlank()) logical.add(buffer)
    return logical
}

internal val ASSIGNMENT_PREFIX_RE = Regex("^[A-Za-z_][A-Za-z0-9_]*=")
/** Setup builtins that only prepare the environment and are never the intended action when leading. */
internal val SETUP_PROGRAMS = setOf("source", ".", "pushd", "popd", "shopt")
/** Shell test builtins used by guards (`[ … ]`, `test …`, `[[ … ]]`). */
internal val GUARD_PROGRAMS = setOf("[", "test", "[[")
/** Timestamp/wait/identity markers agents prepend to composite checks (`date; …`, `sleep .6; …`). */
internal val MARKER_PROGRAMS = setOf("date", "sleep", "wait", "whoami", "who", "hostname", "uptime", "id", "tty", "wall")
/** Guard-consequence / flow builtins that carry no task payload when leading (`test … || exit 1`). */
internal val FLOW_PROGRAMS = setOf("exit", "return", "break", "continue")
/** Shell control-flow keywords that may prefix a segment after the `;` splitter flattens a block. */
internal val CONTROL_KEYWORDS = setOf("then", "else", "elif", "do")

internal enum class SegmentRole { EMPTY, SETUP, GUARD, CONTROL, ACTION }

/**
 * Command words of one chain segment after dropping leading `VAR=value` assignments and, for an
 * `if` body, a leading `then`/`else`/… keyword. `cleanSegment` has already cut formatter pipes and
 * redirections.
 */
internal fun segmentCommandWords(segment: String): List<String> {
    val words = shellWords(cleanSegment(segment))
    var i = 0
    while (i < words.size && ASSIGNMENT_PREFIX_RE.containsMatchIn(words[i])) i++
    if (i < words.size && words[i] in CONTROL_KEYWORDS) i++
    return words.drop(i)
}

internal fun segmentRole(segment: String): SegmentRole {
    val words = segmentCommandWords(segment)
    if (words.isEmpty()) return SegmentRole.EMPTY
    val program = programOf(words.first())
    if (program in SILENT_PROGRAMS || program in SETUP_PROGRAMS) return SegmentRole.SETUP
    if (program in GUARD_PROGRAMS || (program == "!" && words.any { it in GUARD_PROGRAMS })) return SegmentRole.GUARD
    if (program == "if" || program == "fi") return SegmentRole.CONTROL
    return SegmentRole.ACTION
}

/** Index of the `fi` closing the `if` segment at `start`, counting nested `if`s in the flattened list. */
internal fun findMatchingFi(segments: List<String>, start: Int): Int {
    var depth = 0
    for (j in start until segments.size) {
        // Count every `if`/`fi` keyword, including `then if …` for nested blocks after `;` splitting.
        for (word in shellWords(cleanSegment(segments[j]))) {
            if (word == "if") depth += 1
            else if (word == "fi") {
                depth -= 1
                if (depth == 0) return j
            }
        }
    }
    return -1
}

/**
 * Remove a *leading run* of shell setup/prologue segments by their grammatical role, not by any
 * specific filename or idiom. The run stops at the first real action; an `if` block whose body does
 * real work is kept intact. A command consisting only of prologue yields an empty list so callers
 * fall back to the raw headline rather than hiding the call.
 */
internal fun stripLeadingPrologue(segments: List<String>): List<String> {
    var i = 0
    while (i < segments.size) {
        val role = segmentRole(segments[i])
        if (role == SegmentRole.EMPTY || role == SegmentRole.SETUP || role == SegmentRole.GUARD) {
            i++
            continue
        }
        if (role == SegmentRole.CONTROL && programOf(segmentCommandWords(segments[i]).firstOrNull()) == "if") {
            val end = findMatchingFi(segments, i)
            if (end == -1) break
            // The splitter flattens the whole block, so any action between `if` and `fi` means the
            // conditional itself does real work.
            val bodyIsSetup = (i + 1 until end).all { segmentRole(segments[it]) != SegmentRole.ACTION }
            if (bodyIsSetup) {
                i = end + 1
                continue
            }
        }
        break
    }
    return segments.drop(i)
}

/** Split one logical line into chain segments, dropping globally silent noise, then strip prologue. */
internal fun activeSegmentsOfLine(line: String): List<String> {
    val segments = splitChainedCommands(line).filter { seg ->
        val words = shellWords(cleanSegment(seg))
        words.isNotEmpty() && programOf(words.firstOrNull()) !in SILENT_PROGRAMS
    }
    return stripLeadingPrologue(segments)
}

/**
 * When the headline line is nothing but prologue (`export …; set -e; …`), the real action starts on
 * a later logical line. Join operator-continued lines first so a split heredoc introducer is one
 * segment, then return the first logical line carrying a real command.
 */
internal fun meaningfulSegmentsAfterHeadline(full: String): List<String> {
    for (logicalLine in joinShellContinuations(full)) {
        val trimmed = logicalLine.trim()
        if (trimmed.isEmpty() || trimmed.startsWith("#")) continue
        val active = activeSegmentsOfLine(trimmed)
        if (active.isEmpty()) continue
        // Skip a line that is only a marker/flow/assignment/bare helper; scan later lines.
        if (active.all { isPrimaryFillerSegment(it) }) continue
        return active
    }
    return emptyList()
}

internal fun normalizeShellCommand(rawCommand: String, root: String?): String =
    stripRoot(unwrapShell(rawCommand), root).replace(ROOT_CD_RE, "")

/** Raw lead chain segments, aligned with what `presentShellCommand` filters. */
internal fun commandLeadSegments(rawCommand: String, root: String?): List<String> {
    val full = normalizeShellCommand(rawCommand, root)
    val headline = commandHeadline(full)
    val lead = joinShellContinuations(full).firstOrNull {
        val trimmed = it.trim()
        trimmed.isNotEmpty() && !trimmed.startsWith("#")
    } ?: headline
    return splitChainedCommands(lead)
}

/** Identical leading segments shared by every command in a run (run-common prologue). */
fun runCommonPrologueSegmentCount(rawCommands: List<String?>, root: String?): Int {
    val lists = rawCommands.mapNotNull { command ->
        if (command.isNullOrBlank()) null else commandLeadSegments(command, root)
    }.filter { it.isNotEmpty() }
    if (lists.size < 2) return 0
    val shortest = lists.minOf { it.size }
    val first = lists.first()
    var count = 0
    while (count < shortest && lists.all { it[count] == first[count] }) count++
    return count
}
