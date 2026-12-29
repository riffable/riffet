import { commandHeadline, stripRoot } from './toolTitle.js';

/*
 * Shell command parsing for tool-row summaries: quote-aware chain splitting and word
 * tokenization, redirection/assignment/heredoc cleanup, segment role and prologue detection,
 * git subcommand parsing, logical-line continuation and run-common prologue counts.
 * Pure functions; isomorphic Kotlin port: ShellCommandParsing.kt.
 */

export const ROOT_CD = /^cd\s+\.?\s*(?:&&|;)\s*/;
export const SHELL_WRAPPER = /^(?:\/(?:usr\/)?bin\/)?(?:z|ba|da|k|a)?sh\s+-[a-z]*c\s+([\s\S]+)$/;

/** Unwrap `/bin/zsh -lc '...'` or `/bin/bash -c "..."` envelopes emitted by Codex/CLI shells. */
export function unwrapShell(raw: string): string {
  const trimmed = raw.trim();
  const match = SHELL_WRAPPER.exec(trimmed);
  if (!match) return trimmed;
  const inner = match[1]!.trim();
  if (inner.length >= 2 && ((inner.startsWith("'") && inner.endsWith("'")) || (inner.startsWith('"') && inner.endsWith('"')))) {
    return inner.slice(1, -1).replace(/\\(["'\\])/g, '$1');
  }
  return inner;
}

/** Split a shell headline on top-level `;`, `&&`, `||` (respecting single/double quotes and backslashes). */
export function splitChainedCommands(headline: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  for (let i = 0; i < headline.length; i += 1) {
    const ch = headline[i]!;
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < headline.length) {
      current += ch + headline[i + 1]!;
      i += 1;
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    if (parenDepth === 0) {
      const next = headline[i + 1];
      if (ch === ';') {
        if (current.trim()) parts.push(current.trim());
        current = '';
        continue;
      }
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        if (current.trim()) parts.push(current.trim());
        current = '';
        i += 1;
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/** Tokenize a single shell segment into words (quotes stripped, preserving content). */
export function shellWords(segment: string): string[] {
  const words: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let hasWord = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < segment.length && /["\\$`]/.test(segment[i + 1]!)) {
        current += segment[++i]!;
      } else if (ch === '"') quote = null;
      else current += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length) {
      current += segment[++i]!;
      hasWord = true;
      continue;
    }
    // Keep an unquoted command substitution (`$(…)` / `$((…))`) as ONE word: its interior spaces
    // are not argument separators, otherwise `sed … $(find a -name b)` becomes fake file fragments.
    if (ch === '$' && segment[i + 1] === '(') {
      let j = i + 2;
      let depth = 1;
      let substQuote: '"' | "'" | null = null;
      while (j < segment.length && depth > 0) {
        const c = segment[j]!;
        if (substQuote === "'") { if (c === "'") substQuote = null; j += 1; continue; }
        if (substQuote === '"') {
          if (c === '"') substQuote = null;
          else if (c === '\\' && j + 1 < segment.length) j += 1;
          j += 1;
          continue;
        }
        if (c === "'" || c === '"') { substQuote = c; j += 1; continue; }
        if (c === '(') depth += 1;
        else if (c === ')') { depth -= 1; if (depth === 0) { j += 1; break; } }
        j += 1;
      }
      current += segment.slice(i, j);
      hasWord = true;
      i = j - 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasWord = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasWord) { words.push(current); current = ''; hasWord = false; }
      continue;
    }
    current += ch;
    hasWord = true;
  }
  if (hasWord) words.push(current);
  return words;
}

/** Strip output redirections (`> file`, `2>/dev/null`, `2>&1`, `&>log`) only outside quotes. */
export function stripRedirections(segment: string): string {
  let out = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length) {
      out += ch + segment[i + 1]!;
      i += 1;
      continue;
    }
    if (quote === '"') {
      out += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    const atTokenStart = i === 0 || /\s/.test(segment[i - 1]!);
    if (atTokenStart) {
      const rest = segment.slice(i);
      const op = /^(?:\d*>>?|&>>?)/.exec(rest);
      if (op) {
        let j = i + op[0].length;
        if (segment[j] === '&' && /\d/.test(segment[j + 1] ?? '')) {
          j += 1;
          while (j < segment.length && /\d/.test(segment[j]!)) j += 1;
        } else {
          while (j < segment.length && /[ \t]/.test(segment[j]!)) j += 1;
          let targetQuote: '"' | "'" | null = null;
          while (j < segment.length) {
            const c = segment[j]!;
            if (targetQuote === "'") { j += 1; if (c === "'") targetQuote = null; continue; }
            if (c === '\\' && j + 1 < segment.length) { j += 2; continue; }
            if (targetQuote === '"') { j += 1; if (c === '"') targetQuote = null; continue; }
            if (c === "'" || c === '"') { targetQuote = c; j += 1; continue; }
            if (/\s/.test(c)) break;
            j += 1;
          }
        }
        i = j - 1;
        continue;
      }
    }
    out += ch;
  }
  return out.trim();
}

/**
 * Remove leading `NAME=value` assignments from a segment, balancing quotes and `$()`/`${}` so a
 * value containing spaces (`X=$(node -e '…' …)`) is consumed whole. Returns the trailing command
 * (`FOO=bar npm test` -> `npm test`) or `''` for a pure assignment.
 */
export function stripLeadingAssignments(seg: string): string {
  let i = 0;
  let removed = false;
  for (;;) {
    while (i < seg.length && /\s/.test(seg[i]!)) i += 1;
    if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(seg.slice(i))) break;
    removed = true;
    const eq = seg.indexOf('=', i);
    i = eq + 1;
    let quote: '"' | "'" | null = null;
    let depth = 0;
    while (i < seg.length) {
      const c = seg[i]!;
      if (quote === "'") { if (c === "'") quote = null; i += 1; continue; }
      if (quote === '"') {
        if (c === '\\' && i + 1 < seg.length) { i += 2; continue; }
        if (c === '"') quote = null;
        i += 1;
        continue;
      }
      if (c === "'" || c === '"') { quote = c; i += 1; continue; }
      if (c === '(' || c === '{') depth += 1;
      else if (c === ')' || c === '}') { if (depth > 0) depth -= 1; }
      else if (/\s/.test(c) && depth === 0) break;
      i += 1;
    }
  }
  return removed ? seg.slice(i).trim() : seg.trim();
}

/** Strip trailing formatting pipes (`| tail`, `| head`, `| cut`, `| wc`, `| sort`, `| jq`) and redirections. */
export function cleanSegment(raw: string): string {
  // Cut at first top-level single pipe if the right-hand side is a formatter.
  let seg = raw.trim();
  const pipeIndex = findTopLevelPipe(seg);
  if (pipeIndex > 0) {
    const rhs = seg.slice(pipeIndex + 1).trim();
    const rhsProgram = rhs.split(/\s+/)[0]?.split('/').at(-1) ?? '';
    if (/^(?:head|tail|cut|wc|sort|uniq|tr|nl|column|cat|sed|awk|jq|tee|xargs|grep|rg)$/.test(rhsProgram)) {
      seg = seg.slice(0, pipeIndex).trim();
    }
  }
  // Drop output redirections like `> /tmp/foo.log 2>&1`, `2>/dev/null`, `1>&2` (quote-aware).
  seg = stripRedirections(seg);
  // Drop heredoc introducers/delimiters (`<<'EOF'`, `<<-PY`, `<<<word`) so they are not file args.
  seg = stripHeredocIntroducers(seg);
  // Drop leading env assignments with balanced values (`FOO=$(… …) npm test` -> `npm test`).
  return stripLeadingAssignments(seg);
}

export function findTopLevelPipe(text: string): number {
  let quote: '"' | "'" | null = null;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (ch === '\\') { i += 1; continue; }
    if (quote === '"') { if (ch === '"') quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    if (depth === 0 && ch === '|' && text[i + 1] !== '|' && text[i - 1] !== '|') return i;
  }
  return -1;
}

export const SILENT_PROGRAMS = new Set(['cd', 'echo', 'printf', 'true', ':', 'pwd', 'export', 'set', 'unset', 'umask']);
/** Setup builtins that only prepare the environment and are never the intended action when leading. */
export const SETUP_PROGRAMS = new Set(['source', '.', 'pushd', 'popd', 'shopt']);
/** Shell test builtins used by guards (`[ … ]`, `test …`, `[[ … ]]`). */
export const GUARD_PROGRAMS = new Set(['[', 'test', '[[']);
/** Shell control-flow keywords that may prefix a segment after the `;` splitter flattens a block. */
export const CONTROL_KEYWORDS = new Set(['then', 'else', 'elif', 'do']);
export const ASSIGNMENT_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Timestamp/wait/identity markers agents prepend to composite checks (`date; …`, `sleep .6; …`). */
export const MARKER_PROGRAMS = new Set(['date', 'sleep', 'wait', 'whoami', 'who', 'hostname', 'uptime', 'id', 'tty', 'wall']);
/** Guard-consequence / flow builtins that carry no task payload when leading (`test … || exit 1`). */
export const FLOW_PROGRAMS = new Set(['exit', 'return', 'break', 'continue']);

/**
 * Whether a chain segment is only a variable assignment (`PORT=$(… …)`), as opposed to an
 * env-prefixed command (`FOO=bar npm test`). Spaces inside `$()`/`${}` and quotes do not separate
 * the assignment from a trailing command.
 */
export function isPureAssignmentSegment(segment: string): boolean {
  const s = segment.trim();
  if (!ASSIGNMENT_PREFIX_RE.test(s)) return false;
  let quote: '"' | "'" | null = null;
  let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]!;
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (ch === '\\' && quote !== '"' && i + 1 < s.length) { i += 1; continue; }
    if (quote === '"') { if (ch === '"') quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '(' && s[i - 1] === '$') depth += 1;
    else if (ch === '{' && s[i - 1] === '$') depth += 1;
    else if ((ch === ')' || ch === '}') && depth > 0) depth -= 1;
    else if (/\s/.test(ch) && depth === 0) {
      const rest = s.slice(i + 1).trim();
      return !rest || ASSIGNMENT_PREFIX_RE.test(rest);
    }
  }
  return true;
}

