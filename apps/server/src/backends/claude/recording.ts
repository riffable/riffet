/**
 * Recording and replay of the two input channels of the Claude Code driver that have no other
 * record: the transcript JSONL the CLI writes, and the hook and status line payloads it posts to
 * Riffet's hook bridge. `scripts/record-claude.ts` runs a scenario against the real CLI and writes both
 * on one timeline; `recordings.test.ts` feeds the timeline back through the real driver
 * (`ClaudeBackendAdapter`) and compares the journal rows and the phase sequence it produced.
 *
 * One JSONL file per scenario: a meta line, then events in the order they happened. Before a hook
 * is recorded, the transcript bytes written since the last snapshot (and the pane, when it changed)
 * are recorded, so the replay keeps what was on disk when the hook arrived: the CLI writes its
 * transcript in batches and its hooks immediately, which the driver has to cope with.
 *
 * The replay writes no timing: after each event the runtime reads and the journal drains, so a
 * recording replays the same way every time.
 */
import { appendFile, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { NativeWorkbenchEvent, Project, Run, Session, TerminalInfo } from '../../../../../packages/contracts/src/index.js';
import type { NativeBackendHost, NativeBackendProfileConfig, NativeBackendSendRequest, NativeInteractionReceipt, NativePtyLaunchSpec } from '../types.js';
import { rowsOf } from '../../journal/ingest-contract.js';
import { Journal, laneKey, type JournalRow } from '../../journal/journal.js';
import { TranscriptIngest } from '../../sync/ingest.js';
import { stable, stableRows } from '../shared/recording.js';
import { parseDialog } from '../../agent-host/interaction-screen.js';
import { ClaudeBackendAdapter } from './index.js';
import { STOP_KEY } from './stops.js';
import { cellWidth, claudeComposerBounds } from '../../adapters/cli/claude-code.js';

export { stable, stableRows };

/** The identity every recording carries instead of the run's own session id. */
export const RECORDED_SESSION_ID = '00000000-0000-4000-8000-000000000001';
/** Stands for the directory holding the session's transcript; the replay puts its own in. */
export const TRANSCRIPTS_TOKEN = '{{transcripts}}';
/** The session id `/clear` moves the CLI to; transcript files of it are named `2:main`, `2:subagents/...`. */
export const RECORDED_SECOND_SESSION_ID = '00000000-0000-4000-8000-000000000002';
export const SECOND_SESSION_PREFIX = '2:';
/** Stands for the Riffet conversation id a hook names as its owner (`riffet_owner`); the replay puts its own in. */
export const OWNER_TOKEN = '{{owner}}';
export const RECORDED_MODEL = 'synthetic-model-001';

export interface ClaudeRecordingMeta {
  cli: 'claude';
  version: string;
  scenario: string;
  prompts: string[];
  approval: string;
  model: string;
}

export type ClaudeRecordedEvent =
  | { kind: 'send'; text: string }
  /** Bytes appended to a transcript file since the last snapshot; a `.meta.json` carries the whole file. */
  | { kind: 'transcript'; file: string; text: string }
  | { kind: 'hook'; payload: Record<string, unknown> }
  | { kind: 'screen'; text: string }
  | { kind: 'respond'; action: string }
  | { kind: 'stop' }
  /** Riffet's runtime for the conversation goes away; the next send opens it again. */
  | { kind: 'restart' }
  /** The CLI's terminal exits. */
  | { kind: 'exit' };

export interface ClaudeRecording { meta: ClaudeRecordingMeta; events: ClaudeRecordedEvent[] }

export interface ClaudeScenario {
  prompts: string[];
  approval: string;
  /** The turn is stopped once the first assistant text shows. */
  interrupt?: boolean;
  /** A tool call is part of the scenario. */
  tool?: boolean;
  /** A permission card is answered. */
  approve?: boolean;
  /** The turn is stopped while its permission card waits, instead of answering it. */
  stopAtApproval?: boolean;
  /** The scenario starts a subagent. */
  subagent?: boolean;
  /** Before these prompts (by index) the runtime is disposed and the CLI exits, so the send resumes the session. */
  restartBefore?: number[];
  /** A prompt is the manual `/compact` command. */
  compact?: boolean;
  /** The turn ends in StopFailure; `model` is a model id the gateway rejects, for this run only. */
  failure?: boolean;
  model?: string;
  /** A prompt is `/clear`: the CLI moves to a new session id. */
  clear?: boolean;
}

export const CLAUDE_SCENARIOS: Record<string, ClaudeScenario> = {
  answer: { prompts: ['Reply with exactly: ok'], approval: 'bypassPermissions' },
  tool: { prompts: ['Run `ls` with the Bash tool, then reply with only the number of entries it printed.'], approval: 'bypassPermissions', tool: true },
  approval: { prompts: ['Create a file named hello.txt containing the word hello, using the Bash tool (echo hello > hello.txt). Then reply with only: done'], approval: 'manual', tool: true, approve: true },
  'approval-stop': { prompts: ['Create a file named hello.txt containing the word hello, using the Bash tool (echo hello > hello.txt). Then reply with only: done'], approval: 'manual', tool: true, interrupt: true, stopAtApproval: true },
  interrupt: { prompts: ['Say hello in one short sentence. Then run `sleep 120` with the Bash tool.'], approval: 'bypassPermissions', interrupt: true, tool: true },
  subagent: { prompts: ['Use the Agent tool with a general-purpose subagent to read README.md and report its first line. Then reply with that line only.'], approval: 'bypassPermissions', subagent: true },
  resume: { prompts: ['The secret word is pelican. Reply with exactly: ok', 'What is the secret word? Reply with that word only.'], approval: 'bypassPermissions', restartBefore: [1] },
  compact: { prompts: ['The secret word is pelican. Reply with exactly: ok', 'The second secret word is walrus. Reply with exactly: ok', '/compact', 'What are the two secret words? Reply with the two words only.'], approval: 'bypassPermissions', compact: true },
  'stop-failure': { prompts: ['Reply with exactly: ok'], approval: 'bypassPermissions', failure: true, model: 'no-such-model-for-recording' },
  clear: { prompts: ['The secret word is pelican. Reply with exactly: ok', '/clear', 'Reply with exactly: ok'], approval: 'bypassPermissions', clear: true },
};

export function parseRecording(text: string): ClaudeRecording {
  const lines = text.split('\n').filter(line => line.trim());
  return { meta: JSON.parse(lines[0]!) as ClaudeRecordingMeta, events: lines.slice(1).map(line => JSON.parse(line) as ClaudeRecordedEvent) };
}

export function formatRecording(recording: ClaudeRecording): string {
  return [recording.meta, ...recording.events].map(item => JSON.stringify(item)).join('\n') + '\n';
}

/** The `type` of every transcript row of a recording, and the hook event names: what drift compares. */
export function recordingVocabulary(recording: ClaudeRecording): Set<string> {
  const names = new Set<string>();
  for (const event of recording.events) {
    if (event.kind === 'hook') names.add(`hook:${String(event.payload.hook_event_name ?? 'status-line')}`);
    if (event.kind === 'transcript' && event.file.endsWith('.jsonl')) {
      for (const line of event.text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line) as { type?: unknown; subtype?: unknown };
          names.add(`row:${String(row.type)}${typeof row.subtype === 'string' ? `/${row.subtype}` : ''}`);
        } catch { /* a partial line */ }
      }
    }
  }
  return names;
}

