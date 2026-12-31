#!/usr/bin/env node
// Layers of the server (apps/server/src), lowest first. A file imports its own module and lower layers only:
//
//   base           errors, process environment, identity helpers, metrics; knows nothing of sessions
//   kernel-fact    durable facts & settings (store, settings, journal); never reaches up into folding or delivery
//   kernel-engine  stateful engines & driver seam (timeline, terminal, agent-host, backends/*.ts); names no concrete backend
//   kernel-wire    orchestration & delivery wiring (sync, native, auxiliary) over facts and engines
//   kit            backends/shared/ and adapters/: what drivers are built from (child processes, hooks, waits)
//   drivers        backends/<name>/: one CLI each, written against the kernel's seam
//   features       git, workspace, orchestration, shares, stats, search, tasks, extensions, plugins, …
//   surfaces       routes and channels: protocol translation
//   root           app.ts and the CLI: the only place that names every module
//
// Drivers and features are one layer. Base, kernel, kit and root modules may import one another; a driver,
// a feature or a surface imports no other module of its own layer: a driver does not reach into another
// driver or a feature, a feature does not reach into another feature. What they need of each other is
// handed in by the root.
//
// Also: apps/server and apps/web do not import each other; what both need lives in packages/.
// Web and packages: packages/ never imports apps/; web's low-level directories never import app/; a module that
// has been given a public entry (SEAMS) is reached only through it (docs/guide/aif.md §5.1.1).
//
// What breaks these rules today is counted per module pair in scripts/layers-baseline.json: the number of
// files of the other module the pair reaches into. A pair may not grow and a new pair may not appear.
// (Files, not import statements: splitting a file in two does not add a dependency.)
//
// Above the driver contract no code names a built-in backend: what differs between Agents is a trait or a driver
// method (backends/types.ts), not a comparison of the id. A server module outside the drivers and the kit's
// plugins that compares a backend id with a built-in id literal is counted per module as `<module> -> builtin backend ids`
// (sites, not files), under the same baseline rule.
//
//   node scripts/check-layers.mjs            exit 1 and list the imports past the baseline
//   node scripts/check-layers.mjs --update   lower the baseline (it never raises an entry)
//   node scripts/check-layers.mjs --update --add '<from> -> <to>'   also record that pair at its current count
//   node scripts/check-layers.mjs --list     print every counted file and the imports behind it, grouped by pair
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = 'apps/server/src/';
const WEB = 'apps/web/src/';
const PACKAGES = 'packages/';
const baselinePath = join(root, 'scripts/layers-baseline.json');
const BUILTIN_BACKEND_IDS = new Set([...readFileSync(join(root, 'packages/contracts/src/agent-ids.ts'), 'utf8').match(/NATIVE_BACKEND_IDS = \[([^\]]*)\]/)[1].matchAll(/'([^']+)'/g)].map(match => match[1]));
const BACKEND_ID_COMPARISON = ' -> builtin backend ids';
/**
 * Pure presentation maps where a built-in id only selects artwork. These name a vendor for branding,
 * not for behaviour, so they are not P2 debt and are excluded from counting. A whole file may be
 * listed only when every id use in it is visual; pin a single site with an inline
 * `// layers: allow <reason>` marker (the line or the line above the comparison), which survives
 * imports being added above it.
 */
const P2_VISUAL_ALLOWLIST = [
  // Generated SVG/PNG mark artwork: the id selects which logo bytes render.
  { file: 'apps/web/src/components/agent-marks.tsx', why: 'brand mark artwork selection' },
];
const LAYERS_ALLOW_MARKER = 'layers: allow';
/**
 * Sites whose `kind`/`id` field is a different contract enum that merely reuses a built-in id spelling
 * (e.g. `AuxiliaryJobKind` has a `'chat'` member) are marked inline at the comparison.
 */
function hasInlineAllow(text, line) {
  const lines = text.split('\n');
  return [lines[line - 1], lines[line - 2]].some((candidate) => typeof candidate === 'string' && candidate.includes(LAYERS_ALLOW_MARKER));
}
const isExemptSite = (file, line) =>
  P2_VISUAL_ALLOWLIST.some(entry => entry.file === file && (entry.line === undefined || entry.line === line));
