/**
 * Records a scenario against a real agent CLI for the replay tests (docs/guide/aif.md §5.4).
 *
 *   pnpm record antigravity auto-mode-fallback < agy.log
 *   pnpm record antigravity file-edit <conversation.db> <step-index> <cli-version>
 *   pnpm record <codex|traex> <scenario|all> [--out <dir> | --check]
 *   pnpm record claude <scenario|all> [--profile <name>] [--model <id>] [--out <dir> | --check]   (scripts/record-claude.ts)
 *   pnpm record cursor frames <scenario> --from <capture.json> [--out <dir>]
 *   pnpm record grok screen --from <cli-compat-report.json>
 *   pnpm record claude frames [--out <dir>] [--scenes <group,...>]   (scripts/probe-claude-e2e.ts --mock)
 *   pnpm record claude screen <cli-version> <scenario> < redacted-screen.txt
 *
 * `traex` is TRAE CLI, a fork of Codex that runs through the same driver (`traexFlavor`); it records the
 * scenarios listed for it in `RECORDED_CLIS`, into fixtures/traex/. It has no observation, so no hooks.
 *
 * Codex: drives `CodexBackendAdapter` over the App Server with an in-memory host and keeps every
 * message that crossed the `CodexAppServerClient` seam, in a scratch project with two small files.
 * Uses the CLI's own configuration (model, provider, sign-in), like scripts/probe-codex-e2e.ts.
 * Output, under apps/server/src/backends/codex/fixtures/ (or `--out <dir>`):
 * - app-server/<cli version>/<scenario>.jsonl: what crossed the seam;
 * - rollout/<cli version>/<scenario>.jsonl: the thread's rollout file, reduced to the records the
 *   rollout parsers read (`ROLLOUT_KEEP`).
 * Then run `npx vitest run apps/server/src/backends/codex/recordings.test.ts -u` to write the expected
 * rows and parser outputs.
 *
 * `--check` is the drift check (docs/guide/aif.md §5.4): it records into a scratch directory instead and
 * reports, without writing to the repository, whether the installed CLI is newer than the newest
 * recording, which notification methods and item types appeared (drift on a newer CLI, a note on the
 * recorded one, where it is only this run's timing) or were not sent this run (a note), whether every
 * scenario still produced its required rows (`scenarioProblems`), whether the hooks still match what
 * `observation.ts` relies on (`hookProblems`), and whether replaying the fresh
 * recording yields the rows the real run did. Exit 1 on any drift.
 *
 * The hooks run as in Riffet (`observation.ts`), from a scratch state directory, and their payloads are
 * recorded with the App Server messages. Confirming them writes the CLI's hook trust to the user's
 * `config.toml`, under the same keys the running Riffet's hooks use, so the confirmations found there
 * before the run are written back afterwards through the CLI's own `config/batchWrite`.
 *
 * Recordings are committed to a public repository, so machine paths, the user name, URLs and model
 * ids are replaced with synthetic text, and accounts, rate limits and provider configuration are
 * dropped (`redact`). Read the diff before committing; `pnpm check:privacy` scans it too.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { CodexAppServer } from '../apps/server/src/backends/shared/codex-app-server.js';
import { resolveCliExecutable } from '../apps/server/src/backends/shared/cli-resolve.js';
import { transcriptLines } from '../apps/server/src/backends/shared/transcript-file.js';
import { probeAppServer } from '../apps/server/src/backends/codex/config.js';
import type { CodexAppServerClient } from '../apps/server/src/backends/shared/codex-app-server.js';
import { CODEX_SCENARIOS, RECORDED_CLIS, formatRecording, hookProblems, parseRecording, recordHooks, recordingFactory, recordingHarness, replayFactory, runScenario, scenarioProblems, type RecordedCli, type RecordedMessage, type Recording } from '../apps/server/src/backends/codex/recording.js';
import type { JournalRow } from '../apps/server/src/journal/journal.js';

const root = join(import.meta.dirname, '..');
const [backend, scenarioName, ...rest] = process.argv.slice(2);
if (backend === 'antigravity' && scenarioName === 'auto-mode-fallback') {
  // A launch log can include paths and credentials. Retain only these two native diagnostics.
  let requested: string | undefined;
  for await (const line of createInterface({ input: process.stdin })) {
    const event = /^I\d{4} [\d:.]+ +\d+ (manager\.go:\d+\] (SetCycleMode called: auto|auto mode is unavailable, falling back to default))$/.exec(line);
    if (!event) continue;
    const sanitized = `I0101 00:00:00.000000 1 ${event[1]}`;
    if (event[2] === 'SetCycleMode called: auto') requested = sanitized;
    else if (requested) {
      writeFileSync(join(root, 'plugins/riffet/antigravity/fixtures/auto-mode-fallback.txt'), `${requested}\n${sanitized}\n`);
      process.exit(0);
    }
  }
  throw new Error('The log contains no confirmed Auto mode fallback');
}
if (backend === 'antigravity' && scenarioName === 'file-edit') {
  const { recordFileEdit } = await import('./record-antigravity.js');
  recordFileEdit(rest, join(root, 'plugins/riffet/antigravity/fixtures/file-edit.json'));
  process.exit(0);
}
if (backend === 'cursor' && scenarioName === 'frames') {
  const { recordCursorFrames } = await import('./record-cursor-frames.js');
  await recordCursorFrames(rest, join(root, 'plugins/riffet/cursor/fixtures/frames'));
  process.exit(0);
}
if (backend === 'grok' && scenarioName === 'screen') {
  const from = rest.indexOf('--from');
  if (from < 0 || !rest[from + 1]) throw new Error('usage: pnpm record grok screen --from <cli-compat-report.json>');
  const report = JSON.parse(readFileSync(rest[from + 1]!, 'utf8'));
  if (report.backendId !== 'riffet.grok' || report.mode !== 'mock-llm') throw new Error('Only an isolated Grok TCK report can supply this recording');
  const version = /^\d+\.\d+\.\d+$/.test(report.cliVersion ?? '') ? report.cliVersion : undefined;
  const raw = report.results?.flatMap((result: { checks: Array<{ detail?: { grokScreen?: string } }> }) => result.checks)
    .find((check: { detail?: { grokScreen?: string } }) => check.detail?.grokScreen?.includes('LONG_PASTE_END'))?.detail?.grokScreen;
  if (!version || typeof raw !== 'string') throw new Error('The report has no versioned Grok paste screen');
  // Retain only the framed synthetic TCK input and footer; the workspace and transcript stay out.
  const rows = raw.split('\n');
  const start = rows.findIndex((line: string) => line.includes('╭'));
  const end = rows.findIndex((line: string) => line.includes('Enter:send'));
  if (start < 0 || end <= start) throw new Error('The screen has no framed composer and send footer');
  const dir = join(root, 'plugins/riffet/grok/fixtures/screens', version);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'pasted-composer.txt'), rows.slice(start, end + 1).join('\n') + '\n');
  process.exit(0);
}
if (backend === 'claude') {
  // Import a plain, already scrubbed pane from a real CLI when the model stub cannot reproduce it.
  if (scenarioName === 'screen') {
    const [version, name] = rest;
    if (rest.length !== 2 || !version || !/^\d+\.\d+\.\d+$/.test(version) || !name || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
      throw new Error('usage: pnpm record claude screen <cli-version> <scenario> < redacted-screen.txt');
    }
    const { assertRedacted } = await import('./terminal-fixture-guards.js');
    const screen = readFileSync(0, 'utf8');
    if (!screen.trim()) throw new Error('Empty Claude screen');
    assertRedacted(screen);
    const dir = join(root, 'apps/server/src/backends/claude/fixtures/screens', version);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.txt`), screen);
    process.exit(0);
  }
  if (scenarioName === 'frames') {
    const out = rest.indexOf('--out');
    const capture = out < 0 ? join(root, 'apps/server/src/backends/claude/fixtures/frames') : rest[out + 1];
    if (!capture || capture.startsWith('--')) throw new Error('--out requires a directory');
    const options = out < 0 ? rest : [...rest.slice(0, out), ...rest.slice(out + 2)];
    process.exit(spawnSync(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'probe-claude-e2e.ts'),
      '--mock', '--capture', capture, ...options], { stdio: 'inherit' }).status ?? 1);
  }
  // Claude Code runs as a TUI under tmux, so it records through an isolated server: scripts/record-claude.ts.
  process.exit(spawnSync(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'record-claude.ts'), ...process.argv.slice(3)], { stdio: 'inherit' }).status ?? 1);
}
const outFlag = rest.indexOf('--out');
const check = rest.includes('--check');
if ((backend !== 'codex' && backend !== 'traex') || !scenarioName || (outFlag >= 0 && !rest[outFlag + 1]) || (check && outFlag >= 0)) {
  console.error(`usage: pnpm record <codex|traex> <scenario|all> [--out <dir> | --check]; codex: ${RECORDED_CLIS.codex.scenarios.join('|')}; traex: ${RECORDED_CLIS.traex.scenarios.join('|')}`);
  process.exit(2);
}
const cli: RecordedCli = backend;
const known: readonly string[] = RECORDED_CLIS[cli].scenarios;
const names = scenarioName === 'all' ? [...known] : [scenarioName];
for (const name of names) if (!known.includes(name)) {
  console.error(`unknown scenario ${name} for ${cli}; known: ${known.join(', ')}`);
  process.exit(2);
}

const { flavor } = RECORDED_CLIS[cli];
const executable = resolveCliExecutable({ command: process.env[flavor.executableEnv]?.trim() || flavor.command }).executable;
const version = execFileSync(executable, ['--version'], { encoding: 'utf8' }).trim();
const versionDir = /(\d+\.\d+\.\d+)/.exec(version)?.[1] ?? 'unknown';
const probe = await probeAppServer(executable);
const committed = join(root, 'apps/server/src/backends/codex/fixtures', ...(cli === 'codex' ? [] : [cli]));
const outBase = check ? mkdtempSync(join(tmpdir(), 'riffet-drift-')) : outFlag >= 0 ? join(rest[outFlag + 1]!, ...(cli === 'codex' ? [] : [cli])) : committed;
const realRows = new Map<string, JournalRow[]>();

/** Keys whose values describe the account, the provider or the machine rather than the protocol. */
const DROPPED_KEYS = /^(account|accounts|email|planType|rateLimits|rateLimitsByLimitId|rateLimitResetCredits|rateLimitUpsell|accountId|creditId|idempotencyKey|rate_limits|credits|authMode|apiKey|baseUrl|base_url|model_providers|modelProviders|env|http_headers|headers|token|accessToken|userAgent|serviceTier|service_tier|instructionSources|creator_account_id|creator_user_id|internal_chat_message_metadata_passthrough|encrypted_content|comp_hash)$|instructions/i;
/** Requests about the account or the provider configuration: kept, so the replay takes the same path, with an empty answer. */
const EMPTIED_METHODS = /^(account\/|config\/read$)/;
/**
 * Notifications about this machine's setup rather than the conversation: the user's own hooks and MCP
 * servers, the account, remote control, and the provider's moderation metadata.
 */
