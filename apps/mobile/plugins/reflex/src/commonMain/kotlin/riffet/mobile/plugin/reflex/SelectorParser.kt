package riffet.mobile.plugin.reflex

/**
 * Hand-written recursive-descent parser for the selector subset documented in [Selector].
 * It is intentionally independent (no dependency on any GPL selector implementation).
 */
internal object SelectorParser {

    fun parse(input: String): Selector {
        val p = Parser(input)
        val steps = ArrayList<SelectorStep>()
        var combinator: Combinator? = null

        while (true) {
            p.skipWhitespace()
            if (p.eof()) break
            val matcher = p.parseMatcher()
            p.skipWhitespace()
            var target = false
            if (!p.eof() && p.peek() == '@') {
                p.advance()
                target = true
                p.skipWhitespace()
            }
            steps += SelectorStep(combinator = combinator, matcher = matcher, target = target)

            if (p.eof()) break
            combinator = p.parseCombinator()
            // After a combinator the next step is mandatory.
            p.skipWhitespace()
            if (p.eof()) throw SelectorParseException("Trailing combinator '${combinator.wire}' in: $input")
        }

        if (steps.isEmpty()) throw SelectorParseException("Empty selector")
        return Selector(raw = input, steps = steps)
    }
}

class SelectorParseException(message: String) : IllegalArgumentException(message)

private class Parser(private val src: String) {
    private var pos = 0

    fun eof(): Boolean = pos >= src.length
    fun peek(): Char = src[pos]
    fun advance(): Char = src[pos++]

    fun skipWhitespace() {
        while (!eof() && src[pos].isWhitespace()) pos++
    }

    fun parseMatcher(): Matcher {
        val type = parseType()
        val groups = ArrayList<Predicate>()
        while (!eof() && peek() == '[') {
            groups += parseBracket()
        }
        return Matcher(type = type, groups = groups)
    }

    private fun parseType(): String? {
        skipWhitespace()
        if (eof() || peek() == '[') return null
        // A leading '*' is the wildcard type.
        if (peek() == '*') {
            // `*=` only appears inside brackets; outside, '*' is unambiguously a type.
            advance()
            return "*"
        }
        val start = pos
        while (!eof()) {
            val c = peek()
            if (c.isLetterOrDigit() || c == '.' || c == '_' || c == '$') pos++ else break
        }
        if (pos == start) return null
        return src.substring(start, pos)
    }

    fun parseCombinator(): Combinator {
        val two = if (pos + 1 < src.length) src.substring(pos, pos + 2) else ""
        val comb = when (two) {
            "<<" -> { pos += 2; Combinator.ANCESTOR }
            else -> when (peek()) {
                '>' -> { pos++; Combinator.CHILD }
                '<' -> { pos++; Combinator.PARENT }
                '+' -> { pos++; Combinator.NEXT_SIBLING }
                '-' -> { pos++; Combinator.PREV_SIBLING }
                else -> throw SelectorParseException("Expected combinator at '${src.substring(pos)}'")
            }
        }
        return comb
    }

    private fun parseBracket(): Predicate {
        check(peek() == '[') { "Expected '['" }
        advance() // consume '['
        val expr = parseOr()
        skipWhitespace()
        if (eof() || peek() != ']') throw SelectorParseException("Missing closing ']' in: $src")
        advance() // consume ']'
        return expr
    }

    private fun parseOr(): Predicate {
        var left = parseAnd()
        while (true) {
            skipWhitespace()
            if (!consume("||")) break
            val right = parseAnd()
            left = Predicate.Or(left, right)
        }
        return left
    }

    private fun parseAnd(): Predicate {
        var left: Predicate = parseAtom()
        while (true) {
            skipWhitespace()
            if (!consume("&&")) break
            val right = parseAtom()
            left = Predicate.And(left, right)
        }
        return left
    }

    private fun parseAtom(): AtomPredicate {
        skipWhitespace()
        val attr = parseAttrName()
        if (attr.isEmpty()) throw SelectorParseException("Expected attribute name in: $src")
        skipWhitespace()
        val op = parseOperator()
        skipWhitespace()
        val value = parseValue()
        return AtomPredicate(attr = attr, op = op, value = value)
    }

    private fun parseAttrName(): String {
        val start = pos
        while (!eof()) {
            val c = peek()
            if (c.isLetterOrDigit() || c == '_') pos++ else break
        }
        return src.substring(start, pos)
    }

    private fun parseOperator(): SelectorOp {
        val two = if (pos + 1 < src.length) src.substring(pos, pos + 2) else ""
        SelectorOp.parse(two)?.let {
            pos += 2
            return it
        }
        if (!eof()) {
            val one = src[pos].toString()
            SelectorOp.parse(one)?.let {
                pos++
                return it
            }
        }
        throw SelectorParseException("Expected comparison operator near '${src.substring(pos)}'")
    }

    private fun parseValue(): String {
        skipWhitespace()
        if (eof()) throw SelectorParseException("Missing value for attribute in: $src")
        val quote = peek()
        if (quote == '"' || quote == '\'') {
            advance() // opening quote
            val sb = StringBuilder()
            while (!eof()) {
                val c = advance()
                when {
                    c == '\\' && !eof() -> {
                        val esc = advance()
                        when (esc) {
                            'n' -> sb.append('\n')
                            't' -> sb.append('\t')
                            'r' -> sb.append('\r')
                            '"' -> sb.append('"')
                            '\'' -> sb.append('\'')
                            '\\' -> sb.append('\\')
                            // Preserve regex escapes such as `\d` / `\s` verbatim.
                            else -> {
                                sb.append('\\')
                                sb.append(esc)
                            }
                        }
                    }
                    c == quote -> return sb.toString()
                    else -> sb.append(c)
                }
            }
            throw SelectorParseException("Unterminated quoted value in: $src")
        }
        val start = pos
        while (!eof()) {
            val c = peek()
            // Bare values terminate at bracket close, boolean operators or whitespace.
            if (c == ']' || c.isWhitespace() || c == '&' || c == '|') break
            pos++
        }
        return src.substring(start, pos)
    }

    private fun consume(token: String): Boolean {
        if (src.startsWith(token, pos)) {
            pos += token.length
            return true
        }
        return false
    }
}
