#!/usr/bin/env node
// Path & symlink hygiene rules across server, plugin-api, plugins, and macOS code:
//
//   unanchoredHomeSplit  `text.split(homedir())`: on Linux hosts where `/home/<user>` symlinks to
//                        `/data00/home/<user>`, `/home/<user>` is an interior substring and corrupts
//                        paths into `/data00~/...`. Use `abbreviateHomeInText` from `@riffet/plugin-api/kit`.
//   unsafeDotDotPrefix   `.startsWith('..')` without a path separator misclassifies filenames like
//                        `..notes.txt`. Use `isWithin` / `isWithinPath` / `isWithinCanonical`.
//   bareRealpathFallback `realpath(x).catch(() => x)` degrades to a non-canonical logical path on
//                        ENOENT, breaking comparisons against canonical paths under symlinked `$HOME`.
//                        Use `canonicalPath` / `canonicalPathSync` from `@riffet/plugin-api/kit`.
//   ancestorLstatToRoot  Walking `dirname(...)` up to `/` while rejecting `isSymbolicLink()` breaks
//                        every host with an OS-level symlinked `$HOME` or `/var`. Resolve the trusted
//                        base first and validate only managed segments below it via `ensureSafeDirectoryBelow`
//                        or `hasSymlinkBelow`.
//   swiftHomePrefix      `path.hasPrefix(home)` without a `/` boundary check turns `/Users/alice2` // privacy: allow illustrative placeholder home path
//                        into `~2` and misses symlink-resolved home paths.
//
// A deliberate exception carries `path-rules: allow <reason>` on the line or the line above.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

const SOURCES = [
  'apps/server/src',
  'apps/macos/Riffet',
  'packages/plugin-api/src',
  'packages/contracts/src',
  'plugins',
];
const SKIP_DIR = /(^|\/)(node_modules|build|dist|released|generated|fixtures|testing|test|RiffetTests)(\/|$)/;
const SKIP_FILE = /(\.test\.tsx?|\.spec\.tsx?|Tests\.swift|\.generated\.ts)$/;
const EXEMPT = new Set([
  'packages/plugin-api/src/kit/paths.ts',
]);

const LINE_RULES = [
  {
    id: 'unanchoredHomeSplit',
    lang: /\.(?:[cm]?[jt]s|tsx)$/,
    test: (line) => /\.split\(\s*(?:os\.)?homedir\(\)\s*\)/.test(line),
    hint: 'use abbreviateHomeInText() from @riffet/plugin-api/kit instead of .split(homedir())',
  },
  {
    id: 'unsafeDotDotPrefix',
    lang: /\.(?:[cm]?[jt]s|tsx)$/,
    test: (line) => /\.startsWith\(\s*['"]\.\.['"]\s*\)/.test(line),
    hint: 'use isWithin / isWithinPath / isWithinCanonical instead of .startsWith("..") without separator',
  },
  {
    id: 'bareRealpathFallback',
    lang: /\.(?:[cm]?[jt]s|tsx)$/,
    test: (line) => /\brealpath\([^)]+\)\.catch\(\s*\(\s*\)\s*=>\s*(?!undefined\b|null\b|false\b|''|"")[A-Za-z_$][\w$.]*\s*\)/.test(line),
    hint: 'use canonicalPath() from @riffet/plugin-api/kit instead of realpath(x).catch(() => x)',
  },
  {
    id: 'swiftHomePrefix',
    lang: /\.swift$/,
    test: (line) => /\.hasPrefix\(\s*(?:NSHomeDirectory\(\)|result\.home|home)\s*\)/.test(line),
    hint: 'enforce a "/" segment boundary and check resolved symlink spellings when matching home',
  },
];

function walk(dir, out) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const rel = relative(root, full).replace(/\\/g, '/');
    if (SKIP_DIR.test(rel)) continue;
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (st.isFile() && !SKIP_FILE.test(rel) && /\.(?:[cm]?[jt]s|tsx|swift)$/.test(rel)) out.push({ full, rel });
  }
}

function allowed(lines, index) {
  const cur = lines[index] ?? '';
  const prev = index > 0 ? lines[index - 1] : '';
  return /path-rules:\s*allow\b/.test(cur) || /path-rules:\s*allow\b/.test(prev);
}

/** Detect functions that walk `dirname` all the way to filesystem root while calling `lstat` + `isSymbolicLink`. */
function checkAncestorLstatToRoot(rel, lines, violations) {
  if (!/\.(?:[cm]?[jt]s|tsx)$/.test(rel)) return;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const walksToRoot = /(?:dirname\(\s*(\w+)\s*\)\s*===?\s*\1|\1\s*===?\s*dirname\(\s*\1\s*\)|parent\s*!==?\s*path|dirname\([^)]+\)\s*!==?)/.test(line);
    if (!walksToRoot || allowed(lines, i)) continue;
    const windowStart = Math.max(0, i - 15);
    const windowEnd = Math.min(lines.length, i + 15);
    const snippet = lines.slice(windowStart, windowEnd).join('\n');
    if (/\blstat(?:Sync)?\s*\(/.test(snippet) && /\.isSymbolicLink\s*\(/.test(snippet) && !/\breadlink(?:Sync)?\s*\(/.test(snippet)) {
      if (lines.slice(windowStart, windowEnd).some((l) => /path-rules:\s*allow\b/.test(l))) continue;
      violations.push({
        file: rel,
        line: i + 1,
        rule: 'ancestorLstatToRoot',
        hint: 'do not walk lstat/isSymbolicLink up to filesystem root; resolve a trusted base and use ensureSafeDirectoryBelow/hasSymlinkBelow',
      });
    }
  }
}

const files = [];
for (const source of SOURCES) walk(join(root, source), files);

const violations = [];
for (const { full, rel } of files) {
  if (EXEMPT.has(rel)) continue;
  const text = readFileSync(full, 'utf8');
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
    for (const rule of LINE_RULES) {
      if (!rule.lang.test(rel)) continue;
      if (rule.test(line) && !allowed(lines, i)) {
        violations.push({ file: rel, line: i + 1, rule: rule.id, hint: rule.hint });
      }
    }
  }
  checkAncestorLstatToRoot(rel, lines, violations);
}

if (violations.length) {
  console.error(`path rules: ${violations.length} violation(s):`);
  for (const v of violations) console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.hint}`);
  process.exit(1);
}
console.log(`path rules: hold (${files.length} files checked)`);