/** Bare build/action verbs that are real default-target commands, not opaque helpers. */
export const BARE_ACTION_TOOLS = new Set([
  'make', 'gmake', 'build', 'deploy', 'serve', 'dev', 'start', 'stop', 'restart', 'run',
  'lint', 'test', 'check', 'clean', 'install', 'release', 'ship', 'up', 'down', 'logs',
  'doctor', 'format', 'typecheck', 'bundle', 'watch', 'publish',
]);

/**
 * Whether a segment is filler that should not own the headline when a more substantive segment
 * follows: a timestamp/wait marker, a guard's flow consequence (`exit 1`), a pure assignment, or a
 * bare plain-identifier helper with no arguments (`own`). Path-like invocations (`./build.sh`) and
 * segments carrying a redirect/heredoc target stay substantive. The call site only skips a leading
 * run, so a lone filler still renders via the raw-headline fallback.
 */
export function isPrimaryFillerSegment(segment: string): boolean {
  if (isPureAssignmentSegment(segment)) return true;
  const rawWords = shellWords(segment);
  const program = programOf(rawWords[0]);
  if (MARKER_PROGRAMS.has(program) || FLOW_PROGRAMS.has(program) || GUARD_PROGRAMS.has(program)) return true;
  if (rawWords.length === 1 && program && !program.startsWith('-') && !/[/$.~]/.test(program) && !BARE_ACTION_TOOLS.has(program)) return true;
  return false;
}

