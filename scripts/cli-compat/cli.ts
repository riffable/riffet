import { readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import {
  getBackendCompatSpec,
  listBackendCompatSpecs,
  type BackendCompatSpec,
  type BackendProtocol,
} from './backends/index.js';
import { installedExecutable } from './backends/adapters.js';
import {
  compareVocabulary,
  exportRedactedDriftCandidate,
  redactString,
  extractCommittedVocabulary,
} from './drift.js';
import {
  BUILTIN_CLI_BACKENDS,
  checkManifestConsistency,
  loadManifest,
  mergeBackendRun,
  missingVersionEvidence,
  readDeclaredCliVersions,
  saveManifest,
  writeDeclaredTestedThrough,
  type BuiltinCliBackendId,
  type ScenarioId,
  type ScenarioVerdict,
} from './manifest.js';
import { CLI_COMPAT_VERIFYING_ENV } from '../../packages/plugin-api/src/kit/cli-version.js';
import { runAllActiveCleanups } from './sandbox.js';
import {
  TCK_CATEGORY_LABELS,
  TCK_SCENARIOS,
  runTckSuite,
  type TckCategory,
  type TckSuiteReport,
} from './tck.js';
import { checkUpstreamVersions, formatUpstreamTable, upstreamExitCode } from './upstream.js';
import { parseWeeklyArgs, runWeekly } from './weekly.js';
import { fetchCandidate } from './candidate.js';
import { CURSOR_WIRE_USAGE, runCursorWire } from './cursor-wire/index.js';

const VALID_PROTOCOLS = new Set<BackendProtocol>([
  'anthropic-messages',
  'openai-responses',
  'openai-chat',
  'google-generative-ai',
  'proprietary',
]);

function printUsage(): void {
  console.log([
    'Riffet Agent CLI Compatibility Toolkit (pnpm cli:compat)',
    '',
    'Usage:',
    '  pnpm cli:compat list',
    '  pnpm cli:compat check-manifest',
    '  pnpm cli:compat upstream [backend|all] [--json]   exit 10 when a backend is ahead of testedThrough, 1 on a failed channel',
    '  pnpm cli:compat run <backend|all> [options]',
    '  pnpm cli:compat fetch <backend> [version] --into <dir>   install a candidate CLI; prints its path last',
    '  pnpm cli:compat record <report.json>... [--summary <file.md>]   merge passing --out reports into the manifest',
    '  pnpm cli:compat weekly [--run] [--state-dir <dir>]   installed CLIs newer than testedThrough and this machine\'s compatibility signals',
    ...CURSOR_WIRE_USAGE,
    '',
    'Run options:',
    '  --scenario <id1,id2>     Comma-separated TCK scenario IDs',
    '  --bin <path>             Candidate CLI executable path',
    '  --prev-bin <path>        Previous CLI executable path (for cross-version-resume)',
    '  --plugin-dir <path>      External plugin directory (for out-of-tree plugin agents)',
    '  --protocol <proto>       Protocol for external plugin (anthropic-messages|openai-responses|openai-chat|google-generative-ai|proprietary)',
    '  --model <id>             Override model ID',
    '  --live                   Run against live account/gateway instead of MockLlmHub',
    '  --hooks <server|none>    Cursor mock: ask the CLI to run backend-driven hooks like the official server (default) or never, like a gateway',
    '  --installed-only         Skip a backend whose CLI is not on this machine instead of failing it',
    '  --keep                   Keep sandbox directory on disk after completion',
    '  --timeout <sec>          Per-scenario timeout in seconds (default: 120)',
    '  --write-manifest         Merge scenario verdicts back into compat-manifest.json',
    '  --export-drift <dir>     Export redacted drift JSON and failed mock TUI snapshots when available',
    '  --out <report.json>      Write full JSON report to file',
  ].join('\n'));
}

function cmdList(): void {
  console.log('=== Built-in CLI Backends ===');
  const specs = listBackendCompatSpecs();
  const headers = ['Backend', 'Label', 'Tier', 'Protocol', 'Command', 'Plugin', 'Restart'];
  const rows = specs.map(s => [
    s.id,
    s.label,
    s.tier,
    s.protocol,
    s.defaultCommand,
    s.requiresPlugin ?? '-',
    s.supportsRestartTakeover ? 'yes' : 'no',
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => r[i]!.length)));
  const fmt = (cells: readonly string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd();
  console.log(fmt(headers));
  console.log(widths.map(w => '-'.repeat(w)).join('  '));
  for (const row of rows) console.log(fmt(row));

  console.log('\n=== TCK Scenarios (40 total) ===');
  const byCategory = new Map<TckCategory, typeof TCK_SCENARIOS[number][]>();
  for (const scenario of TCK_SCENARIOS) {
    const list = byCategory.get(scenario.category) ?? [];
    list.push(scenario);
    byCategory.set(scenario.category, list);
  }
  for (const [category, label] of Object.entries(TCK_CATEGORY_LABELS) as Array<[TckCategory, string]>) {
    const list = byCategory.get(category) ?? [];
    console.log(`\n${label} (${list.length})`);
    for (const s of list) {
      console.log(`  - ${s.id.padEnd(30)} ${s.title}`);
    }
  }
}

function cmdCheckManifest(): number {
  const manifest = loadManifest();
  const declared = readDeclaredCliVersions();
  const result = checkManifestConsistency(manifest, declared);
  if (result.ok) {
    console.log(
      `compat-manifest.json is consistent with all ${BUILTIN_CLI_BACKENDS.length} built-in CLI backends (${TCK_SCENARIOS.length} scenarios).`,
    );
    return 0;
  }
  console.error(`compat-manifest.json consistency check failed (${result.errors.length} error(s)):`);
  for (const err of result.errors) {
    console.error(`  - ${err}`);
  }
  return 1;
}

async function cmdUpstream(args: string[]): Promise<number> {
  const target = args.filter(a => !a.startsWith('-'));
  const results = await checkUpstreamVersions({
    ...(target.length ? { backends: target } : {}),
  });
  console.log(args.includes('--json') ? JSON.stringify(results, null, 2) : formatUpstreamTable(results));
  return upstreamExitCode(results);
}

async function cmdFetch(args: string[]): Promise<number> {
  const at = args.indexOf('--into');
  const into = at >= 0 ? args[at + 1] : undefined;
  const [backend, version] = args.filter((_arg, index) => at < 0 || (index !== at && index !== at + 1));
  if (!backend || !into || !(BUILTIN_CLI_BACKENDS as readonly string[]).includes(backend)) {
    throw new Error(`Usage: pnpm cli:compat fetch <${BUILTIN_CLI_BACKENDS.join('|')}> [version] --into <dir>`);
  }
  console.log(await fetchCandidate(backend as BuiltinCliBackendId, version, into));
  return 0;
}

interface ParsedRunOptions {
  target: string;
  scenarios?: ScenarioId[];
  bin?: string;
  prevBin?: string;
  pluginDir?: string;
  protocol?: BackendProtocol;
  model?: string;
  live: boolean;
  cursorHooks?: 'server' | 'none';
  keep: boolean;
  installedOnly: boolean;
  timeoutSeconds: number;
  writeManifest: boolean;
  exportDriftDir?: string;
  outPath?: string;
}

function parseRunArgs(args: string[]): ParsedRunOptions {
  const target = args[0];
  if (!target || target.startsWith('-')) {
    throw new Error('Missing <backend|all> argument for `run`.');
  }
  let scenarios: ScenarioId[] | undefined;
  let bin: string | undefined;
  let prevBin: string | undefined;
  let pluginDir: string | undefined;
  let protocol: BackendProtocol | undefined;
  let model: string | undefined;
  let live = false;
  let cursorHooks: 'server' | 'none' | undefined;
  let keep = false;
  let installedOnly = false;
  let timeoutSeconds = 120;
  let writeManifest = false;
  let exportDriftDir: string | undefined;
  let outPath: string | undefined;

  const nextValue = (index: number, flag: string): string => {
    const val = args[index + 1];
    if (!val || val.startsWith('--')) throw new Error(`Flag ${flag} requires a value`);
    return val;
  };

  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    switch (arg) {
      case '--scenario':
        scenarios = nextValue(i, arg).split(',').map(s => s.trim()).filter(Boolean) as ScenarioId[];
        i += 1;
        break;
      case '--bin':
        bin = nextValue(i, arg);
        i += 1;
        break;
      case '--prev-bin':
        prevBin = nextValue(i, arg);
        i += 1;
        break;
      case '--plugin-dir':
        pluginDir = resolve(nextValue(i, arg));
        i += 1;
        break;
      case '--protocol': {
        const value = nextValue(i, arg) as BackendProtocol;
        if (!VALID_PROTOCOLS.has(value)) {
          throw new Error(`Invalid --protocol "${value}". Expected one of: ${[...VALID_PROTOCOLS].join(', ')}`);
        }
        protocol = value;
        i += 1;
        break;
      }
      case '--model':
        model = nextValue(i, arg);
        i += 1;
        break;
      case '--live':
        live = true;
        break;
      case '--hooks': {
        const value = nextValue(i, arg);
        if (value !== 'server' && value !== 'none') throw new Error('--hooks must be "server" or "none"');
        cursorHooks = value;
        i += 1;
        break;
      }
      case '--installed-only':
        installedOnly = true;
        break;
      case '--keep':
        keep = true;
        break;
      case '--timeout': {
        const sec = Number(nextValue(i, arg));
        if (!Number.isFinite(sec) || sec <= 0) throw new Error('--timeout must be a positive number');
        timeoutSeconds = sec;
        i += 1;
        break;
      }
      case '--write-manifest':
        writeManifest = true;
        break;
      case '--export-drift':
        exportDriftDir = resolve(nextValue(i, arg));
        i += 1;
        break;
      case '--out':
        outPath = resolve(nextValue(i, arg));
        i += 1;
        break;
      default:
        throw new Error(`Unknown option "${arg}"`);
    }
  }

  if (writeManifest && pluginDir) {
    throw new Error('--write-manifest cannot be used with --plugin-dir (compat-manifest.json tracks built-in CLI backends only).');
  }

  return {
    target,
    scenarios,
    bin,
    prevBin,
    pluginDir,
    protocol,
    model,
    live,
    ...(cursorHooks ? { cursorHooks } : {}),
    installedOnly,
    keep,
    timeoutSeconds,
    writeManifest,
    exportDriftDir,
    outPath,
  };
}