export interface ReplayResult {
  rows: JournalRow[]; /** The rows of each subagent lane the main lane names, by lane. */ lanes: Record<string, JournalRow[]>; phases: string[]; stops?: string[];
  /** Keys sent via `terminal.sendKeys` during replay (e.g. `['Escape']` on stop). */
  sentKeys?: string[][];
  /** What the driver answered each PermissionRequest hook with. */
  permissionAnswers?: string[];
  /** The session id the conversation ends on, and how many times the CLI was launched. */
  nativeSessionId?: string; launches?: number;
  /** Whether the runtime still reports context compaction in progress after settling. */
  compacting?: boolean;
}

/** What a scenario has to have produced, from the journal rows of its replay and the phases seen. */
export function scenarioProblems(scenario: ClaudeScenario, result: Pick<ReplayResult, 'rows' | 'phases' | 'stops' | 'sentKeys' | 'permissionAnswers' | 'nativeSessionId' | 'launches' | 'compacting'> & { responded?: number; stopped?: boolean }): string[] {
  const { rows, phases } = result;
  const problems: string[] = [];
  const count = (kind: string) => rows.filter(row => row.kind === kind).length;
  // A slash command that makes no turn of its own: `/clear`, and `/compact` (which shows as a compaction activity).
  const turnPrompts = scenario.prompts.filter(prompt => !(scenario.clear && prompt === '/clear') && !(scenario.compact && prompt === '/compact'));
  const turns = turnPrompts.length;
  if (count('meta.turn_started') < turns) problems.push(`${count('meta.turn_started')} turn starts, expected ${turns}`);
  const ended = rows.filter(row => row.kind === 'meta.turn_ended');
  // A turn the CLI reports as interrupted is `cancelled` in the journal (`transcript-source.ts` maps the marker so).
  const status = scenario.interrupt ? 'cancelled' : scenario.failure ? 'failed' : 'completed';
  if (ended.length < turns) problems.push(`${ended.length} turn ends, expected ${turns}`);
  else if (scenario.interrupt ? (ended.at(-1)?.payload as { status?: string })?.status !== status : ended.some(row => (row.payload as { status?: string })?.status !== status)) {
    problems.push(`turn ends ${JSON.stringify(ended.map(row => (row.payload as { status?: string })?.status))}, expected ${status}`);
  }
  if (phases.at(-1) !== 'idle') problems.push(`the session ends ${phases.at(-1) ?? 'without a phase'}, expected idle`);
  if (count('user_message_chunk') < turns) problems.push(`${count('user_message_chunk')} prompts, expected ${turns}`);
  if (scenario.failure && !(ended.at(-1)?.payload as { error?: string })?.error) problems.push('the failed turn carries no failure text');
  if (!scenario.interrupt && !scenario.failure && count('agent_message_chunk') < turns) problems.push(`${count('agent_message_chunk')} answers, expected at least ${turns}`);
  if (scenario.tool && !count('tool_call')) problems.push('no tool call');
  if (scenario.approve && !phases.includes('attention')) problems.push('no permission card (phase attention) was shown');
  if (scenario.approve && !result.responded) problems.push('the permission card was not answered');
  if (scenario.stopAtApproval && !phases.includes('attention')) problems.push('no permission card (phase attention) was shown before the stop');
  // A refusal without `interrupt` lets Claude carry on without the tool; the stop has to end the turn.
  if (scenario.stopAtApproval && result.permissionAnswers !== undefined && !result.permissionAnswers.some(answer => {
    try { const decision = (JSON.parse(answer) as { hookSpecificOutput?: { decision?: { behavior?: string; interrupt?: boolean } } }).hookSpecificOutput?.decision; return decision?.behavior === 'deny' && decision.interrupt === true; }
    catch { return false; }
  })) problems.push('the stop did not refuse the waiting permission request with interrupt');
  for (const stop of result.stops ?? []) if (stop !== 'ok') problems.push(`the stop was refused: ${stop}`);
  if (scenario.interrupt && result.sentKeys !== undefined && !result.sentKeys.some(keys => keys.includes(STOP_KEY))) {
    problems.push(`the stop sent no ${STOP_KEY} key to the CLI`);
  }
  if (scenario.restartBefore) {
    if ((result.launches ?? 0) < 2) problems.push(`${result.launches ?? 0} CLI launches, expected a second one after the restart`);
    if (result.nativeSessionId !== RECORDED_SESSION_ID) problems.push(`the conversation ends on session ${result.nativeSessionId}, expected the same one`);
  }
  if (scenario.compact && !rows.some(row => (row.payload as { data?: { activity?: { kind?: string; status?: string } } })?.data?.activity?.kind === 'compaction' && (row.payload as { data: { activity: { status?: string } } }).data.activity.status === 'completed')) problems.push('no completed compaction in the journal');
  if (result.compacting) problems.push('the runtime still reports compacting after settling');
  if (scenario.clear && (!result.nativeSessionId || result.nativeSessionId === RECORDED_SESSION_ID)) problems.push(`the session id did not change (${result.nativeSessionId})`);
  if (scenario.subagent && !rows.some(row => row.kind === 'meta.subagent')) problems.push('no subagent lane');
  return problems;
}