/**
 * Command words of one chain segment after dropping leading `VAR=value` assignments and, for an
 * `if` body, a leading `then`/`else`/… keyword. `cleanSegment` has already cut formatter pipes and
 * redirections.
 */
export function segmentCommandWords(segment: string): string[] {
  const words = shellWords(cleanSegment(segment));
  let i = 0;
  while (i < words.length && ASSIGNMENT_PREFIX_RE.test(words[i]!)) i += 1;
  if (i < words.length && CONTROL_KEYWORDS.has(words[i]!)) i += 1;
  return words.slice(i);
}

export type SegmentRole = 'empty' | 'setup' | 'guard' | 'control' | 'action';

export function segmentRole(segment: string): SegmentRole {
  const words = segmentCommandWords(segment);
  if (!words.length) return 'empty';
  const program = programOf(words[0]);
  if (SILENT_PROGRAMS.has(program) || SETUP_PROGRAMS.has(program)) return 'setup';
  if (GUARD_PROGRAMS.has(program) || (program === '!' && words.some(word => GUARD_PROGRAMS.has(word)))) return 'guard';
  if (program === 'if' || program === 'fi') return 'control';
  return 'action';
}

/** Index of the `fi` closing the `if` segment at `start`, counting nested `if`s in the flattened list. */
export function findMatchingFi(segments: string[], start: number): number {
  let depth = 0;
  for (let j = start; j < segments.length; j += 1) {
    // Count every `if`/`fi` keyword, including `then if …` for nested blocks after `;` splitting.
    const words = shellWords(cleanSegment(segments[j]!));
    for (const word of words) {
      if (word === 'if') depth += 1;
      else if (word === 'fi') {
        depth -= 1;
        if (depth === 0) return j;
      }
    }
  }
  return -1;
}