function formatSuiteSummaryTable(report: TckSuiteReport): string {
  const lines: string[] = [
    `\nBackend: ${report.backendId} (Tier ${report.tier}, mode=${report.mode}, version=${report.cliVersion ?? 'unknown'}, leakedMux=${report.leakedMux})`,
  ];
  const headers = ['Scenario', 'Status', 'Duration', 'Note'];
  const rows = report.results.map(r => [
    r.id,
    r.verdict.status,
    `${r.durationMs}ms`,
    r.verdict.note ?? '',
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => r[i]!.length)));
  const fmt = (cells: readonly string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd();
  lines.push(fmt(headers));
  lines.push(widths.map(w => '-'.repeat(w)).join('  '));
  for (const row of rows) lines.push(fmt(row));
  lines.push(
    `Totals: pass=${report.summary.pass}  fail=${report.summary.fail}  not-applicable=${report.summary['not-applicable']}  not-exercised=${report.summary['not-exercised']}`,
  );
  for (const { id, trace } of report.results) {
    if (trace) lines.push(`Surface snapshot (${id}): ${trace.status}${trace.file ? ' ' + trace.file : ''}`);
  }
  return lines.join('\n');
}

/** The vocabulary of earlier verified runs; the recordings under fixtures/ come from other scenarios. */
function vocabularyDiff(report: TckSuiteReport) {
  const recorded = loadManifest().backends[report.backendId]?.vocabulary;
  return compareVocabulary(recorded?.length ? recorded : extractCommittedVocabulary(report.backendId), report.observedVocabulary);
}

