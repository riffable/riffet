import {
  cleanLabel,
  commandHeadline,
  compactDisplayPath,
  compactSearchQuery,
  compactSearchScope,
  formatTargetList,
  shortFileLabels,
  stripRoot,
} from './toolTitle.js';
import {
  cleanSegment,
  commandLeadSegments,
  extractOutputRedirectTarget,
  findUnquotedHeredoc,
  gitSubcommand,
  isConcreteFileArg,
  isPrimaryFillerSegment,
  meaningfulSegmentsAfterHeadline,
  normalizeShellCommand,
  pickPrimarySegment,
  programOf,
  shellWords,
  splitChainedCommands,
  stripLeadingPrologue,
  SILENT_PROGRAMS,
} from './shellCommandParsing.js';
import type { ToolRowPresentation } from './toolPresentation.js';

/*
 * Presentation of shell command families for tool rows: inline python/node scripts, heredoc file
 * writes, search/git/gh/runner segments and the shell command orchestrator. Pure display logic;
 * isomorphic Kotlin port: ShellToolPresentation.kt.
 */

const INLINE_RUNTIMES = new Set(['python', 'python3', 'node', 'ruby', 'perl', 'tsx', 'bun', 'deno']);

/** Extract files referenced inside an inline Python/Node script body. */
function extractScriptFiles(body: string, root?: string): string[] {
  const candidates: string[] = [];
  // Explicit file API calls (`Path('...')`, `open('...')`, `readFileSync('...')`, `tarfile.open('...')`, etc.)
  const apiPattern = /\b(?:Path|open|readFileSync|writeFileSync|readFile|writeFile|connect|glob|unlink|remove|stat)\s*\(\s*[rfbu]?(['"])([^'"\n]{2,180})\1/g;
  for (const match of body.matchAll(apiPattern)) {
    const candidate = match[2]!.trim();
    if (looksLikeFilePath(candidate)) candidates.push(candidate);
  }
  if (!candidates.length) {
    // Fallback: string literals that look like repo/tmp paths with an extension.
    const literalPattern = /(['"])((?:\/tmp\/|~\/|\.?\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z0-9]{1,12})\1/g;
    for (const match of body.matchAll(literalPattern)) {
      const candidate = match[2]!.trim();
      if (looksLikeFilePath(candidate)) candidates.push(candidate);
    }
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const clean = stripRoot(raw, root);
    if (!seen.has(clean)) { seen.add(clean); unique.push(clean); }
  }
  return unique;
}

function looksLikeFilePath(value: string): boolean {
  if (!value || value.length < 3 || value.startsWith('/dev/') || /^https?:\/\//.test(value)) return false;
  if (/^(?:utf-?8|ascii|latin-?1|r|w|rb|wb|a|ab)$/i.test(value)) return false;
  // Require either a path separator or a realistic filename extension (avoid `v1.0` or `foo.bar` method strings).
  if (value.includes('/')) return !/\s/.test(value);
  return /\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|mdx|swift|kt|kts|py|rb|go|rs|sh|zsh|bash|yml|yaml|toml|po|xcstrings|plist|xml|html|css|sql|sqlite|db|log|txt|tgz|gz|zip|tar|csv|env|lock)$/i.test(value);
}

/** First meaningful comment line in an inline script (`# ...` or `// ...`). */
function extractScriptComment(body: string): string | undefined {
  const lines = body.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  for (const line of lines.slice(0, 2)) {
    if (line.startsWith('#!')) continue;
    const match = /^(?:#|\/\/)\s*(.+)$/.exec(line);
    if (match) {
      const note = cleanLabel(match[1]!);
      if (note.length >= 4 && note.length <= 72 && !/^coding[:=]/i.test(note)) return note;
    }
    break;
  }
  return undefined;
}

/** Extract inline script body from heredoc (`python3 - <<'PY'\n...`) or `-c`/`-e` flag. */
function parseInlineScript(
  program: string,
  chosenSegment: string,
  words: string[],
  fullCommand: string,
): { body: string; lines: number } | undefined {
  if (!INLINE_RUNTIMES.has(program)) return undefined;
  // Heredoc form: `python3 - <<'PY'\n<body>\nPY` (matched only outside quotes in the chosen segment)
  const heredoc = findUnquotedHeredoc(chosenSegment);
  if (heredoc) {
    const markerIdx = fullCommand.indexOf(heredoc.raw);
    const firstNl = fullCommand.indexOf('\n', markerIdx >= 0 ? markerIdx : 0);
    if (firstNl >= 0) {
      const rest = fullCommand.slice(firstNl + 1);
      const endMatch = new RegExp(`(?:^|\\r?\\n)[ \\t]*${heredoc.marker}(?:\\r?\\n|$)`).exec(rest);
      const body = (endMatch ? rest.slice(0, endMatch.index) : rest).trim();
      const lines = body ? body.split(/\r?\n/).length : 0;
      return { body, lines };
    }
    return { body: '', lines: 0 };
  }
  // `-c <code>` (python/sh) or `-e <code>` (node/ruby/perl), supporting multiline quoted arguments
  const flagIdx = words.findIndex((word, idx) => idx > 0 && (word === '-c' || word === '-e' || word === '--eval'));
  if (flagIdx > 0) {
    let rawBody = words[flagIdx + 1];
    if (fullCommand.includes('\n')) {
      for (const fullSeg of splitChainedCommands(fullCommand)) {
        const fullWords = shellWords(cleanSegment(fullSeg));
        if (programOf(fullWords[0]) !== program) continue;
        const fullFlagIdx = fullWords.findIndex((word, idx) => idx > 0 && (word === '-c' || word === '-e' || word === '--eval'));
        if (fullFlagIdx > 0 && fullWords[fullFlagIdx + 1] !== undefined) {
          rawBody = fullWords[fullFlagIdx + 1]!;
          break;
        }
      }
    }
    if (rawBody !== undefined) {
      const body = rawBody.trim();
      return { body, lines: body ? body.split(/\r?\n/).length : 0 };
    }
  }
  return undefined;
}

/** 5-tier presentation for inline `python3` / `node` scripts. */
function presentInlineScript(
  program: string,
  script: { body: string; lines: number },
  diffPaths: string[],
  extraCommands: number | undefined,
  root?: string,
): ToolRowPresentation {
  // Tier 1: observed file edits -> upgrade to Edit with affected files
  if (diffPaths.length > 0) {
    if (diffPaths.length === 1) {
      const p = compactDisplayPath(diffPaths[0]!, root);
      return {
        icon: 'edit', verb: 'Edit', prefix: program, primary: p, primaryKind: 'path',
        ...(extraCommands ? { extraCommands } : { mergeKey: `edit:${program}:${diffPaths[0]}` }),
      };
    }
    const labels = shortFileLabels(diffPaths);
    return {
      icon: 'edit', verb: 'Edit', prefix: program,
      primary: labels.slice(0, 2).join(', '),
      primaryKind: 'code',
      ...(diffPaths.length > 2 ? { extraFiles: diffPaths.length - 2 } : {}),
      ...(extraCommands ? { extraCommands } : {}),
    };
  }
  // Tier 2: meaningful leading comment
  const note = extractScriptComment(script.body);
  if (note) {
    return { icon: 'execute', verb: 'Run', prefix: program, primary: note, primaryKind: 'prose', ...(extraCommands ? { extraCommands } : {}) };
  }
  // Tier 3: static scan of files touched/read inside the script
  const files = extractScriptFiles(script.body, root);
  if (files.length === 1) {
    const p = compactDisplayPath(files[0]!, root);
    return {
      icon: 'execute', verb: 'Run', prefix: program, primary: p, primaryKind: 'path',
      ...(extraCommands ? { extraCommands } : { mergeKey: `script:${program}:${files[0]}` }),
    };
  }
  if (files.length > 1) {
    const labels = shortFileLabels(files);
    return {
      icon: 'execute', verb: 'Run', prefix: program,
      primary: formatTargetList(labels, 2),
      primaryKind: 'code',
      ...(extraCommands ? { extraCommands } : {}),
    };
  }
  // Tier 4: short one-liner expression
  if (script.lines <= 1 && script.body) {
    const expr = cleanLabel(script.body.replace(/^(?:import\s+[\w.,\s]+;\s*)+/, ''));
    // A body that is itself an unresolved nested heredoc/substitution fragment (`-e "$(cat <<'TS'"`)
    // is not a usable expression; fall through to the program/line-count label.
    const isFragment = /^["']?\$\(/.test(expr) || expr.includes('<<');
    if (expr && expr.length <= 32 && !isFragment) {
      return { icon: 'execute', verb: 'Run', prefix: program, primary: expr, primaryKind: 'code', ...(extraCommands ? { extraCommands } : {}) };
    }
  }
  // Tier 5: fallback with line count (never verbose "inline script")
  return {
    icon: 'execute', verb: 'Run', primary: program, primaryKind: 'code',
    ...(script.lines > 1 ? { lineCount: script.lines } : {}),
    ...(extraCommands ? { extraCommands } : {}),
  };
}

/** Parse a `rg`/`grep`/`find`/`fd` shell segment into compact Search presentation. */
function presentSearchSegment(program: string, args: string[], extraCommands: number | undefined, root?: string): ToolRowPresentation | undefined {
  const shortVal = program === 'rg' ? 'efgtTABCmMjEr' : program === 'fd' ? 'etEdSocj' : 'efABCmdD';
  const patterns: string[] = [];
  const operands: string[] = [];
  let listFiles = false;
  if (program === 'find') {
    const start = args.findIndex(a => a.startsWith('-') || a === '!' || a === '(');
    const paths = start < 0 ? args : args.slice(0, start);
    const names = args.flatMap((a, idx) => /^-(?:i?name|i?path|i?regex)$/.test(a) && args[idx + 1] ? [args[idx + 1]!] : []);
    const scope = compactSearchScope(paths.find(p => p !== '.' && p !== './'), root);
    if (!names.length) return { icon: 'read', verb: 'List', primary: scope ?? '.', primaryKind: 'code', ...(extraCommands ? { extraCommands } : {}) };
    return { icon: 'search', verb: 'Search', primary: compactSearchQuery(names.join('|')), primaryKind: 'code', ...(scope ? { secondary: scope } : {}), ...(extraCommands ? { extraCommands } : {}) };
  }
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--files') { listFiles = true; continue; }
    if (arg === '--') { operands.push(...args.slice(i + 1)); break; }
    if (arg === '-e' || arg === '--regexp') { if (args[i + 1]) patterns.push(args[++i]!); continue; }
    if (arg.startsWith('--regexp=')) { patterns.push(arg.slice('--regexp='.length)); continue; }
    if (arg.startsWith('--')) {
      if (!arg.includes('=') && /^--(?:glob|iglob|type|type-not|include|exclude|max-count|max-depth|max-columns|max-columns-duration|context|after-context|before-context|file|ignore-file|color|encoding|sort|sortr|threads|field-match-separator|path-separator|colorscheme|replace|column)$/.test(arg)) i += 1;
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const last = arg[arg.length - 1]!;
      if (shortVal.includes(last) && arg.length === 2) i += 1;
      continue;
    }
    operands.push(arg);
  }
  if (listFiles) {
    const scope = compactSearchScope(operands[0], root);
    return {
      icon: 'read', verb: 'List',
      primary: scope ?? '.',
      primaryKind: 'code',
      ...(extraCommands ? { extraCommands } : {}),
    };
  }
  const query = patterns.length ? patterns.join('|') : operands.shift();
  if (!query) return undefined;
  const scope = compactSearchScope(operands[0], root);
  return {
    icon: 'search', verb: 'Search', primary: compactSearchQuery(query), primaryKind: 'code',
    ...(scope ? { secondary: scope } : {}),
    ...(extraCommands ? { extraCommands } : {}),
  };
}

/** Present a `git` shell segment cleanly (`Git  merge main`, `Git  diff --stat apps/macos`). */
function presentGitSegment(args: string[], fetchRef: string | undefined, extraCommands: number | undefined, root?: string): ToolRowPresentation {
  const sub = gitSubcommand(args);
  if (!sub.name) return { icon: 'git', verb: 'Git', primary: 'git', primaryKind: 'code', ...(extraCommands ? { extraCommands } : {}) };
  const subLabel = [sub.name, ...sub.modifiers.slice(0, 1)].join(' ');
  const cleanedOps = sub.operands
    .map(op => (op === 'FETCH_HEAD' && fetchRef ? fetchRef : stripRoot(op, root)))
    .filter(op => op && op !== '.');
  let secondary: string | undefined;
  if (cleanedOps.length === 1) {
    const op = cleanedOps[0]!;
    secondary = op.includes('/') && !op.startsWith('refs/') ? compactDisplayPath(op, root) : op;
  } else if (cleanedOps.length > 1) {
    secondary = formatTargetList(shortFileLabels(cleanedOps), 2);
  }
  if (secondary && secondary.length > 44) secondary = `${secondary.slice(0, 42)}…`;
  return {
    icon: 'git', verb: 'Git', primary: subLabel, primaryKind: 'code',
    ...(secondary ? { secondary } : {}),
    ...(extraCommands ? { extraCommands } : { mergeKey: `git:${subLabel}:${secondary ?? ''}` }),
  };
}

const GH_API_VALUE_FLAGS = new Set(['-X', '--method', '-q', '--jq', '-H', '--header', '-f', '-F', '--raw-field', '--field', '--input', '--hostname', '--cache', '-t', '--template', '-p', '--preview']);

/** Present a `gh` (GitHub CLI) command cleanly and enable polling merges (`actions/runs/…/jobs`). */
function presentGhSegment(args: string[], extraCommands: number | undefined): ToolRowPresentation {
  const sub = args[0] ?? '';
  if (sub === 'api') {
    let endpoint = '';
    for (let i = 1; i < args.length; i += 1) {
      const arg = args[i]!;
      if (GH_API_VALUE_FLAGS.has(arg)) { i += 1; continue; }
      if (arg.startsWith('-')) continue;
      endpoint = arg;
      break;
    }
    const shortEndpoint = endpoint.replace(/^\/?repos\/[^/]+\/[^/]+\//, '');
    const generalized = shortEndpoint.replace(/\/\d+(?=\/|$)/g, '/…');
    return {
      icon: 'execute', verb: 'Run', primary: 'gh api', primaryKind: 'code',
      ...(shortEndpoint ? { secondary: shortEndpoint } : {}),
      ...(extraCommands ? { extraCommands } : {}),
      ...(!extraCommands && shortEndpoint ? { mergeKey: `gh-api:${generalized}` } : {}),
      ...(generalized !== shortEndpoint ? { mergedSecondary: generalized } : {}),
    };
  }
  const rest = args.slice(1).filter(a => !a.startsWith('-'));
  const subCmd = rest[0] ? `gh ${sub} ${rest[0]}` : sub ? `gh ${sub}` : 'gh';
  const arg = rest[1];
  return {
    icon: 'execute', verb: 'Run', primary: subCmd, primaryKind: 'code',
    ...(arg ? { secondary: arg } : {}),
    ...(extraCommands ? { extraCommands } : { mergeKey: `gh:${subCmd}:${arg ?? ''}` }),
  };
}

const RUNNER_TOOLS = new Set(['pnpm', 'npm', 'yarn', 'bun', 'npx', 'pnpx', 'cargo', 'go', 'swift', 'xcodebuild', 'gradle', 'gradlew', 'pytest', 'vitest', 'jest', 'make', 'docker', 'kubectl', 'uv', 'poetry', 'pip', 'pip3']);

function presentRunnerSegment(program: string, args: string[], extraCommands: number | undefined, root?: string): ToolRowPresentation {
  // Drop common noise flags with values (`--pack-destination <dir>`, `--cwd <dir>`, `-C <dir>`).
  const kept: string[] = [];
  let testFilter: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if ((arg === '--tests' || arg === '-k') && args[i + 1]) {
      testFilter = args[++i]!.replace(/^['"]|['"]$/g, '');
      continue;
    }
    if (/^(?:-C|--cwd|--prefix|--pack-destination|--reporter|--config)$/.test(arg)) { i += 1; continue; }
    if (arg.startsWith('--')) continue;
    if (arg.startsWith('-') && arg.length <= 3) continue;
    kept.push(stripRoot(arg, root));
  }
  let primary = program;
  let secondary: string | undefined;
  let extraFiles: number | undefined;
  if (program === 'npx' || program === 'pnpx') {
    const tool = kept.shift();
    const sub = kept.shift();
    primary = [tool, sub].filter(Boolean).join(' ') || program;
    secondary = kept[0] ? compactDisplayPath(kept[0], root) : undefined;
    if (kept.length > 1) extraFiles = kept.length - 1;
  } else if (kept.length > 0) {
    // Keep up to 2 subcommand words (`pnpm aif context`, `pnpm build`, `vitest run`).
    const sub1 = kept[0]!;
    const sub2 = kept[1] && !kept[1].includes('/') && !kept[1].includes('.') && !kept[1].startsWith(':') && kept[1].length <= 16 ? kept[1] : undefined;
    primary = sub2 ? `${program} ${sub1} ${sub2}` : `${program} ${sub1}`;
    const restStart = sub2 ? 2 : 1;
    const rest = kept.slice(restStart);
    if (testFilter) {
      const shortClass = testFilter.includes('.') ? testFilter.split('.').at(-1)! : testFilter;
      secondary = shortClass;
      if (rest.length > 0) extraCommands = (extraCommands ?? 0) + rest.length;
    } else if (rest[0]) {
      secondary = rest[0].includes('/') ? compactDisplayPath(rest[0], root) : rest[0];
      if (rest.length > 1) extraFiles = rest.length - 1;
    }
  }
  if (secondary && secondary.length > 44) secondary = `${secondary.slice(0, 42)}…`;
  return {
    icon: 'execute', verb: 'Run', primary, primaryKind: 'code',
    ...(secondary ? { secondary } : {}),
    ...(extraFiles ? { extraFiles } : {}),
    ...(extraCommands ? { extraCommands } : {}),
    ...(!extraCommands && !extraFiles ? { mergeKey: `run:${primary}:${secondary ?? ''}` } : {}),
  };
}

/** Present a shell command deterministically without leaking noisy flags, pipes or heredocs. */
export function presentShellCommand(
  rawCommand: string,
  diffPaths: string[],
  root?: string,
  skipLeadingSegments = 0,
): ToolRowPresentation {
  const full = normalizeShellCommand(rawCommand, root);
  const headline = commandHeadline(full);
  const leadSegments = commandLeadSegments(rawCommand, root);
  const rawSegments = skipLeadingSegments > 0 ? leadSegments.slice(skipLeadingSegments) : leadSegments;
  let activeSegments = stripLeadingPrologue(rawSegments.filter(seg => {
    const words = shellWords(cleanSegment(seg));
    return words.length > 0 && !SILENT_PROGRAMS.has(programOf(words[0]));
  }));
  if (!activeSegments.length || activeSegments.every(segment => isPrimaryFillerSegment(segment))) {
    const later = meaningfulSegmentsAfterHeadline(full);
    if (later.length) activeSegments = later;
  }
  if (!activeSegments.length) {
    return { icon: 'execute', verb: 'Run', primary: headline.slice(0, 48), primaryKind: 'code' };
  }
  const extraCommands = activeSegments.length > 1 ? activeSegments.length - 1 : undefined;
  const { primary: chosen, fetchRef } = pickPrimarySegment(activeSegments);
  const cleaned = cleanSegment(chosen);
  const words = shellWords(cleaned);
  const program = programOf(words[0]);
  const args = words.slice(1);

  // 1. Inline scripts (`python3 - <<'PY'`, `python3 -c`, `node -e`)
  const script = parseInlineScript(program, chosen, words, full);
  if (script) return presentInlineScript(program, script, diffPaths, extraCommands, root);

  // 2. Git commands
  if (program === 'git') return presentGitSegment(args, fetchRef, extraCommands, root);

  // 3. GitHub CLI
  if (program === 'gh') return presentGhSegment(args, extraCommands);

  // 4. Search commands (`rg`, `grep`, `find`, `fd`)
  if (program === 'rg' || program === 'grep' || program === 'egrep' || program === 'fgrep' || program === 'find' || program === 'fd' || program === 'fdfind') {
    const searched = presentSearchSegment(program, args, extraCommands, root);
    if (searched) return searched;
  }

  // 4b. Heredoc file writes (`cat > file <<'EOF'`, `tee file <<EOF`): the artifact is the redirect
  //     target (cat) or first positional file (tee), and the delimiter is syntax, not a path —
  //     otherwise cat reads the marker as a file and the row becomes `Read <<EOF` for any delimiter.
  if ((program === 'cat' || program === 'tee') && findUnquotedHeredoc(chosen)) {
    const outFile = program === 'cat'
      ? extractOutputRedirectTarget(chosen)
      : args.find(arg => !arg.startsWith('-'));
    if (outFile) {
      const target = compactDisplayPath(outFile, root);
      return {
        icon: 'edit', verb: 'Write', primary: target, primaryKind: 'path',
        ...(extraCommands ? { extraCommands } : { mergeKey: `write:${target}` }),
      };
    }
  }

  // 5. File reading commands (`cat`, `head`, `tail`, `nl`, `less`, `sed -n`)
  if (program === 'cat' || program === 'head' || program === 'tail' || program === 'nl' || program === 'less' || (program === 'sed' && args.some(a => a === '-n' || /^-[a-z]*n/.test(a)))) {
    const files = args.filter(a => isConcreteFileArg(a, program));
    if (files.length === 1) {
      return { icon: 'read', verb: 'Read', primary: compactDisplayPath(files[0]!, root), primaryKind: 'path', ...(extraCommands ? { extraCommands } : {}) };
    }
    if (files.length > 1) {
      return { icon: 'read', verb: 'Read', primary: formatTargetList(shortFileLabels(files), 2), primaryKind: 'code', ...(extraCommands ? { extraCommands } : {}) };
    }
  }

  // 6. Directory listings (`ls`, `tree`)
  if (program === 'ls' || program === 'tree') {
    const positional = args.filter(a => !a.startsWith('-'));
    if (positional.length === 0) {
      return { icon: 'read', verb: 'List', primary: '.', primaryKind: 'code', ...(extraCommands ? { extraCommands } : {}) };
    }
    // `ls $(dirname f)` / `ls $(command -v x)` keep the substitution as one token but it is not a
    // concrete scope; fall through to the generic Run label instead of printing the expression.
    const concrete = positional.filter(a => !a.includes('$(') && !a.includes('`') && !a.startsWith('<('));
    if (concrete.length > 0) {
      const scope = compactSearchScope(concrete[0]!, root);
      return { icon: 'read', verb: 'List', primary: scope ?? '.', primaryKind: 'code', ...(extraCommands ? { extraCommands } : {}) };
    }
  }

  // 7. Package managers, test runners & build tools
  if (RUNNER_TOOLS.has(program)) return presentRunnerSegment(program, args, extraCommands, root);

  // 7b. SQLite CLI (`sqlite3 <db> "<sql>"`)
  if (program === 'sqlite3') {
    const positional = args.filter(a => !a.startsWith('-'));
    const db = positional[0];
    const sql = positional[1]?.trim();
    const shortSql = sql && sql.startsWith('.') && sql.length <= 20 ? sql : undefined;
    const target = db ? compactDisplayPath(db, root) : undefined;
    return {
      icon: 'execute', verb: 'Run',
      ...(target ? { prefix: 'sqlite3', primary: target, primaryKind: 'path' as const } : { primary: 'sqlite3', primaryKind: 'code' as const }),
      ...(shortSql ? { secondary: shortSql } : {}),
      ...(extraCommands ? { extraCommands } : {}),
      ...(!extraCommands && db ? { mergeKey: `sqlite3:${stripRoot(db, root)}:${shortSql ?? ''}` } : {}),
    };
  }

  // 8. Script file invocation (`python3 scripts/foo.py`, `node scripts/release.mjs`)
  if (INLINE_RUNTIMES.has(program) && args[0] && !args[0].startsWith('-')) {
    return {
      icon: 'execute', verb: 'Run', prefix: program, primary: compactDisplayPath(args[0], root), primaryKind: 'path',
      ...(args[1] && !args[1].startsWith('-') ? { secondary: args[1] } : {}),
      ...(extraCommands ? { extraCommands } : {}),
    };
  }

  // 9. General cleaned command fallback
  const compact = cleanLabel(cleaned);
  return {
    icon: 'execute', verb: 'Run',
    primary: compact.length > 56 ? `${compact.slice(0, 54)}…` : compact,
    primaryKind: 'code',
    ...(extraCommands ? { extraCommands } : {}),
  };
}