/**
 * Remove a *leading run* of shell setup/prologue segments by their grammatical role, not by any
 * specific filename or idiom. Agents prepend arbitrary, repeated bootstrap (`export …`, `cd …`,
 * `source …`, `[ -f … ] || …`, `if …; then …; fi`); letting the first such segment own the headline
 * makes every distinct call render identically. The run stops at the first real action, and an
 * `if` block whose body does real work is kept intact. A command consisting only of prologue yields
 * an empty list, so callers fall back to the raw headline rather than hiding the call.
 */
export function stripLeadingPrologue(segments: string[]): string[] {
  let i = 0;
  while (i < segments.length) {
    const role = segmentRole(segments[i]!);
    if (role === 'empty' || role === 'setup' || role === 'guard') {
      i += 1;
      continue;
    }
    if (role === 'control' && programOf(segmentCommandWords(segments[i]!)[0]) === 'if') {
      const end = findMatchingFi(segments, i);
      if (end === -1) break;
      // The splitter flattens the whole block, so any `action` segment between `if` and `fi`
      // (including one nested in another block) means the conditional itself does real work.
      const bodyIsSetup = segments.slice(i + 1, end).every(segment => {
        const bodyRole = segmentRole(segment);
        return bodyRole !== 'action';
      });
      if (bodyIsSetup) {
        i = end + 1;
        continue;
      }
    }
    break;
  }
  return segments.slice(i);
}

/** Split one logical line into chain segments, dropping globally silent noise, then strip prologue. */
export function activeSegmentsOfLine(line: string): string[] {
  const segments = splitChainedCommands(line).filter(seg => {
    const words = shellWords(cleanSegment(seg));
    return words.length > 0 && !SILENT_PROGRAMS.has(programOf(words[0]));
  });
  return stripLeadingPrologue(segments);
}

/**
 * When the headline line is nothing but prologue (`export …; set -e; …`), the real action starts on
 * a later logical line (often `mkdir`/`cat` before a heredoc). Return the first following line that
 * carries a real command; a heredoc introducer is therefore picked before its script body.
 */
export function meaningfulSegmentsAfterHeadline(full: string): string[] {
  for (const logicalLine of joinShellContinuations(full)) {
    const trimmed = logicalLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const active = activeSegmentsOfLine(trimmed);
    if (!active.length) continue;
    // A line that is only a marker/flow/assignment/bare helper (`sleep 3`, `date +%H`) is not the
    // action; keep scanning later lines for the substantive command.
    if (active.every(segment => isPrimaryFillerSegment(segment))) continue;
    return active;
  }
  return [];
}