/**
 * Comparisons of a backend identifier (`backendId`, `driver.id`, `owner`, `preferredId`, `kind`,
 * `gatewayModelScope`, …) against a built-in id literal. `kind` is included because terminal kinds
 * carry the legacy `cursor` agent spelling and auxiliary jobs carry the `chat` spelling; each hit is
 * reviewed against its contract enum (see `P2_VISUAL_ALLOWLIST` and the baseline).
 */
function backendIdComparisons(file, text) {
  if (![...BUILTIN_BACKEND_IDS].some(id => text.includes(`'${id}'`) || text.includes(`"${id}"`) || text.includes('`' + id + '`'))) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const sites = [];
  const literal = node => (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && BUILTIN_BACKEND_IDS.has(node.text);
  // The compared value names an agent/backend identity, or a field that carries one (owner of a
  // runtime control, a terminal/auxiliary kind, a model-scope selector). Matched on the expression
  // text so call expressions such as `backendIdOf(session)` are caught too. `id` is matched only as
  // a whole word or a camelCase `…Id` suffix (case-sensitive), so `width`, `sidebar`, `valid`,
  // `grid`, `hidden` and friends are not mistaken for an identity.
  const names = node => /(?:owner|preferredId|gatewayModelScope|kind|agent|backend|provider|driver)/i.test(node.getText(source))
    || /(?:\bid\b|[a-z]Id\b)/.test(node.getText(source));
  const exempt = (file, line) => isExemptSite(file, line) || hasInlineAllow(text, line);
  const pushSite = (node, detail) => {
    const pos = source.getLineAndCharacterOfPosition(node.getStart(source));
    const line = pos.line + 1;
    if (exempt(file, line)) return;
    // Column keeps two comparisons on one line distinct so the baseline ceiling counts sites, not lines.
    sites.push(`${file}:${line}:${pos.character + 1} (${detail})`);
  };
  const visit = node => {
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(node.operatorToken.kind)) {
      const [id, other] = literal(node.right) ? [node.right, node.left] : literal(node.left) ? [node.left, node.right] : [];
      if (id && !literal(other) && names(other)) pushSite(node, node.getText(source).slice(0, 80));
    }
    // Switches are scanned on every layer that is above the driver contract (server features/surfaces
    // and all of web); driver modules are not scanned at all and may switch on their own id/flavour.
    if (ts.isSwitchStatement(node) && names(node.expression)) {
      const switchLine = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      for (const clause of node.caseBlock.clauses) {
        if (ts.isCaseClause(clause) && literal(clause.expression)) {
          const clausePos = source.getLineAndCharacterOfPosition(clause.getStart(source));
          const clauseLine = clausePos.line + 1;
          if (exempt(file, clauseLine) || exempt(file, switchLine)) continue;
          sites.push(`${file}:${clauseLine}:${clausePos.character + 1} (case ${clause.expression.getText(source)})`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}
const update = process.argv.includes('--update');
const list = process.argv.includes('--list');
const added = new Set(process.argv.flatMap((arg, at, all) => (arg === '--add' && all[at + 1] ? [all[at + 1]] : [])));
if (added.size && !update) {
  console.error('layers: --add only works with --update');
  process.exit(2);
}

// A module is a directory or a top-level file of apps/server/src; `backends/` is three kinds of module.
const LAYERS = [
  ['base', ['changes', 'assistant-capability.ts', 'errors.ts', 'extension-toggles.ts', 'exec.ts', 'locale.ts', 'version.ts', 'environment.ts', 'wsl.ts', 'compat.ts', 'server-log.ts', 'server-id.ts', 'mdns-name.ts',
    'connection-addresses.ts', 'discovery.ts', 'service-files.ts', 'loop-health.ts', 'crash-diagnostics.ts', 'compat-signals.ts', 'surface-drift.ts', 'safe-boundary.ts', 'pairing.ts', 'auth.ts',
    'process', 'prose', 'clientLogs.ts', 'sqlite-storage.ts', 'wal-checkpoint.ts', 'session-identity.ts', 'session-audience.ts', 'session-title.ts', 'task-workspace-identity.ts', 'task-params.ts', 'preview-formats.ts', 'memory', 'metrics', 'prompts', 'links', 'access', 'safe-http.ts']],
  ['kernel-fact', ['store.ts', 'store', 'settings', 'journal']],
  ['kernel-engine', ['timeline', 'terminal', 'agent-host', 'backends']],
  ['kernel-wire', ['sync', 'native', 'auxiliary']],
  ['kit', ['backends/shared', 'adapters', 'plugins-host']],
  ['drivers', ['backends/*']],
  ['features', ['git', 'workspace', 'task-workspaces', 'orchestration', 'shares', 'stats', 'search', 'tasks', 'extensions',
    'titles', 'conversation-rules', 'turn-summary', 'context-references', 'chat', 'council', 'room', 'workflows', 'agent-calls', 'session-messages', 'marks.ts', 'work-items', 'assistant', 'owner', 'appearance', 'themes', 'previews', 'push',
    'plugins', 'riffet-mcp', 'dictation', 'voice', 'monitor.ts', 'system.ts', 'storage', 'session-deletion.ts', 'update',
    'visualization.ts', 'static-assets.ts', 'math-assets.ts', 'diagram-assets.ts']],
  ['surfaces', ['routes', 'channels', 'mail', 'code-hosting']],
  ['root', ['app.ts', 'app-wiring.ts', 'index.ts', 'cli.ts', 'cli', 'doctor.ts']],
];
// Drivers and features are one rank: neither is below the other.
const RANK = { base: 0, 'kernel-fact': 1, 'kernel-engine': 2, 'kernel-wire': 3, kit: 4, drivers: 5, features: 5, surfaces: 6, root: 7 };
/** Layers whose modules may import one another. */
const OPEN = new Set(['base', 'kernel-fact', 'kernel-engine', 'kernel-wire', 'kit', 'root']);
const layerOf = new Map(LAYERS.flatMap(([layer, modules]) => modules.map(module => [module, layer])));

const WEB_FORBIDDEN_DESC = {
  'packages -> apps': 'shared packages under packages/ may not import app code under apps/',
  'web/components/ui -> web/app': 'base UI kit components may not import feature/shell code under apps/web/src/app/',
  'web/sync -> web/app': 'the web sync client may not import UI/feature code under apps/web/src/app/',
  'web/lib -> web/app': 'web library helpers under apps/web/src/lib/ may not import UI/feature code under apps/web/src/app/',
  'web/workspaceStore -> web/shell-ui': 'workspaceStore owns pane state and may not import Workbench/Sidebar/PaneTabBar/WorkspaceCanvas',
};

/**
 * Modules that have been given one public entry (docs/guide/aif.md §5.1.1): code outside `entry` does not import
 * `internal`. A path ending in `/` is a directory prefix; a file is written without its extension.
 */
const SEAMS = [
  {
    pair: 'web -> web/lib/api internals',
    internal: [`${WEB}lib/api/`],
    entry: [`${WEB}lib/api`, `${WEB}lib/api/`],
    why: 'transport, reachability and the outbox are reached through lib/api.ts, so an endpoint never re-implements auth, server routing or retries',
  },
  {
    pair: 'web -> web/NativeSession',
    internal: [`${WEB}app/terminal/NativeSession`],
    entry: [`${WEB}app/workbenchSession`, `${WEB}app/terminal/`],
    why: 'NativeSession is assembled once, in app/workbenchSession.tsx#renderWorkbenchSession, for both the single-pane and the multi-pane layout',
  },
];
const matches = (path, prefixes) => prefixes.some(prefix => (prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix));
const withoutExtension = path => path.replace(/\.(?:[cm]?[jt]s|tsx)$/, '');

const posix = path => path.split(sep).join('/');
/** The module a server-relative path belongs to. */
function moduleOf(path) {
  const parts = path.split('/');
  if (parts.length === 1) return parts[0];
  if (parts[0] !== 'backends' || parts.length === 2) return parts[0];
  return parts[1] === 'shared' ? 'backends/shared' : `backends/${parts[1]}`;
}
const layerOfModule = module => layerOf.get(module) ?? (module.startsWith('backends/') ? layerOf.get('backends/*') : undefined);

/** Resolves relative imports and workspace path aliases (`@/` in web, `@contracts`, `@riffet/*`) to repo-relative paths. */
function resolveTarget(file, specifier) {
  if (specifier.startsWith('.')) return posix(relative(root, resolve(root, dirname(file), specifier)));
  if (specifier.startsWith('@/')) return `${WEB}${specifier.slice(2)}`;
  if (specifier === '@contracts' || specifier === '@riffet/contracts') return 'packages/contracts/src/index.ts';
  if (specifier === '@riffet/plugin-api') return 'packages/plugin-api/src/index.ts';
  if (specifier === '@riffet/plugin-api/kit') return 'packages/plugin-api/src/kit/index.ts';
  if (specifier === '@riffet/plugin-api/experimental/agent') return 'packages/plugin-api/src/agent.ts';
  if (specifier === '@riffet/plugin-web') return 'packages/plugin-web/src/index.ts';
  return undefined;
}

const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', 'apps/server/src', 'apps/web/src', 'packages'], { cwd: root, encoding: 'utf8' })
  .split('\n').filter(file => /\.(?:[cm]?[jt]s|tsx)$/.test(file) && !/\.test\.[jt]sx?$/.test(file) && !file.includes('/released/'));

const problems = [];
/** `<from> -> <to>` to the files it imports there, each with the import sites behind it. */
const pairs = new Map();
const count = (pair, target, site) => {
  const targets = pairs.get(pair) ?? new Map();
  targets.set(target, [...(targets.get(target) ?? []), site]);
  pairs.set(pair, targets);
};

for (const file of files) {
  let text;
  try { text = readFileSync(resolve(root, file), 'utf8'); } catch { continue; }
  const inServer = file.startsWith(SERVER);
  const inWeb = file.startsWith(WEB);
  const inPackages = file.startsWith(PACKAGES);
  const from = inServer ? moduleOf(file.slice(SERVER.length)) : undefined;
  const fromLayer = from === undefined ? undefined : layerOfModule(from);
  if (inServer && fromLayer === undefined) {
    problems.push(`${file}: module \`${from}\` has no layer; add it to LAYERS in scripts/check-layers.mjs`);
    continue;
  }
  if (inServer && fromLayer !== 'drivers') for (const site of backendIdComparisons(file, text)) count(`${from}${BACKEND_ID_COMPARISON}`, site, site);
  // Every web module is above the driver contract: agent differences arrive as capabilities/traits.
  // Pure branding maps are excluded inside backendIdComparisons via P2_VISUAL_ALLOWLIST.
  if (inWeb) for (const site of backendIdComparisons(file, text)) count(`web${BACKEND_ID_COMPARISON}`, site, site);
  for (const { fileName: specifier } of ts.preProcessFile(text, true, true).importedFiles) {
    const target = resolveTarget(file, specifier);
    if (!target) continue;
    const site = `${file} (${specifier})`;
    if (inPackages) {
      if (target.startsWith('apps/')) count('packages -> apps', target, site);
      continue;
    }
    if (inWeb) {
      if (target.startsWith('apps/server/')) { count('apps/web -> apps/server', target, site); continue; }
      if (!target.startsWith(WEB)) continue;
      const bare = withoutExtension(target);
      for (const seam of SEAMS) {
        if (matches(bare, seam.internal) && !matches(withoutExtension(file), seam.entry)) count(seam.pair, target, site);
      }
      if (file.startsWith(`${WEB}components/ui/`) && target.startsWith(`${WEB}app/`)) {
        count('web/components/ui -> web/app', target, site);
      } else if (file.startsWith(`${WEB}sync/`) && target.startsWith(`${WEB}app/`)) {
        count('web/sync -> web/app', target, site);
      } else if (file.startsWith(`${WEB}lib/`) && target.startsWith(`${WEB}app/`)) {
        count('web/lib -> web/app', target, site);
      } else if (file.startsWith(`${WEB}app/workspace/workspaceStore`) && /(?:^|\/)(?:Workbench|Sidebar|PaneTabBar|WorkspaceCanvas)(?:\.|$)/.test(target)) {
        count('web/workspaceStore -> web/shell-ui', target, site);
      }
      continue;
    }
    if (target.startsWith('apps/web/')) { count('apps/server -> apps/web', target, site); continue; }
    if (!target.startsWith(SERVER)) continue;
    const to = moduleOf(target.slice(SERVER.length).replace(/\.[cm]?js$/, '.ts'));
    if (to === from) continue;
    const toLayer = layerOfModule(to);
    // A target outside the listed modules is an asset or a directory with no code; its importer is judged when code appears there.
    if (toLayer === undefined) continue;
    const lower = RANK[toLayer] < RANK[fromLayer];
    const peers = toLayer === fromLayer && OPEN.has(fromLayer);
    if (!lower && !peers) count(`${from} -> ${to}`, target, site);
  }
}

const counts = Object.fromEntries([...pairs].map(([pair, targets]) => [pair, targets.size]));
const sitesOf = targets => [...targets].sort(([a], [b]) => a.localeCompare(b)).map(([target, sites]) => `  ${target}\n${sites.map(site => `    ${site}`).join('\n')}`).join('\n');
const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : {};
const describe = pair => {
  if (pair in WEB_FORBIDDEN_DESC) return WEB_FORBIDDEN_DESC[pair];
  const seam = SEAMS.find(seam => seam.pair === pair);
  if (seam) return seam.why;
  if (pair.endsWith(BACKEND_ID_COMPARISON)) return 'backend differences are read from the driver (a trait or a method), not from its id';
  if (pair.startsWith('apps/')) return 'the server and the web app share code through packages/';
  const [from, to] = pair.split(' -> ');
  const [a, b] = [layerOfModule(from), layerOfModule(to)];
  return RANK[a] === RANK[b] ? `${a === b ? `${a} do` : `${a} and ${b} do`} not import one another` : `${a} may not import ${b}`;
};

if (list) {
  for (const [pair, targets] of [...pairs].sort(([a], [b]) => a.localeCompare(b))) console.log(`${pair}  (${describe(pair)})\n${sitesOf(targets)}`);
} else if (update) {
  const next = {};
  for (const [pair, current] of Object.entries(counts)) {
    if (pair in baseline) next[pair] = Math.min(baseline[pair], current);
    else if (added.has(pair)) next[pair] = current;
  }
  for (const pair of added) if (!(pair in counts)) console.warn(`layers: --add ${pair}: no such import, nothing recorded`);
  const sorted = Object.fromEntries(Object.entries(next).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(baselinePath, `${JSON.stringify(sorted, null, 2)}\n`);
  console.log(`layers: baseline written (${Object.keys(sorted).length} pairs, ${Object.values(sorted).reduce((sum, n) => sum + n, 0)} imported files)`);
} else {
  for (const [pair, targets] of pairs) {
    const limit = baseline[pair] ?? 0;
    if (targets.size > limit) problems.push(`${pair}: ${targets.size} files imported, baseline ${limit} — ${describe(pair)}\n${sitesOf(targets)}`);
  }
  const lowered = Object.entries(baseline).filter(([pair, limit]) => (counts[pair] ?? 0) < limit);
  if (lowered.length && !problems.length) console.log(`layers: ${lowered.length} pair(s) now below the baseline; run with --update to lock it in`);
}

if (problems.length) {
  console.error(problems.join('\n'));
  console.error('\nlayers: pass what the lower module needs as a parameter from app.ts, or move the shared piece down a layer.');
  process.exit(1);
}
if (!list && !update) console.log(`layers: hold (${files.length} files, ${Object.keys(baseline).length} baseline pairs, ${Object.values(baseline).reduce((sum, n) => sum + n, 0)} imported files).`);