/**
 * Merges a passing run into compat-manifest.json and moves the declared `testedThrough` with it. A run with a
 * failed scenario or a leaked `riffet-mux` daemon is not recorded: the manifest only lists versions that work.
 */
function recordReport(report: TckSuiteReport): boolean {
  if (report.summary.fail > 0 || report.results.some(r => r.verdict.status === 'fail') || report.leakedMux || !report.cliVersion) {
    console.log(`Not recorded: "${report.backendId}" ${report.cliVersion ?? '(unknown version)'} ${report.leakedMux ? 'leaked a riffet-mux daemon' : 'has failed scenarios'}.`);
    return false;
  }
  const scenarios: Partial<Record<ScenarioId, ScenarioVerdict>> = {};
  for (const { id, verdict } of report.results) {
    const note = verdict.note && redactString(verdict.note).replace(/\s+/g, ' ').slice(0, 200);
    scenarios[id] = { status: verdict.status, ...(note ? { note } : {}) };
  }
  const current = loadManifest();
  const updated = mergeBackendRun(current, report.backendId, {
    tier: report.tier,
    testedThrough: report.cliVersion,
    testedAt: report.finishedAt.slice(0, 10),
    os: report.os,
    mode: report.mode,
    scenarios,
    ...(report.notes ? { notes: report.notes } : {}),
    ...(report.observedVocabulary ? { vocabulary: report.observedVocabulary.tokens } : {}),
  });
  if (updated === current) {
    const missing = missingVersionEvidence(current.backends[report.backendId], scenarios);
    console.log(`Not recorded: ${report.backendId} ${report.cliVersion} lacks evidence for ${missing.join(', ') || 'a newer release'}.`);
    return false;
  }
  saveManifest(updated);
  console.log(`Updated compat-manifest.json for "${report.backendId}".`);
  const testedThrough = updated.backends[report.backendId]?.testedThrough;
  if (testedThrough && (BUILTIN_CLI_BACKENDS as readonly string[]).includes(report.backendId)) {
    const changed = writeDeclaredTestedThrough(report.backendId as BuiltinCliBackendId, testedThrough);
    if (changed) console.log(`Updated cliVersions.testedThrough for "${report.backendId}" to ${testedThrough} in ${relative(process.cwd(), changed)}.`);
  }
  return true;
}