export const GIT_ACTION_PRIORITY = new Set(['merge', 'rebase', 'commit', 'push', 'pull', 'cherry-pick', 'checkout', 'switch', 'reset', 'tag', 'stash']);

/** Pick the most informative segment from a chained command (`git fetch && git merge` -> `git merge`). */
export function pickPrimarySegment(segments: string[]): { primary: string; index: number; fetchRef?: string } {
  let fetchRef: string | undefined;
  for (const seg of segments) {
    const words = shellWords(cleanSegment(seg));
    if (programOf(words[0]) === 'git') {
      const sub = gitSubcommand(words.slice(1));
      if (sub.name === 'fetch') {
        const ref = sub.operands.find(op => op.includes('refs/heads/') || (op !== '.' && !op.startsWith('-')));
        if (ref) fetchRef = ref.replace(/^refs\/heads\//, '');
      }
    }
  }
  // Prefer high-signal git mutations over leading guard checks (`git diff --quiet && git commit --amend`).
  for (let i = 0; i < segments.length; i += 1) {
    const words = shellWords(cleanSegment(segments[i]!));
    if (programOf(words[0]) === 'git') {
      const rest = words.slice(1);
      const sub = gitSubcommand(rest);
      if (sub.name === 'tag' && (rest.includes('--list') || rest.includes('-l') || sub.operands.length === 0)) continue;
      if (GIT_ACTION_PRIORITY.has(sub.name)) return { primary: segments[i]!, index: i, fetchRef };
    }
  }
  // Prefer the first substantive segment over a leading timestamp/flow marker, pure assignment, or
  // bare no-argument helper (`date; …`, `test -s f || exit 1; …`, `own; …`). A lone filler still
  // falls back to the first segment so its raw text remains visible.
  for (let i = 0; i < segments.length; i += 1) {
    if (!isPrimaryFillerSegment(segments[i]!)) return { primary: segments[i]!, index: i, fetchRef };
  }
  return { primary: segments[0]!, index: 0, fetchRef };
}

export function programOf(word: string | undefined): string {
  if (!word) return '';
  return word.includes('/') ? word.split('/').at(-1)! : word;
}

export const GIT_GLOBAL_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env']);
export const GIT_NOISE_FLAGS = new Set([
  '--quiet', '-q', '--no-tags', '--no-edit', '--short', '-s', '--branch', '-b', '-uall', '--porcelain',
  '--reset-author', '--no-verify', '--no-pager', '--no-ext-diff', '--no-color', '--color=never',
]);

export function gitSubcommand(args: string[]): { name: string; modifiers: string[]; operands: string[] } {
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) { i += 2; continue; }
    if (arg.startsWith('--git-dir=') || arg.startsWith('--work-tree=') || arg.startsWith('-C') && arg.length > 2) { i += 1; continue; }
    if (arg.startsWith('-')) { i += 1; continue; }
    break;
  }
  const name = args[i] ?? '';
  const rest = args.slice(i + 1);
  const modifiers: string[] = [];
  const operands: string[] = [];
  let afterDoubleDash = false;
  for (let j = 0; j < rest.length; j += 1) {
    const arg = rest[j]!;
    if (!afterDoubleDash && arg === '--') { afterDoubleDash = true; continue; }
    if (!afterDoubleDash && arg.startsWith('-')) {
      if (GIT_NOISE_FLAGS.has(arg) || arg.startsWith('--format') || arg.startsWith('--pretty')) continue;
      if (arg === '-n' && rest[j + 1] && /^\d+$/.test(rest[j + 1]!)) { modifiers.push(`-${rest[++j]}`); continue; }
      if (/^-\d+$/.test(arg) && name === 'log') { modifiers.push(arg); continue; }
      if (arg === '--stat' || arg === '--amend' || arg === '--cached' || arg === '--staged' || arg === '--hard' || arg === '--soft' || arg === '--force' || arg === '-f') {
        modifiers.push(arg);
        continue;
      }
      if (arg === '-m' && rest[j + 1]) { operands.push(rest[++j]!); continue; }
      continue;
    }
    operands.push(arg);
  }
  return { name, modifiers, operands };
}