const DROPPED_NOTIFICATIONS = /^(hook\/|mcpServer\/startupStatus\/|account\/|remoteControl\/|turn\/moderationMetadata$)/;

function redactor(project: string, projectReal: string) {
  const models = new Map<string, string>();
  const literal = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pairs: Array<[RegExp, string]> = [
    [new RegExp(literal(projectReal), 'g'), '/workspace/project'],
    [new RegExp(literal(project), 'g'), '/workspace/project'],
    [new RegExp(literal(homedir()), 'g'), '/home/user'],
    [new RegExp(literal(realpathSync(tmpdir())), 'g'), '/tmp'],
    [new RegExp(literal(tmpdir()), 'g'), '/tmp'],
    [new RegExp(`\\b${literal(userInfo().username)}\\b`, 'g'), 'user'],
    [new RegExp(`\\b${literal(hostname())}\\b`, 'g'), 'host'],
    [/https?:\/\/[^\s"'<>)]+/g, 'https://provider.example.invalid'],
  ];
  const text = (value: string) => pairs.reduce((out, [pattern, to]) => out.replace(pattern, to), value);
  const model = (value: string) => {
    if (!models.has(value)) models.set(value, `synthetic-model-${String(models.size + 1).padStart(3, '0')}`);
    return models.get(value)!;
  };
  const walk = (value: unknown, key = ''): unknown => {
    if (typeof value === 'string') {
      if (/^(modelProvider|model_provider|provider)$/.test(key)) return 'synthetic-provider';
      return /^(model|modelId|model_id|slug|defaultModel|displayName|display_name)$/.test(key) ? model(value) : text(value);
    }
    if (Array.isArray(value)) return value.map(item => walk(item));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).filter(([name]) => !DROPPED_KEYS.test(name)).map(([name, item]) => [name, walk(item, name)]));
    }
    return value;
  };
  return { walk, text };
}