/** A Markdown account of one run for an issue or PR: versions, verdicts and vocabulary tokens only, redacted. */
function reportMarkdown(report: TckSuiteReport): string {
  const diff = vocabularyDiff(report);
  const failed = report.results.filter(result => result.verdict.status === 'fail');
  const counts = Object.entries(report.summary).filter(([, count]) => count > 0).map(([status, count]) => `${status} ${count}`).join(', ');
  return [
    `### ${report.backendId} ${report.cliVersion ?? '(unknown version)'}`,
    '',
    `${report.os}, ${report.mode}: ${counts}${report.leakedMux ? '; leaked a riffet-mux daemon' : ''}`,
    ...failed.length ? ['', '| Scenario | Note |', '|---|---|', ...failed.map(({ id, verdict }) => `| \`${id}\` | ${redactString(verdict.note ?? '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').slice(0, 200)} |`)] : [],
    ...diff.added.length || diff.missing.length ? ['', `Vocabulary: added ${diff.added.map(token => `\`${token}\``).join(' ') || 'none'}; missing ${diff.missing.map(token => `\`${token}\``).join(' ') || 'none'}`] : [],
    '',
  ].join('\n');
}

/** `record <report.json>...`: merges reports produced elsewhere (CI, `weekly --run`) without running the CLI again. */
function cmdRecord(args: string[]): number {
  const at = args.indexOf('--summary');
  const summaryPath = at >= 0 ? args[at + 1] : undefined;
  const files = args.filter((_arg, index) => at < 0 || (index !== at && index !== at + 1));
  if (!files.length) throw new Error('Usage: pnpm cli:compat record <report.json>... [--summary <file.md>]');
  const reports = files.flatMap(file => [JSON.parse(readFileSync(file, 'utf8')) as TckSuiteReport | TckSuiteReport[]].flat());
  const sections = reports.map(report => ({ markdown: reportMarkdown(report), recorded: recordReport(report) }));
  if (summaryPath) writeFileSync(summaryPath, sections.map(section => section.markdown).join('\n'), 'utf8');
  return sections.every(section => section.recorded) ? 0 : 1;
}

async function cmdRun(args: string[]): Promise<number> {
  // The candidate under test runs with full automation: that is what the suite verifies.
  process.env[CLI_COMPAT_VERIFYING_ENV] = '1';
  const opts = parseRunArgs(args);
  const specs: BackendCompatSpec[] = opts.target === 'all'
    ? listBackendCompatSpecs()
    : [
      getBackendCompatSpec(
        opts.target,
        opts.pluginDir
          ? {
            pluginDir: opts.pluginDir,
            ...(opts.protocol ? { protocol: opts.protocol } : {}),
            ...(opts.bin ? { command: opts.bin } : {}),
            ...(opts.model ? { model: opts.model } : {}),
          }
          : undefined,
      ),
    ];

  const reports: TckSuiteReport[] = [];
  let hasFailures = false;
  const skipped: string[] = [];

  for (const spec of specs) {
    if (opts.installedOnly && !installedExecutable(spec, opts.bin)) {
      console.log(`\nBackend: ${spec.id} — SKIPPED, no ${spec.defaultCommand} on this machine; nothing was verified for it.`);
      skipped.push(spec.id);
      continue;
    }
    const report = await runTckSuite({
      spec,
      scenarios: opts.scenarios,
      bin: opts.bin,
      prevBin: opts.prevBin,
      model: opts.model,
      live: opts.live,
      cursorHooks: opts.cursorHooks,
      keep: opts.keep,
      exportDriftDir: opts.exportDriftDir,
      timeoutSeconds: opts.timeoutSeconds,
    });
    reports.push(report);
    console.log(formatSuiteSummaryTable(report));

    if (report.summary.fail > 0 || report.leakedMux) {
      hasFailures = true;
    }

    const diff = vocabularyDiff(report);
    if (opts.exportDriftDir && (diff.added.length > 0 || report.summary.fail > 0)) {
      const exported = exportRedactedDriftCandidate(
        opts.exportDriftDir,
        spec.id,
        report.cliVersion ?? 'unknown',
        {
          diff,
          failedScenarios: report.results.filter(r => r.verdict.status === 'fail'),
          observedVocabulary: report.observedVocabulary,
        },
      );
      console.log(`Exported redacted drift candidate: ${exported.filePath}`);
    }

    if (opts.writeManifest && !recordReport(report)) hasFailures = true;
  }

  if (opts.outPath) {
    writeFileSync(
      opts.outPath,
      `${JSON.stringify(reports.length === 1 ? reports[0] : reports, null, 2)}\n`,
      'utf8',
    );
    console.log(`Wrote JSON report to ${opts.outPath}`);
  }

  if (skipped.length) console.log(`\nNot verified on this machine (CLI not installed): ${skipped.join(', ')}`);
  return hasFailures ? 1 : 0;
}

let signalCleanupInstalled = false;
let shuttingDown = false;

function installSignalCleanup(): void {
  if (signalCleanupInstalled) return;
  signalCleanupInstalled = true;
  const handleSignal = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`\nReceived ${signal}; cleaning up active compat sandboxes and mock servers...`);
    void runAllActiveCleanups()
      .catch(() => undefined)
      .finally(() => {
        process.exit(signal === 'SIGINT' ? 130 : 143);
      });
  };
  process.once('SIGINT', () => handleSignal('SIGINT'));
  process.once('SIGTERM', () => handleSignal('SIGTERM'));
}

async function main(): Promise<void> {
  installSignalCleanup();
  const argv = process.argv.slice(2);
  const subcommand = argv[0];
  if (!subcommand || subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    printUsage();
    process.exit(0);
  }

  let exitCode = 0;
  try {
    switch (subcommand) {
      case 'list':
        cmdList();
        break;
      case 'check-manifest':
        exitCode = cmdCheckManifest();
        break;
      case 'upstream':
        exitCode = await cmdUpstream(argv.slice(1));
        break;
      case 'run':
        exitCode = await cmdRun(argv.slice(1));
        break;
      case 'fetch':
        exitCode = await cmdFetch(argv.slice(1));
        break;
      case 'record':
        exitCode = cmdRecord(argv.slice(1));
        break;
      case 'cursor-wire':
        exitCode = await runCursorWire(argv.slice(1));
        break;
      case 'weekly':
        exitCode = (await runWeekly({ ...parseWeeklyArgs(argv.slice(1)), runSuite: cmdRun })).exitCode;
        break;
      default:
        console.error(`Unknown subcommand "${subcommand}".`);
        printUsage();
        exitCode = 1;
        break;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    exitCode = 1;
  }

  process.exit(exitCode);
}

void main();
