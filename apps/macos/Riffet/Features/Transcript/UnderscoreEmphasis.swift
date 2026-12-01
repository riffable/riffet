import Foundation

/// CommonMark lets `_` open and close only where it is not surrounded by word characters, which in
/// Chinese is every `_…_` next to a Han character: `__加粗__中文` and `_斜体_中文` stay literal.
/// `**` has no such rule, and `cjkFriendlyEmphasis` relaxes the one it has, so the same emphasis
/// written with asterisks renders. Rewriting a paired run to asterisks gives `_` the same reading;
/// only runs that touch CJK are touched, so `snake_case` identifiers are left alone.
enum UnderscoreEmphasis {
    private static let pair = try! NSRegularExpression(pattern: #"(^|[^A-Za-z0-9_])(_{1,3})(\S(?:.*?\S)?)\2(?=$|[^A-Za-z0-9_])"#)
    // The capture marks Markdown targets. Other matches start a bare URL or filesystem path.
    private static let pathStart = try! NSRegularExpression(
        pattern: #"((?:(?<!\\)(?:\\\\)*\]\(|^[ \t]*(?:>[ \t]*|(?:[-*+]|[0-9]{1,9}[.)])[ \t]+)*\[(?!\^)(?:\\.|[^\[\]\\\r\n])+\]:)[ \t]*(?:\r?\n[ \t]*(?:>[ \t]*)*)?)"#
            + #"|(?<![A-Za-z0-9_])(?:(?:https?|file)://|www\.)|(?<![\p{L}\p{M}\p{N}_.@~-])[\p{L}\p{M}\p{N}_.@~-]*(?:/|\.[A-Za-z][A-Za-z0-9]{0,9}(?![\p{L}\p{M}\p{N}_.@~-]))"#,
        options: [.caseInsensitive, .anchorsMatchLines]
    )
    private static let barePathBreak = CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters).union(.symbols)
    private static let barePathPunctuation = CharacterSet(charactersIn: "-._~:/?#@!$&+,;=%")

    static func rewrite(document: String) -> String {
        guard document.contains("_") else { return document }
        let masked = maskDestinations(document)
        let rewritten = transformProse(masked, replacePairs)
        guard rewritten != masked else { return document }
        guard masked != document else { return rewritten }
        // The mask and the emphasis rewrite preserve UTF-16 offsets. Copy back only the emphasis
        // changes, including when a pair encloses a whole link.
        var result = Array(document.utf16)
        for (index, codeUnit) in rewritten.utf16.enumerated() where codeUnit == 0x2A && result[index] == 0x5F {
            result[index] = codeUnit
        }
        return String(decoding: result, as: UTF16.self)
    }

    private static func transformProse(_ document: String, _ transform: (String) -> String) -> String {
        MarkdownSource.mapProse(document) { _, line, backticks in
            transformLine(line, backticks: &backticks, transform)
        }
    }

    /// One line of prose with its inline-code state carried in; code spans are copied as they are.
    private static func transformLine(_ line: String, backticks: inout Int?, _ transform: (String) -> String) -> String {
        guard line.contains("`") else { return backticks == nil ? transform(line) : line }
        let characters = Array(line)
        var output = ""
        var prose = ""
        var index = 0
        while index < characters.count {
            let character = characters[index]
            if character == "`" {
                let run = MarkdownSource.runLength(characters, index)
                if !MarkdownSource.escaped(characters, index) {
                    if backticks == nil { backticks = run } else if backticks == run { backticks = nil }
                }
                output += transform(prose) + String(characters[index..<(index + run)])
                prose = ""
                index += run
                continue
            }
            if backticks == nil { prose.append(character) } else { output.append(character) }
            index += 1
        }
        return output + transform(prose)
    }