/** A stand-in for the two probes `available()` runs on the executable. */
const stubCli = (version: string) => `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "${version} (Claude Code)"
  exit 0
fi
echo "Usage: claude [options]"
echo "  --settings --session-id --resume --model --permission-mode"
`;

/**
 * A drawn input box: what the pane shows when nothing has been typed. The row above it is the summary a finished
 * turn leaves, which is what reads as an idle foreground (`claude-code.ts#CLAUDE_SURFACE_PROFILE`).
 */
const IDLE_SCREEN = ['✻ Worked for 1s', '', '─'.repeat(199), '❯ ', '─'.repeat(199), '  ? for shortcuts'].join('\n');

class FakeTerminals {
  private terminal?: TerminalInfo;
  private epoch = 0;
  screen = IDLE_SCREEN;
  /** Pasted and not yet submitted: the CLI echoes it into the box. */
  typed?: string;
  inputReady = false;
  replayingInput = false;
  onEnter?: (text: string) => void;
  readonly observers = new Set<(observation: { type: 'exit' | 'state'; terminal: TerminalInfo }) => void>();
  create(projectId: string, sessionId: string): TerminalInfo {
    this.inputReady = false;
    this.terminal = {
      id: 'terminal-1', projectId, sessionId, title: 'Claude Agent', kind: 'native',
      state: 'running', persistent: true, epoch: this.epoch += 1, cols: 120, rows: 40, createdAt: '',
    };
    return { ...this.terminal };
  }
  get(): TerminalInfo {
    if (!this.terminal) throw new Error('Terminal not found');
    return { ...this.terminal };
  }
  /** The CLI's process ends: the terminal reads exited and its observers are told. */
  exit(): void {
    if (!this.terminal) return;
    this.terminal = { ...this.terminal, state: 'exited' };
    this.typed = undefined;
    for (const observer of [...this.observers]) observer({ type: 'exit', terminal: { ...this.terminal } });
  }
  shown(): string {
    const shown = this.replayingInput ? IDLE_SCREEN : this.screen;
    const lines = shown.split(/\r?\n/);
    const box = claudeComposerBounds(lines);
    if (!box) return shown;
    if (this.typed !== undefined) {
      const draft = this.typed.includes('\n') ? `[Pasted text #1 +${this.typed.split('\n').length - 1} lines]` : this.typed;
      // The recorded pane has physical rows. Echoing a long paste past its right rule would
      // produce a screen the real CLI cannot draw and keep the send waiting for its own paste.
      const width = cellWidth(lines[box.bottom]!.trim());
      const drawn: string[] = [];
      let row = '❯ ';
      let column = 2;
      for (const char of draft) {
        const cells = cellWidth(char);
        if (column + cells > width) {
          drawn.push(row);
          row = '  ';
          column = 2;
        }
        row += char;
        column += cells;
      }
      drawn.push(row);
      lines.splice(box.top + 1, box.bottom - box.top - 1, ...drawn);
    }
    return lines.join('\n');
  }
}