/** Find an unquoted heredoc marker (`<<'EOF'`, `<<-PY`) inside a single shell segment. */
export function findUnquotedHeredoc(segment: string): { marker: string; raw: string } | undefined {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (ch === '\\') { i += 1; continue; }
    if (quote === '"') { if (ch === '"') quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '<' && segment[i + 1] === '<' && segment[i + 2] !== '<') {
      const m = /^<<-?\s*\\?['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/.exec(segment.slice(i));
      if (m) return { marker: m[1]!, raw: m[0] };
    }
  }
  return undefined;
}

/**
 * Remove heredoc/herestring introducers (`<<[-]DELIM`, `<<<WORD`) from a segment, quote-aware.
 * The delimiter is shell syntax, never a positional file argument; without this `cat <<'EOF'`
 * tokenizes the marker as `<<EOF` and is mislabeled `Read <<EOF` for any delimiter name.
 */
export function stripHeredocIntroducers(segment: string): string {
  let out = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote === "'") { out += ch; if (ch === "'") quote = null; continue; }
    if (ch === '\\' && quote !== '"' && i + 1 < segment.length) { out += ch + segment[i + 1]!; i += 1; continue; }
    if (quote === '"') { out += ch; if (ch === '"') quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; out += ch; continue; }
    if (ch === '<' && segment[i + 1] === '<') {
      if (segment[i + 2] === '<') {
        // Here-string `<<<WORD`: skip the operator and its following word.
        let j = i + 3;
        while (j < segment.length && /[ \t]/.test(segment[j]!)) j += 1;
        while (j < segment.length && !/[\s;|&<>()]/.test(segment[j]!)) j += 1;
        i = j - 1;
        continue;
      }
      // Heredoc `<<DELIM` / `<<-DELIM`: skip optional dash, spaces and the quoted/bare delimiter.
      let j = i + 2;
      if (segment[j] === '-') j += 1;
      while (j < segment.length && /[ \t]/.test(segment[j]!)) j += 1;
      if (segment[j] === "'" || segment[j] === '"') {
        const q = segment[j]!;
        j += 1;
        while (j < segment.length && segment[j] !== q) j += 1;
        if (j < segment.length) j += 1;
      } else {
        if (segment[j] === '\\') j += 1; // `<<\EOF` backslash-quoted delimiter
        while (j < segment.length && /[A-Za-z0-9_]/.test(segment[j]!)) j += 1;
      }
      out += ' ';
      i = j - 1;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Return the target of the first top-level output redirection (`> file` / `>> file`) in a segment,
 * quote-aware. FD duplication (`2>&1`, `>&2`) and numeric targets are ignored. Used to name the
 * file a heredoc write (`cat > file <<EOF`) actually creates.
 */
export function extractOutputRedirectTarget(segment: string): string | undefined {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (ch === '\\' && i + 1 < segment.length) { i += 1; continue; }
    if (quote === '"') { if (ch === '"') quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch !== '>' || segment[i - 1] === '<') continue;
    // An FD-prefixed redirect (`2>err`, `1>/dev/null`) is not the canonical stdout artifact; skip it
    // so `cat 2>/dev/null > f <<EOF` names `f`, not `/dev/null`/the stderr log.
    if (/[0-9]/.test(segment[i - 1] ?? '')) continue;
    let j = i + 1;
    if (segment[j] === '>') j += 1;
    if (segment[j] === '&') {
      // `>&2` fd duplication (the '&' is directly attached) is not a file; `&> file` has '&' before '>'.
      if (/[0-9]/.test(segment[j + 1] ?? '')) continue;
      j += 1;
    }
    while (j < segment.length && /[ \t]/.test(segment[j]!)) j += 1;
    let target = '';
    let targetQuote: '"' | "'" | null = null;
    while (j < segment.length) {
      const c = segment[j]!;
      if (targetQuote === "'") { if (c === "'") targetQuote = null; else target += c; j += 1; continue; }
      if (targetQuote === '"') {
        if (c === '"') targetQuote = null;
        else if (c === '\\' && j + 1 < segment.length) { target += segment[j + 1]!; j += 2; continue; }
        else target += c;
        j += 1;
        continue;
      }
      if (c === "'" || c === '"') { targetQuote = c; j += 1; continue; }
      if (/\s/.test(c) || ';|&<>()'.includes(c)) break;
      target += c;
      j += 1;
    }
    if (target && !/^\d+$/.test(target) && target !== '/dev/null' && !target.endsWith('/dev/null')) return target;
  }
  return undefined;
}