function redact(recording: Recording, { walk }: ReturnType<typeof redactor>): Recording {
  const emptied = new Set<string>();
  const messages: RecordedMessage[] = [];
  const threads = new Set(recording.messages.flatMap(message => {
    const id = message.kind === 'response' ? (message.result as { thread?: { id?: unknown } } | undefined)?.thread?.id : undefined;
    return typeof id === 'string' ? [id] : [];
  }));
  for (const message of recording.messages) {
    // The endpoint also hears the hooks of threads this run did not start.
    if (message.kind === 'hook' && !threads.has(String(message.payload.session_id))) continue;
    // Request ids restart on every connection.
    const key = `${message.conn ?? 0}:${'id' in message ? message.id : ''}`;
    if (message.kind === 'request' && EMPTIED_METHODS.test(message.method)) { emptied.add(key); messages.push({ ...message, params: {} }); continue; }
    if (message.kind === 'response' && emptied.has(key)) { messages.push({ dir: 'in', kind: 'response', id: message.id, ...(message.conn ? { conn: message.conn } : {}), result: {} }); continue; }
    if (message.kind === 'notification' && message.dir === 'in' && DROPPED_NOTIFICATIONS.test(message.method)) continue;
    messages.push(walk(message) as RecordedMessage);
  }
  return {
    // The user agent names the OS, architecture and terminal; only its version matters to the driver.
    meta: { ...recording.meta, serverUserAgent: /\/(\d+\.\d+\.\d+)/.exec(recording.meta.serverUserAgent ?? '')?.[1] ? `agent/${/\/(\d+\.\d+\.\d+)/.exec(recording.meta.serverUserAgent!)![1]}` : undefined },
    messages,
  };
}