export interface ClaudeReplayOptions {
  /** Called with the phase after every event, for tests that want more than the sequence. */
  onStep?: (event: ClaudeRecordedEvent, phase: string) => void;
}


/**
 * Plays a recording through `ClaudeBackendAdapter` with an in-memory host: a stub CLI, a temp config dir whose
 * transcript directory takes the recorded files, fake terminals showing the recorded pane, and a `Journal`
 * fed by a `TranscriptIngest` as the service does. Resolves with the journal rows and the phases seen.
 */
export async function replayRecording(recording: ClaudeRecording, options: ClaudeReplayOptions = {}): Promise<ReplayResult & { responded: number; dispose(): Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'riffet-claude-replay-'));
  const executable = join(root, 'claude-stub');
  await writeFile(executable, stubCli(recording.meta.version), { mode: 0o755 });
  await chmod(executable, 0o755);
  const configDir = join(root, 'config');
  const transcripts = join(configDir, 'projects', '-workspace-project');
  await mkdir(transcripts, { recursive: true });
  const workspace = join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  const nativeSessionId = RECORDED_SESSION_ID;
  await writeFile(join(transcripts, `${nativeSessionId}.jsonl`), '');

  const id = 'recording-session';
  const project: Project = { id: 'recording-project', name: 'Project', cwd: workspace, createdAt: '', updatedAt: '' };
  let session: Session = {
    id, projectId: project.id, kind: 'native', title: 'Recording', tags: [], state: 'idle',
    mode: 'agent', model: recording.meta.model, approval: recording.meta.approval, backendId: 'claude', backendProfileId: 'local',
    nativeSessionId, configRevision: 1, createdAt: '', updatedAt: '',
  };
  const update = (patch: Partial<Session>) => { session = { ...session, ...patch }; return structuredClone(session); };
  const profile: NativeBackendProfileConfig = { id: 'local', backendId: 'claude', name: 'Claude Code CLI', config: { executable, configDir } };
  const terminals = new FakeTerminals();
  const launches: NativePtyLaunchSpec[] = [];
  const sentKeys: string[][] = [];
  let onStopKey: (() => void) | undefined;
  const permissionAnswers: string[] = [];
  const receipts = new Map<string, NativeInteractionReceipt>();
  const runs: Run[] = [];
  const host = {
    getSession: () => structuredClone(session),
    getProject: () => project,
    updateSession: (_id: string, patch: Partial<Session>) => update(patch),
    bumpConfig: (_id: string, patch: Partial<Session>) => update({ ...patch, configRevision: (session.configRevision ?? 0) + 1 }),
    setNativeSessionId: (_id: string, value: string | undefined, previousNativeSessionIds?: string[]) =>
      update({ nativeSessionId: value, cursorSessionId: value, ...(previousNativeSessionIds ? { previousNativeSessionIds } : {}) }),
    emit: () => undefined,
    emitEvent: (_id: string, event: NativeWorkbenchEvent) => {
      const run = runs.find(run => run.commandId === event.data.commandId);
      if (run?.native && event.type === 'native_input_receipt') {
        run.native.nativeMessageId = event.nativeId;
        run.native.delivery = 'observed';
      }
    },
    listRuns: () => runs,
    saveRunMetrics: () => undefined,
    findRunIdByCommand: () => undefined,
    findRunIdByNativeMessage: () => undefined,
    stats: { recordUsage: () => undefined, observeEvents: () => undefined },
    getInteractionReceipt: (_sessionId: string, requestId: string) => receipts.get(requestId),
    saveInteractionReceipt: (_sessionId: string, requestId: string, receipt: NativeInteractionReceipt) => { receipts.set(requestId, receipt); return receipt; },
    readAttachment: async () => { throw new Error('No attachments in recordings'); },
    commitDispatchFence: () => ({}),
    isRunCancelled: () => false,
    launchPty: async (_session: Session, launchProject: Project, spec: NativePtyLaunchSpec) => {
      launches.push(spec);
      return terminals.create(launchProject.id, id);
    },
    terminal: {
      get: async () => terminals.get(),
      screen: async () => terminals.shown(),
      paste: async () => undefined,
      sendKeys: async (_terminalId: string, pressed: string[]) => {
        sentKeys.push(pressed);
        if (pressed.includes(STOP_KEY)) onStopKey?.();
      },
      stop: async () => undefined,
      observe: (_terminalId: string, callback: never) => { terminals.observers.add(callback); return () => terminals.observers.delete(callback); },
      subscribe: () => () => undefined,
      withInteraction: async (_terminalId: string, task: (control: never) => Promise<unknown>) => task({
        screen: async () => terminals.shown(),
        keys: async (keys: string[]) => {
          if (!keys.includes('Enter')) return;
          const draft = terminals.typed;
          terminals.typed = undefined;
          if (draft !== undefined) terminals.onEnter?.(draft);
        },
        paste: async (text: string) => { terminals.typed = text; },
      } as never),
    },
    withSessionLock: async <T>(_sessionId: string, operation: () => Promise<T> | T) => await operation(),
  } as unknown as NativeBackendHost;

  const adapter = new ClaudeBackendAdapter();
  const journal = new Journal(new DatabaseSync(':memory:'));
  const ingest = new TranscriptIngest({ journal, source: () => adapter.transcript(host, structuredClone(session), profile) });
  host.journal = journal;
  host.transcript = {
    activities: id => ingest.activities(id),
    // Replay drives all pulls at tape boundaries. Filesystem wakes would interleave extra reads
    // between the CLI's file creation, hook and first append.
    follow: () => () => undefined,
    pullMainTail: id => ingest.pullMainTail(id),
    drain: sessionId => ingest.drain(sessionId),
    endTurn: (sessionId, turnId, status, at, error) => ingest.endTurn(sessionId, turnId, status, at, error),
    withSource: (sessionId, task) => ingest.control(sessionId, task),
    wake: () => undefined,
  };

  const phases: string[] = [];
  const phase = () => adapter.status(host, structuredClone(session)).phase;
  const note = () => { const current = phase(); if (phases.at(-1) !== current) phases.push(current); return current; };
  const read = async () => {
    const runtime = await (adapter as unknown as { ensureRuntime(...args: unknown[]): Promise<{ monitor(): Promise<void>; refreshScreenState(): Promise<void>; refreshTranscript(): Promise<void> }> })
      .ensureRuntime(host, structuredClone(session), project, profile, false);
    await runtime.monitor();
    await runtime.refreshTranscript();
    ingest.wake(id);
    await ingest.read(id);
    await runtime.refreshScreenState();
  };
  const opened = await adapter.openOrResume(host, structuredClone(session), project, profile);
  if (opened.terminalId) update({ terminalId: opened.terminalId });
  note();
  /** Where the newest launch posts its hooks. */
  const bridge = () => {
    const url = launches.at(-1)?.env?.RIFFET_CLAUDE_HOOK_URL;
    const token = launches.at(-1)?.env?.RIFFET_CLAUDE_HOOK_TOKEN;
    if (!url || !token) throw new Error('The stub CLI was not handed a hook bridge');
    return { url, token };
  };
  bridge();
  let deliveries = 0;
  let responded = 0;
  /** How each stop ended: `ok`, or the error code it was refused with. */
  const stops: string[] = [];
  let turn = 0;
  let stopping: Promise<void> | undefined;
  const transcriptPath = (file: string) => {
    const second = file.startsWith(SECOND_SESSION_PREFIX);
    const name = second ? file.slice(SECOND_SESSION_PREFIX.length) : file;
    const owner = second ? RECORDED_SECOND_SESSION_ID : nativeSessionId;
    return join(transcripts, name === 'main' ? `${owner}.jsonl` : join(owner, name));
  };
  const restore = (text: string) => text.replaceAll(TRANSCRIPTS_TOKEN, transcripts).replaceAll(OWNER_TOKEN, id);
  const transcriptRows = (event: Extract<ClaudeRecordedEvent, { kind: 'transcript' }>) => {
    // Runtime freshness comparisons use the CLI clock. Replay the row at the time we deliver it.
    const timestamp = new Date().toISOString();
    return restore(event.text).split('\n').map(line => {
      if (!line) return line;
      const row = JSON.parse(line) as Record<string, unknown>;
      return row.subtype === 'compact_boundary' && typeof row.timestamp === 'string' ? JSON.stringify({ ...row, timestamp }) : line;
    }).join('\n');
  };

  let queuedInput: string | undefined;
  let clear: Promise<void | { settled: true }> | undefined;
  const send = async () => {
    const text = queuedInput;
    if (text === undefined || !terminals.inputReady) return;
    queuedInput = undefined;
    turn += 1;
    const request: NativeBackendSendRequest = {
      session: structuredClone(session), project, profile, commandId: `command-${turn}`, runId: `run-${turn}`,
      input: { text, attachmentIds: [], context: [] },
      config: { mode: 'agent' },
      commitDispatchFence: binding => {
        const run = {
          id: request.runId, commandId: request.commandId, sessionId: id, state: 'queued',
          prompt: request.input.text, createdAt: session.createdAt, updatedAt: session.updatedAt,
          native: { ...binding, input: request.input, config: request.config, delivery: 'dispatching', attempt: 1, configRevision: 1, fingerprint: request.input.text, timings: { dispatchAt: 0 } },
        } as Run;
        runs.push(run);
        return run;
      },
    };
    // The tape records snapshots after a send, sometimes already with its echo or spinner.
    // Until Enter the fake renderer owns the input box. Only then may the tape report its effects.
    terminals.replayingInput = true;
    const entered = new Promise<string>(resolve => { terminals.onEnter = resolve; });
    try {
      await read();
      await read();
      const sending = adapter.send(host, request);
      const submitted = await Promise.race([entered, sending.then(() => undefined)]);
      if (submitted !== text) throw new Error(`Recording send ${turn} did not submit its input`);
      // /clear waits for the new SessionStart, which occurs later on the tape.
      if (text.trim() === '/clear') {
        clear = sending;
        void clear.catch(() => undefined);
      } else await sending;
    } finally {
      terminals.onEnter = undefined;
      terminals.replayingInput = false;
    }
  };

  for (const event of recording.events) {
    if (event.kind === 'send') {
      if (queuedInput !== undefined) throw new Error('Recording queued another input before the CLI was ready');
      queuedInput = event.text;
      const terminal = terminals.get();
      if (terminal.state === 'exited') await adapter.openOrResume(host, structuredClone(session), project, profile);
      await send();
    } else if (event.kind === 'transcript') {
      const file = transcriptPath(event.file);
      await mkdir(dirname(file), { recursive: true });
      if (event.file.endsWith('.meta.json')) await writeFile(file, restore(event.text));
      else await appendFile(file, transcriptRows(event));
    } else if (event.kind === 'hook') {
      deliveries += 1;
      const payload = JSON.parse(restore(JSON.stringify(event.payload))) as Record<string, unknown>;
      const starting = payload.hook_event_name === 'SessionStart' && !terminals.inputReady;
      if (starting) terminals.replayingInput = true;
      if (payload.hook_event_name === 'SessionStart' && payload.source === 'clear') {
        // The fake CLI opens its new transcript before announcing the binding. Keep its identity
        // fixed while the Journal catches up and the first post-clear input is fenced.
        await writeFile(transcriptPath('2:main'), '', { flag: 'a' });
      }
      const { url, token } = bridge();
      const posted = fetch(`${url}/hook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ deliveryId: `delivery-${deliveries}`, payload }),
      }).then(async response => {
        if (!response.ok) throw new Error(`Recording hook ${deliveries} returned HTTP ${response.status}`);
        return response.text();
      });
      // The driver holds a permission request until the card is answered; every other hook answers at once.
      if (payload.hook_event_name === 'PermissionRequest') {
        let unsubscribe = () => {};
        const card = new Promise<void>(resolve => {
          unsubscribe = adapter.subscribe(host, structuredClone(session), profile, message => {
            if (message.type === 'status' && message.status.interaction) resolve();
          });
        });
        try { await Promise.race([card, posted]); }
        finally { unsubscribe(); }
        void posted.then(answer => { permissionAnswers.push(answer); }, () => undefined);
      }
      else await posted;
      if (starting) {
        // SessionStart opens the gate; the fake CLI now draws the idle composer. Drive the same
        // observer the real runtime uses and send only after the runtime has seen it.
        await read();
        if (phase() === 'starting') throw new Error('Recording CLI did not become ready after SessionStart');
        terminals.inputReady = true;
        terminals.replayingInput = false;
        await send();
      }
      if (clear && payload.hook_event_name === 'SessionStart' && payload.source === 'clear') {
        await clear;
        clear = undefined;
      }
    } else if (event.kind === 'screen') {
      terminals.screen = event.text;
    } else if (event.kind === 'respond') {
      const card = adapter.interaction(host, structuredClone(session));
      if (card && event.action.startsWith('option:')) {
        // The tape supplies the CLI's subsequent frames. Replay the handoff, not a second protocol answer.
        const menu = parseDialog(terminals.shown(), terminals.get())?.interaction;
        if (!menu?.actions.some(action => action.id === event.action && action.tone === 'primary')
          || !adapter.screenDialogHandoff(session, card, menu)?.()) throw new Error('Recorded approval does not match the native menu');
        responded += 1;
      } else if (card) {
        responded += 1;
        await adapter.respond(host, structuredClone(session), profile, { interactionId: card.id, revision: card.revision, requestId: `recording-answer-${responded}`, action: event.action });
      }
    } else if (event.kind === 'stop') {
      // Named the way a client names it: the turn, terminal and epoch the status published. The CLI's
      // answer to the key is in the events that follow, so the stop is not awaited.
      const active = adapter.status(host, structuredClone(session)).activeTurn;
      const terminal = terminals.get();
      const expectedStop = {
        requestId: `recording-stop-${stops.length + 1}`, nativeSessionId: active?.nativeSessionId ?? session.nativeSessionId!,
        ...(active?.turnId ? { turnId: active.turnId } : {}), terminalId: terminal.id, terminalEpoch: terminal.epoch,
      };
      const sent = new Promise<void>(resolve => { onStopKey = resolve; });
      stopping = adapter.interrupt(host, structuredClone(session), profile, { expectedStop })
        .then(() => { stops.push('ok'); }, (error: { code?: string }) => { stops.push(error?.code ?? 'error'); });
      await Promise.race([sent, stopping]);
      onStopKey = undefined;
    } else if (event.kind === 'restart') {
      await adapter.dispose(host, id);
      terminals.inputReady = false;
    } else if (event.kind === 'exit') {
      terminals.exit();
    }
    await read();
    const current = note();
    options.onStep?.(event, current);
  }
  if (queuedInput !== undefined || clear) throw new Error('Recording ended before the CLI accepted or acknowledged an input');
  await stopping;
  await read();
  note();

  await ingest.drain(id);
  const rows = rowsOf(journal, id);
  const lanes: Record<string, JournalRow[]> = {};
  for (const row of rows) {
    const lane = row.kind === 'meta.subagent' ? (row.payload as { lane?: unknown }).lane : undefined;
    if (typeof lane === 'string' && lane.startsWith('sub:')) lanes[lane] = rowsOf(journal, laneKey(id, lane as `sub:${string}`));
  }
  const compacting = Boolean(adapter.status(host, structuredClone(session)).activity?.compacting);
  return {
    rows, lanes, phases, responded, stops, sentKeys, permissionAnswers, nativeSessionId: session.nativeSessionId, launches: launches.length, compacting,
    dispose: async () => { ingest.close(); await adapter.close().catch(() => undefined); await rm(root, { recursive: true, force: true }).catch(() => undefined); },
  };
}