    private static func maskDestinations(_ source: String) -> String {
        guard source.contains("](") || source.contains("]:") || source.contains("/") || source.contains(".") else { return source }
        let text = source as NSString
        var masked: NSMutableString?
        var probeStart = 0
        var codeBrackets: NSString?
        // Hide destination underscores before pairing so they cannot consume a later delimiter.
        var cursor = 0
        while cursor < text.length {
            let search = NSRange(location: cursor, length: text.length - cursor)
            guard let match = pathStart.firstMatch(in: source, options: [.withTransparentBounds, .withoutAnchoringBounds], range: search) else { break }
            let isTarget = match.range(at: 1).location != NSNotFound
            cursor = pathEnd(source, from: NSMaxRange(match.range), isTarget: isTarget)
            let range = NSRange(location: match.range.location, length: cursor - match.range.location)
            let path = text.substring(with: range)
            var replacement = path.replacingOccurrences(of: "_", with: "x")
            if isTarget, path.contains("`") {
                // A `](` in a code example can precede the backtick that closes the code span.
                // Only a target introduced in prose owns the backticks in its destination.
                let bracket = text.range(of: "]", options: .backwards, range: match.range).location
                let prefix = probeStart == 0 ? "" : "x"
                let probeOffset = bracket - probeStart + prefix.utf16.count
                if probeOffset >= (codeBrackets?.length ?? 0) {
                    let length = min(text.length - probeStart, 2 * (bracket - probeStart + 1))
                    let probe = prefix + text.substring(with: NSRange(location: probeStart, length: length))
                    codeBrackets = transformProse(probe) { $0.replacingOccurrences(of: "]", with: " ") } as NSString
                }
                if codeBrackets?.character(at: probeOffset) == 0x5D {
                    cursor = NSMaxRange(match.range)
                    continue
                }
                // This destination's backticks are literal. Resume later code checks after it.
                probeStart = cursor
                codeBrackets = nil
                replacement = replacement.replacingOccurrences(of: "`", with: "x")
            }
            guard replacement != path else { continue }
            if masked == nil { masked = NSMutableString(string: source) }
            masked?.replaceCharacters(in: range, with: replacement)
        }
        return masked.map { $0 as String } ?? source
    }

    private static func pathEnd(_ source: String, from start: Int, isTarget: Bool) -> Int {
        let scalars = source.unicodeScalars
        var end = String.Index(utf16Offset: start, in: source)
        let angled = isTarget && end < scalars.endIndex && scalars[end] == "<"
        if angled { scalars.formIndex(after: &end) }
        var parens = 0
        var brackets = 0
        while end < scalars.endIndex {
            let scalar = scalars[end]
            if scalar == "\n" || scalar == "\r" { break }
            if isTarget, scalar == "\\" {
                let next = scalars.index(after: end)
                if next < scalars.endIndex, isEscapable(scalars[next]) {
                    end = scalars.index(after: next)
                    continue
                }
            }
            if angled {
                if scalar == ">" { break }
            } else {
                if scalar.properties.isWhitespace { break }
                if scalar == ")", parens == 0 { break }
                if !isTarget, scalar == "]", brackets == 0 { break }
                switch scalar {
                case "(": parens += 1
                case ")": parens -= 1
                case "[" where !isTarget: brackets += 1
                case "]" where !isTarget: brackets -= 1
                default:
                    if !isTarget, barePathBreak.contains(scalar), !barePathPunctuation.contains(scalar) {
                        return end.utf16Offset(in: source)
                    }
                }
            }
            scalars.formIndex(after: &end)
        }
        return end.utf16Offset(in: source)
    }

    /// CommonMark backslash escapes only ASCII punctuation.
    private static func isEscapable(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x21...0x2F, 0x3A...0x40, 0x5B...0x60, 0x7B...0x7E: return true
        default: return false
        }
    }

    private static func replacePairs(_ prose: String) -> String {
        guard prose.contains("_") else { return prose }
        let text = prose as NSString
        var out = ""
        var cursor = 0
        for match in pair.matches(in: prose, range: NSRange(location: 0, length: text.length)) {
            let before = text.substring(with: match.range(at: 1))
            let run = text.substring(with: match.range(at: 2))
            let content = text.substring(with: match.range(at: 3))
            // Only Chinese text is emphasis here: `调用__init__方法` and `文档 _config_说明.md` are
            // identifiers and file names, where the underscores are the point.
            guard touchesCjk(content) else { continue }
            let stars = String(repeating: "*", count: run.count)
            out += text.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
            out += before + stars + content + stars
            cursor = NSMaxRange(match.range)
        }
        return cursor == 0 ? prose : out + text.substring(from: cursor)
    }

    private static func touchesCjk(_ character: String) -> Bool {
        character.unicodeScalars.contains { scalar in
            // Han, kana, Hangul, Bopomofo and the full-width forms beside them.
            switch scalar.value {
            case 0x2E80...0x9FFF, 0x3040...0x30FF, 0xAC00...0xD7AF, 0xF900...0xFAFF, 0xFE30...0xFE4F, 0xFF00...0xFFEF: return true
            default: return false
            }
        }
    }
}
