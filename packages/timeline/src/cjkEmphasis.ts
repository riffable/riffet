import { transformProse } from './markdownSource.js';

/**
 * Han, kana, Hangul and the full-width forms beside them — the characters CommonMark's flanking
 * rules do not know are "letters", so a run right against them reads as both-sided.
 */
const CJK = /[⺀-鿿぀-ヿ가-힯豈-﫿︰-﹏＀-￯]/;
/**
 * A paired `_` run with a letter on both outside edges, the shape Chinese prose gives emphasis
 * (`__加粗__中文`). The run itself is captured so the pair can be rebuilt with asterisks.
 */
const PAIR = /(^|[^A-Za-z0-9_])(_{1,3})(\S(?:.*?\S)?)\2(?=$|[^A-Za-z0-9_])/g;

// A definition can sit inside a quote or list. A footnote definition introduces ordinary prose.
const TARGET_START = /(?:(?<!\\)(?:\\\\)*\]\(|^[ \t]*(?:>[ \t]*|(?:[-*+]|\d{1,9}[.)])[ \t]+)*\[(?!\^)(?:\\.|[^[\]\\\r\n])+\]:)[ \t]*(?:\r?\n[ \t]*(?:>[ \t]*)*)?/;
const BARE_START = /(?<![A-Za-z0-9_])(?:(?:https?|file):\/\/|www\.)|(?<![\p{L}\p{M}\p{N}_.@~-])[\p{L}\p{M}\p{N}_.@~-]*(?:\/|\.[a-z][a-z0-9]{0,9}(?![\p{L}\p{M}\p{N}_.@~-]))/u;
// As in Web's bare URL scanner, prose punctuation ends the URL. Balanced () and [] stay in it.
const BARE_BREAK = /[\s\p{P}\p{S}]/u;
const PATH_PUNCTUATION = /[-._~:/?#@!$&+,;=%]/;

/** Hide path underscores from both ends of PAIR, keeping all source offsets intact. */
function maskPathUnderscores(markdown: string): string {
  let masked = '';
  let copied = 0;
  let proseFrom = 0;
  let bracketsInCode = '';
  const starts = new RegExp('(' + TARGET_START.source + ')|' + BARE_START.source, 'gimu');
  for (let match; (match = starts.exec(markdown));) {
    const target = Boolean(match[1]);
    const angle = target && markdown[starts.lastIndex] === '<';
    let end = starts.lastIndex + (angle ? 1 : 0);
    let parens = 0;
    let brackets = 0;
    while (end < markdown.length) {
      const char = String.fromCodePoint(markdown.codePointAt(end)!);
      if (target && char === '\\' && /[!-/:-@[-`{-~]/.test(markdown[end + 1] ?? '')) {
        end += 2;
        continue;
      }
      if (angle) {
        if (/[\r\n>]/.test(char)) break;
      } else if (char === '(') parens++;
      else if (char === ')') {
        if (!parens) break;
        parens--;
      } else if (!target && char === '[') brackets++;
      else if (!target && char === ']') {
        if (!brackets) break;
        brackets--;
      } else if (target ? /\s/.test(char) : BARE_BREAK.test(char) && !PATH_PUNCTUATION.test(char)) break;
      end += char.length;
    }
    const path = markdown.slice(match.index, end);
    if (target && path.includes('`')) {
      // A backtick in a destination is literal. A backtick after `](` in a code example can
      // close the code span, with real emphasis immediately following it.
      const bracket = match.index + match[0].lastIndexOf(']') - proseFrom;
      if (bracket >= bracketsInCode.length) {
        // Grow the scan only as far as needed. A confirmed target ends in prose, even when its
        // literal backticks would have opened a code span in the original source.
        const prefix = proseFrom ? 'x' : '';
        const region = markdown.slice(proseFrom, proseFrom + 2 * (bracket + 1));
        bracketsInCode = transformProse(prefix + region, (prose) => prose.replaceAll(']', ' ')).slice(prefix.length);
      }
      if (bracketsInCode[bracket] === ']') continue;
      proseFrom = end;
      bracketsInCode = '';
    }
    if (/[_`]/.test(path)) {
      masked += markdown.slice(copied, match.index) + path.replace(/[_`]/g, 'x');
      copied = end;
    }
    starts.lastIndex = end;
  }
  return copied ? masked + markdown.slice(copied) : markdown;
}

/**
 * CommonMark lets `_` open and close only where it is not surrounded by word characters, which in
 * Chinese is every `_…_` next to a Han character: `__加粗__中文` and `_斜体_中文` stay literal.
 * `**` has no such rule and `remark-cjk-friendly` relaxes the one it has, so the same emphasis
 * written with asterisks renders. Rewriting a paired run to asterisks gives `_` the same reading.
 *
 * Only a run whose text is Chinese is treated as emphasis: `调用__init__方法` and
 * `文档 _config_说明.md` are identifiers and file names, where the underscores are the point.
 */
export function relaxUnderscoreEmphasis(markdown: string): string {
  if (!markdown.includes('_')) return markdown;
  const masked = maskPathUnderscores(markdown);
  const rewritten = transformProse(masked, (text) => {
    if (!text.includes('_')) return text;
    return text.replace(PAIR, (match, before: string, run: string, content: string) => {
      if (!CJK.test(content)) return match;
      const stars = '*'.repeat(run.length);
      return `${before}${stars}${content}${stars}`;
    });
  });
  if (rewritten === masked) return markdown;
  if (masked === markdown) return rewritten;
  return markdown.replace(/_/g, (_, offset: number) => rewritten[offset] === '*' ? '*' : '_');
}