/**
 * Rollout records the parsers read (`rollout-records.ts`, `rollout-usage.ts`, `rollout-plan.ts`,
 * `share-read.ts`); everything else — the base and developer instructions, injected context, world
 * state, extra tools — describes this machine's setup and stays out of the repository.
 */
const ROLLOUT_KEEP = new Set(['session_meta', 'turn_context', 'event_msg', 'response_item', 'token_usage_record', 'compacted']);
const ROLLOUT_EVENTS = /^(task_started|task_complete|turn_aborted|item_completed|token_count|entered_review_mode|exited_review_mode|thread_settings_applied|context_compacted)$/;
/** Parts of a user message the CLI injected (environment, instructions) rather than the user typed. */
const INJECTED = /^\s*(<[a-z_ ]+>|<[a-z_]+ |# AGENTS\.md)/i;

async function redactRollout(source: string, target: string, { walk }: ReturnType<typeof redactor>): Promise<void> {
  const temporary = `${target}.${randomUUID()}.tmp`;
  const out = await open(temporary, 'wx', 0o600);
  try {
    try {
      let written = false;
      for await (const { text, start } of transcriptLines(source, { includeUnterminated: true })) {
        if (text === undefined) throw new Error(`Rollout record at byte ${start} exceeds the recording line budget`);
        if (!text.trim()) continue;
        const record = JSON.parse(text) as { type?: string; payload?: Record<string, unknown> };
        if (!ROLLOUT_KEEP.has(record.type ?? '')) continue;
        const payload = record.payload ?? {};
        if (record.type === 'event_msg' && !ROLLOUT_EVENTS.test(String(payload.type))) continue;
        if (record.type === 'response_item') {
          if (payload.role === 'developer' || payload.role === 'system' || payload.type === 'additional_tools') continue;
          if (payload.type === 'message' && payload.role === 'user' && Array.isArray(payload.content)) {
            const typed = (payload.content as Array<{ text?: unknown }>).filter(part => !(typeof part.text === 'string' && INJECTED.test(part.text)));
            if (!typed.length) continue;
            record.payload = { ...payload, content: typed };
          }
        }
        await out.writeFile(`${JSON.stringify(walk(record))}\n`);
        written = true;
      }
      if (!written) await out.writeFile('\n');
    } finally { await out.close(); }
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

const codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
/** The hook confirmations for `-c` hooks in the user's config, keyed as the CLI keys them. */
function sessionFlagTrust(): Record<string, { trusted_hash: string }> {
  const file = join(codexHome, 'config.toml');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const found: Record<string, { trusted_hash: string }> = {};
  for (const match of text.matchAll(/^\[hooks\.state\."(\/<session-flags>\/[^"]+)"\]\s*\ntrusted_hash\s*=\s*"([^"]+)"/gm)) found[match[1]!] = { trusted_hash: match[2]! };
  return found;
}

const threadPathOf = (sink: RecordedMessage[]) => {
  for (const message of sink) {
    const thread = message.kind === 'response' ? (message.result as { thread?: { path?: unknown } } | undefined)?.thread : undefined;
    if (typeof thread?.path === 'string') return thread.path;
  }
  return undefined;
};

for (const name of names) {
  const scenario = CODEX_SCENARIOS[name]!;
  const project = mkdtempSync(join(tmpdir(), 'riffet-record-'));
  const projectReal = realpathSync(project);
  writeFileSync(join(project, 'README.md'), '# Sample project\n\nTwo files for recording sessions.\n');
  writeFileSync(join(project, 'notes.txt'), 'alpha\nbeta\ngamma\n');
  const stateDir = mkdtempSync(join(tmpdir(), 'riffet-record-state-'));
  const sink: RecordedMessage[] = [];
  let serverUserAgent: string | undefined;
  let client: CodexAppServerClient | undefined;
  const factory = recordingFactory(options => CodexAppServer.start(options), sink, opened => { serverUserAgent ??= opened.serverUserAgent; client = opened; });
  const harness = recordingHarness({ factory, cwd: project, executable, approval: scenario.approval, cli, stateDir: cli === 'codex' ? stateDir : undefined });
  if (harness.adapter.observation) recordHooks(harness.adapter.observation, sink);
  const trust = cli === 'codex' ? sessionFlagTrust() : {};
  try {
    for (const prompt of scenario.prompts) console.log(`[${name}] > ${prompt}`);
    await runScenario(harness, scenario, { sink, client: () => client });
    const rows = await harness.rows();
    realRows.set(name, rows);
    console.log(`[${name}] ${sink.length} messages, ${rows.length} journal rows`);
  } finally {
    if (Object.keys(trust).length && client) {
      // Not through the recorded client: the write-back is not part of the scenario.
      await client.request('config/batchWrite', { edits: [{ keyPath: 'hooks.state', value: trust, mergeStrategy: 'upsert' }] })
        .catch(error => console.error(`[${name}] could not restore the hook trust in ${codexHome}/config.toml:`, error));
      if (JSON.stringify(sessionFlagTrust()) !== JSON.stringify(trust)) console.error(`[${name}] the hook trust in ${codexHome}/config.toml differs from before the run`);
    }
    await harness.dispose();
    await harness.adapter.observation?.close();
    rmSync(project, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
  // One redactor per scenario, so a model id maps to the same synthetic name in both channels.
  const redaction = redactor(project, projectReal);
  const recording = redact({ meta: { cli, version, serverUserAgent, probe, scenario: name, prompts: scenario.prompts, approval: scenario.approval }, messages: sink }, redaction);
  const write = (channel: string, content: string) => {
    const file = join(outBase, channel, versionDir, `${name}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    console.log(`[${name}] wrote ${file}`);
  };
  const formatted = formatRecording(recording);
  const rollout = threadPathOf(sink);
  if (rollout && existsSync(rollout)) {
    const target = join(outBase, 'rollout', versionDir, `${name}.jsonl`);
    mkdirSync(dirname(target), { recursive: true });
    await redactRollout(rollout, target, redaction);
    console.log(`[${name}] wrote ${target}`);
  } else console.log(`[${name}] no rollout file found; the rollout channel is not recorded`);
  write('app-server', formatted);
}
if (check) process.exit(await drift() ? 1 : 0);
process.exit(0);

/** The drift check; true when something changed. Leaves the repository untouched. */
async function drift(): Promise<boolean> {
  const findings: string[] = [];
  /** Reported but not drift: a message type the CLI did not need this time (short output sends no delta). */
  const notes: string[] = [];
  const semver = (value: string) => value.split('.').map(Number);
  const newer = (a: string, b: string) => { const [x, y] = [semver(a), semver(b)]; for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0); return false; };
  const recorded = existsSync(join(committed, 'app-server')) ? readdirSync(join(committed, 'app-server')).sort((a, b) => (newer(a, b) ? 1 : -1)) : [];
  const newest = recorded.at(-1);
  if (!newest) findings.push('no committed recordings');
  else if (newer(versionDir, newest)) findings.push(`installed CLI ${versionDir} is newer than the newest recording ${newest}: re-record (pnpm record ${cli} all) and review the row diff`);
  const vocabulary = (recording: Recording) => new Set(recording.messages.flatMap(message => message.dir === 'in' && (message.kind === 'notification' || message.kind === 'serverRequest')
    ? [message.method, ...(typeof (message.params as { item?: { type?: unknown } }).item?.type === 'string' ? [`item:${(message.params as { item: { type: string } }).item.type}`] : [])]
    : []));
  for (const name of names) {
    const fresh = parseRecording(readFileSync(join(outBase, 'app-server', versionDir, `${name}.jsonl`), 'utf8'));
    const oldFile = newest ? join(committed, 'app-server', newest, `${name}.jsonl`) : '';
    if (oldFile && existsSync(oldFile)) {
      const [before, after] = [vocabulary(parseRecording(readFileSync(oldFile, 'utf8'))), vocabulary(fresh)];
      const added = [...after].filter(item => !before.has(item));
      const removed = [...before].filter(item => !after.has(item));
      // At the recorded version the protocol is the same; a method seen only now is this run's timing
      // (a command's output streamed or not), worth a re-record but not drift.
      if (added.length) (versionDir === newest ? notes : findings).push(`${name}: not in the recording: ${added.join(', ')}`);
      if (removed.length) notes.push(`${name}: not sent this run: ${removed.join(', ')}`);
    }
    const problems = scenarioProblems(CODEX_SCENARIOS[name]!, realRows.get(name) ?? [], fresh);
    if (problems.length) findings.push(`${name}: the real run broke the scenario: ${problems.join('; ')}`);
    const hooks = cli === 'codex' ? hookProblems(fresh) : [];
    if (hooks.length) findings.push(`${name}: the hooks no longer match observation.ts: ${hooks.join('; ')}`);
    const replay = replayFactory(fresh);
    const harness = recordingHarness({ factory: replay.factory, cwd: '/workspace/project', executable, approval: fresh.meta.approval, cli });
    try {
      await runScenario(harness, CODEX_SCENARIOS[name]!, { replay });
      const kinds = (rows: JournalRow[]) => rows.map(row => row.kind).join(' ');
      const [real, replayed] = [kinds(realRows.get(name) ?? []), kinds(await harness.rows())];
      if (real !== replayed) findings.push(`${name}: the replay of the fresh recording differs from the real run:\n    real:     ${real}\n    replayed: ${replayed}`);
    } catch (error) {
      findings.push(`${name}: the fresh recording does not replay: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await harness.dispose();
    }
  }
  rmSync(outBase, { recursive: true, force: true });
  if (notes.length) console.log(`\nnotes:\n${notes.map(item => `- ${item}`).join('\n')}`);
  console.log(findings.length ? `\ndrift (${findings.length}):\n${findings.map(item => `- ${item}`).join('\n')}` : `\nno drift: CLI ${versionDir}, ${names.length} scenario(s) match the recordings.`);
  return findings.length > 0;
}