/** Join shell lines continued by a trailing operator (`|`, `&&`, `||`, `>`, `<<`, `\`) so a split
 *  heredoc introducer (`cat >` / `"$f" <<EOF`) is read as one construct. A lone `&` (background)
 *  is not a continuation. */
export function joinShellContinuations(text: string): string[] {
  const logical: string[] = [];
  let buffer = '';
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (buffer) buffer = `${buffer} ${line}`;
    else buffer = line;
    const trimmed = buffer.replace(/\s+$/, '');
    const continues = /\\$|[|<>]$|&&$/.test(trimmed);
    if (continues) {
      if (trimmed.endsWith('\\')) buffer = trimmed.slice(0, -1);
      continue;
    }
    logical.push(buffer);
    buffer = '';
  }
  if (buffer.trim()) logical.push(buffer);
  return logical;
}

/** Normalize a raw shell command the way the presenter does before segmenting. */
export function normalizeShellCommand(rawCommand: string, root?: string): string {
  return stripRoot(unwrapShell(rawCommand), root).replace(ROOT_CD, '');
}

/**
 * The raw chain segments of the command's lead logical line — the exact list `presentShellCommand`
 * filters and summarizes. Shared by the presenter and run-level prologue detection so a skip count
 * always aligns with the segments actually rendered.
 */
export function commandLeadSegments(rawCommand: string, root?: string): string[] {
  const full = normalizeShellCommand(rawCommand, root);
  const headline = commandHeadline(full);
  const lead = joinShellContinuations(full).find(line => {
    const trimmed = line.trim();
    return Boolean(trimmed) && !trimmed.startsWith('#');
  }) ?? headline;
  return splitChainedCommands(lead);
}

/**
 * Number of identical leading chain segments shared by every command in a run. This is the
 * variant-proof root fix for repeated agent bootstrap: instead of recognizing each boilerplate
 * spelling, observe that the same prefix recurs across sibling calls and factor it out. Returns 0
 * when there is no common prefix worth removing (so callers keep the per-command heuristics).
 */
export function runCommonPrologueSegmentCount(rawCommands: readonly (string | undefined | null)[], root?: string): number {
  const lists = rawCommands
    .map(command => (typeof command === 'string' && command.trim() ? commandLeadSegments(command, root) : []))
    .filter(segments => segments.length > 0);
  if (lists.length < 2) return 0;
  const shortest = Math.min(...lists.map(segments => segments.length));
  const first = lists[0]!;
  let count = 0;
  while (count < shortest && lists.every(segments => segments[count] === first[count])) count += 1;
  return count;
}

/** True for a literal path argument, excluding flags, stdin marker, line ranges and `$(…)` substitutions. */
export function isConcreteFileArg(arg: string, program: string): boolean {
  if (!arg || arg.startsWith('-') || arg === '-') return false;
  if (/^\d+$/.test(arg)) return false;
  // Input-redirection operator / process substitution (`< f`, `<(…)`), command/arithmetic substitution.
  if (arg.startsWith('<') || arg.includes('$(') || arg.includes('`')) return false;
  if (program === 'sed' && /^\d+(?:,\d+)?p;?$/.test(arg)) return false;
  return true;
}
