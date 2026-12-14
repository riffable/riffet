import { createHash } from 'node:crypto';
import { opendir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { captureTranscriptFile, inheritedBytes, transcriptLines, type TranscriptFileStamp } from '../shared/transcript-file.js';
import type { NativeWorkbenchEvent, Session } from '../../../../../packages/contracts/src/index.js';
import { ClaudeActivities } from './activity.js';
import { projectOversizedClaudeRow } from './context-transcript.js';
import { OpenCalls, RETAIN_ENDED } from './lane-read.js';
import { record, string, readableThinking, isClaudeSyntheticPlaceholder, type ClaudeRow, isTranscriptOnly, hiddenTurnPrompt, leadingRowType, parseRow, MAPPED_TYPES, subagentSettles } from './rows.js';
import { type MapperState, type ClaudeTranscriptHooks, mapRow } from './row-mapper.js';
import { ClaudeSubagentDiscovery } from './subagents.js';

/** Attribution carried by a subagent transcript meter (`subagents/agent-<id>.jsonl`). */
export interface ClaudeSubagentContext {
  agentId: string;
  toolUseId?: string;
  subagentType?: string;
  parentStepId?: string;
  commandId?: string;
  nativeMessageId?: string;
}

/** One discovered subagent JSONL file with its pinned stat stamp. */
export interface ClaudeSubagentFile {
  agentId: string;
  path: string;
  stamp: TranscriptFileStamp;
}

/** One assistant response of a Claude turn, measured from the transcript's own records. */
export interface ClaudeStepMeasurement {
  /** Native human receipt this response belongs to, retained through full transcript replays. */
  nativeMessageId?: string;
  /** The provider's message id on main; `subagent:<toolUseId|agentId>:<messageId>` on a subagent. */
  stepId: string;
  runId?: string;
  commandId?: string;
  text: string;
  outputTokens: number;
  reasoningTokens?: number;
  /** Uncached input. Claude's `input_tokens` already excludes cache reads and writes. */
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** `message.model` on the response, when the row named one. */
  model?: string;
  /** The record written immediately before this response, which is when the request began. */
  startedAt: number;
  endedAt: number;
  /** True while this response is still the last thing in the transcript. */
  live: boolean;
  /** `subagent` for requests read from `subagents/agent-<id>.jsonl`. */
  agentKind?: 'main' | 'subagent';
  /** Native agent id (`agentId`) for subagent requests. */
  nativeSessionId?: string;
  subagentType?: string;
  parentStepId?: string;
}

export type ClaudeToolParent = { stepId: string; subagentType?: string; nativeMessageId?: string; commandId?: string };
export interface ClaudeMeterCheckpoint {
  tail?: { step: ClaudeStepMeasurement; visible?: boolean };
  toolParents?: Array<[string, ClaudeToolParent]>;
  apiRequestAt?: number;
  boundaryAt?: number;
  turnId?: string;
  nativeTurnId?: string;
  commandId?: string;
  nativeMessageId?: string;
}

export const finiteToken = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;

export const maxToken = (current: number | undefined, next: number | undefined) => {
  if (next === undefined) return current;
  if (current === undefined) return next;
  return Math.max(current, next);
};

export const usageOf = (message: Record<string, unknown> | undefined) => {
  const usage = record(message?.usage);
  if (!usage) return undefined;
  const outputTokens = finiteToken(usage.output_tokens);
  const details = record(usage.output_tokens_details);
  const reasoningTokens = finiteToken(details?.thinking_tokens);
  // `input_tokens` is the cache miss. Cache creation and cache read are separate fields and are
  // not subtracted from it.
  const inputTokens = finiteToken(usage.input_tokens);
  const cacheWriteTokens = finiteToken(usage.cache_creation_input_tokens);
  const cacheReadTokens = finiteToken(usage.cache_read_input_tokens);
  const model = string(message?.model);
  if (outputTokens === undefined && inputTokens === undefined && cacheWriteTokens === undefined && cacheReadTokens === undefined) return undefined;
  return {
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(model ? { model } : {}),
  };
};

/**
 * Derive one speed/usage measurement per Claude API response.
 *
 * Claude reports exact `output_tokens` but only ever stamps the *end* of a response, so the start
 * has to come from the record written before it — the user turn or the tool result that triggered
 * the request. That bracket therefore contains the provider's time-to-first-token as well, which
 * is why these measurements are published with the `transcript` window rather than `stream`.
 *
 * Subagent usage is measured from each child's own `subagents/agent-<id>.jsonl` with a child
 * meter (`subagent` context). A `<task-notification>` `<usage><subagent_tokens>` only reports the
 * child's final single API request total rather than its cumulative multi-turn usage (and omits
 * input/cache breakdown), so it is never recorded as ledger usage.
 *
 * Fed one row at a time, in file order, alongside the mapping: a growing transcript is measured
 * from its new rows only, and a response no row touched keeps the object it was last reported as.
 */
export class ClaudeStepMeter {
  /** Without `keepText` a step's `text` stays empty and only whether it had any visible text is kept. */
  constructor(private readonly keepText = true, checkpoint?: ClaudeMeterCheckpoint, private readonly subagent?: ClaudeSubagentContext) {
    if (!checkpoint) return;
    const { tail, toolParents, apiRequestAt, boundaryAt, turnId, nativeTurnId, commandId, nativeMessageId } = checkpoint;
    if (tail) {
      this.order.push(tail.step.stepId);
      this.open.set(tail.step.stepId, { step: { ...tail.step }, text: [], visible: tail.visible });
    }
    for (const [id, parent] of toolParents ?? []) this.toolParents.set(id, parent);
    Object.assign(this, { apiRequestAt, boundaryAt, turnId, nativeTurnId, commandId, nativeMessageId });
  }
  private readonly open = new Map<string, { step: ClaudeStepMeasurement; text: string[]; visible?: boolean; built?: ClaudeStepMeasurement; kept?: boolean }>();
  private readonly order: string[] = [];
  private readonly toolParents = new Map<string, ClaudeToolParent>();
  /** Timestamp of the explicit `api-request` preceding the next assistant response, if any. */
  private apiRequestAt: number | undefined;
  /** Timestamp of the last conversation-flow boundary (`user`, `assistant`, or `api-request`). */
  private boundaryAt: number | undefined;
  private turnId: string | undefined;
  private nativeTurnId: string | undefined;
  private commandId: string | undefined;
  private nativeMessageId: string | undefined;
  private cache?: ClaudeStepMeasurement[];

  toolParent(toolUseId: string): ClaudeToolParent | undefined {
    return this.toolParents.get(toolUseId);
  }

  add(row: ClaudeRow, events: ReadonlyArray<Omit<NativeWorkbenchEvent, 'sequence'>>): void {
    if ((!this.subagent && row.isSidechain === true) || isClaudeSyntheticPlaceholder(row)) return;
    const at = row.timestamp ? Date.parse(row.timestamp) : Number.NaN;
    const stamp = Number.isFinite(at) ? at : undefined;
    if (!this.subagent) {
      const hiddenPromptId = hiddenTurnPrompt(row);
      if (hiddenPromptId && hiddenPromptId !== this.nativeTurnId) {
        this.nativeTurnId = hiddenPromptId;
        this.turnId = undefined;
        this.commandId = undefined;
        this.nativeMessageId = undefined;
      }
      const userEvent = events.find(event => event.type === 'user_message_chunk');
      if (userEvent) {
        this.turnId = userEvent.runId ?? this.turnId;
        this.nativeTurnId = userEvent.nativeTurnId;
        this.commandId = typeof userEvent.data.commandId === 'string' ? userEvent.data.commandId : undefined;
        this.nativeMessageId = userEvent.nativeId;
      }
      const notice = events.find(event => event.type === 'task_notification' && event.data.kind === 'subagent');
      if (notice && !isTranscriptOnly(row)) {
        this.turnId = notice.runId;
        this.nativeTurnId = notice.nativeTurnId;
        this.commandId = undefined;
        this.nativeMessageId = notice.nativeId;
      }
    }
    const usage = usageOf(record(row.message));
    const messageId = row.type === 'assistant' ? string(record(row.message)?.id) : undefined;
    if (messageId && stamp !== undefined) {
      const stepId = this.subagent ? `subagent:${this.subagent.toolUseId ?? this.subagent.agentId}:${messageId}` : messageId;
      let entry = this.open.get(stepId);
      if (!entry) {
        const assistant = this.subagent ? undefined : events.find(event => event.runId);
        // Prefer the explicit `api-request` row when present and non-inverted; otherwise fall back
        // to the previous conversation boundary (`user`/`assistant`). Asynchronous side records
        // (`attachment`, `queue-operation`, `file-history-delta`, …) never move these markers.
        const startedAt = this.apiRequestAt !== undefined && this.apiRequestAt <= stamp
          ? this.apiRequestAt
          : this.boundaryAt !== undefined && this.boundaryAt <= stamp
            ? this.boundaryAt
            : stamp;
        this.apiRequestAt = undefined;
        const commandId = this.subagent ? this.subagent.commandId : this.commandId;
        const nativeMessageId = this.subagent ? this.subagent.nativeMessageId : this.nativeMessageId;
        entry = {
          step: {
            stepId,
            ...(!this.subagent && this.turnId ? { runId: this.turnId } : {}),
            ...(commandId ? { commandId } : {}),
            ...(nativeMessageId ? { nativeMessageId } : {}),
            ...(this.subagent ? {
              agentKind: 'subagent' as const,
              nativeSessionId: this.subagent.agentId,
              ...(this.subagent.subagentType ? { subagentType: this.subagent.subagentType } : {}),
              ...(this.subagent.parentStepId ? { parentStepId: this.subagent.parentStepId } : {}),
            } : {}),
            text: '',
            outputTokens: 0,
            startedAt,
            endedAt: stamp,
            live: false,
          },
          text: [],
        };
        // `apiBlockIndex` splits one response across several records; they share the message id,
        // so the response starts where its first block does, not where the last one does.
        this.open.set(stepId, entry);
        this.order.push(stepId);
        if (assistant?.runId) entry.step.runId = assistant.runId;
        if (assistant && typeof assistant.data.commandId === 'string') entry.step.commandId = assistant.data.commandId;
      }
      entry.built = undefined;
      this.cache = undefined;
      const parts = Array.isArray(record(row.message)?.content) ? record(row.message)!.content as unknown[] : [];
      for (const part of parts) {
        const block = record(part);
        if (!block) continue;
        let piece: string | undefined;
        if (block.type === 'text' && typeof block.text === 'string') piece = block.text;
        else if ((block.type === 'thinking' || block.type === 'reasoning') && typeof (block.thinking ?? block.text) === 'string') piece = readableThinking(String(block.thinking ?? block.text));
        else if (block.type === 'tool_use') piece = JSON.stringify(block.input ?? {});
        if (piece === undefined) continue;
        if (this.keepText) entry.text.push(piece);
        else if (!entry.visible && /\S/.test(piece)) entry.visible = true;
      }
      entry.step.endedAt = Math.max(entry.step.endedAt, stamp);
      // Usage on the parts is cumulative for the response, so the largest reading is the total.
      if (usage) {
        if (usage.outputTokens !== undefined) entry.step.outputTokens = Math.max(entry.step.outputTokens, usage.outputTokens);
        if (usage.reasoningTokens !== undefined) entry.step.reasoningTokens = Math.max(entry.step.reasoningTokens ?? 0, usage.reasoningTokens);
        entry.step.inputTokens = maxToken(entry.step.inputTokens, usage.inputTokens);
        entry.step.cacheReadTokens = maxToken(entry.step.cacheReadTokens, usage.cacheReadTokens);
        entry.step.cacheWriteTokens = maxToken(entry.step.cacheWriteTokens, usage.cacheWriteTokens);
        if (usage.model) entry.step.model = usage.model;
      }
      for (const part of parts) {
        const block = record(part);
        if (block?.type !== 'tool_use' || typeof block.id !== 'string') continue;
        if (block.name !== 'Agent' && block.name !== 'Task' && block.name !== 'Skill') continue;
        const input = record(block.input);
        const subagentType = typeof input?.subagent_type === 'string' ? input.subagent_type : undefined;
        this.toolParents.set(block.id, { stepId, nativeMessageId: entry.step.nativeMessageId,
          commandId: entry.step.commandId, ...(subagentType ? { subagentType } : {}) });
      }
    }
    if (stamp !== undefined) {
      if (row.type === 'api-request') {
        this.apiRequestAt = stamp;
        this.boundaryAt = this.boundaryAt === undefined ? stamp : Math.max(this.boundaryAt, stamp);
      } else if (row.type === 'user') {
        this.apiRequestAt = undefined;
        this.boundaryAt = stamp;
      } else if (row.type === 'assistant') {
        this.boundaryAt = this.boundaryAt === undefined ? stamp : Math.max(this.boundaryAt, stamp);
      }
    }
  }

  /** Streaming readers retain the unfinished response and its context across checkpoint boundaries. */
  takeSteps(): ClaudeStepMeasurement[] {
    const steps = this.steps();
    for (const id of this.order.splice(0, Math.max(0, this.order.length - 1))) this.open.delete(id);
    this.cache = undefined;
    while (this.toolParents.size > SERVER_BUDGET.timelineSummaryEntries) this.toolParents.delete(this.toolParents.keys().next().value!);
    return steps;
  }

  checkpoint(): ClaudeMeterCheckpoint {
    const tail = this.open.get(this.order.at(-1) ?? '');
    return {
      ...(tail ? { tail: { step: tail.step, visible: tail.visible } } : {}),
      ...(this.toolParents.size ? { toolParents: [...this.toolParents] } : {}),
      apiRequestAt: this.apiRequestAt, boundaryAt: this.boundaryAt, turnId: this.turnId,
      nativeTurnId: this.nativeTurnId, commandId: this.commandId, nativeMessageId: this.nativeMessageId,
    };
  }

  get retainedEntries(): number { return this.open.size + this.toolParents.size; }

  /** The same array until a row changes a measurement, so a caller can tell nothing moved. */
  steps(): ClaudeStepMeasurement[] {
    if (this.cache) return this.cache;
    const steps: ClaudeStepMeasurement[] = [];
    for (const [index, id] of this.order.entries()) {
      const entry = this.open.get(id)!;
      if (!entry.built) {
        entry.built = { ...entry.step, text: entry.text.join('') };
        entry.kept = entry.built.outputTokens > 0
          || (entry.built.inputTokens ?? 0) > 0
          || (entry.built.cacheReadTokens ?? 0) > 0
          || (entry.built.cacheWriteTokens ?? 0) > 0
          || (this.keepText ? /\S/.test(entry.built.text) : entry.visible === true);
      }
      // The last response in the transcript is the one still being written; every earlier one was
      // superseded by a later record, which is exactly when Claude stopped streaming into it.
      if (index === this.order.length - 1) { if (entry.kept) steps.push({ ...entry.built, live: true }); }
      else if (entry.kept) steps.push(entry.built);
    }
    this.cache = steps;
    return steps;
  }
}

const SUBAGENT_METER_TYPES = new Set(['api-request', 'user', 'assistant']);

/** Lists `subagents/agent-*.jsonl` beside a Claude main transcript with pinned stat stamps. */
export async function listClaudeSubagentFiles(file: string, signal?: AbortSignal): Promise<ClaudeSubagentFile[]> {
  const root = join(dirname(file), basename(file).replace(/\.jsonl$/, ''), 'subagents');
  const dir = await opendir(root).catch(() => undefined);
  if (!dir) return [];
  const files: ClaudeSubagentFile[] = [];
  for await (const entry of dir) {
    if (signal?.aborted) break;
    const agentId = /^agent-([\w-]+)\.jsonl$/.exec(entry.name)?.[1];
    if (!agentId) continue;
    const path = join(root, entry.name);
    const stamp = await captureTranscriptFile(path).catch(() => undefined);
    if (!stamp) continue;
    files.push({ agentId, path, stamp });
    if (files.length >= SERVER_BUDGET.transcriptIndexEntries) break;
  }
  return files.sort((a, b) => a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0);
}

/** Compact fingerprint of a session's subagent JSONLs for backfill cache invalidation. */
export function claudeSubagentFingerprint(files: readonly ClaudeSubagentFile[]): string {
  if (!files.length) return '0';
  const hash = createHash('sha256');
  for (const { agentId, stamp } of files) {
    hash.update(`${agentId}:${stamp.dev}:${stamp.ino}:${stamp.size}:${stamp.mtimeMs}:${stamp.ctimeMs}\n`);
  }
  return hash.digest('hex').slice(0, 16);
}

export interface ReadClaudeMeasurementsOptions {
  subagentFiles?: readonly ClaudeSubagentFile[];
  terminalMayWrite?: boolean;
  quietMs?: number;
}

async function readClaudeSubagentMeasurements(
  item: ClaudeSubagentFile,
  context: ClaudeSubagentContext,
  hooks: ClaudeTranscriptHooks,
  signal: AbortSignal,
  settledHint: boolean,
): Promise<{ steps: ClaudeStepMeasurement[]; meter: ClaudeStepMeter }> {
  const childMeter = new ClaudeStepMeter(false, undefined, context);
  let childSettled = false;
  const take = (row: ClaudeRow | undefined) => {
    if (!row) return;
    childMeter.add(row, []);
    const settles = subagentSettles(row);
    if (settles !== undefined) childSettled = settles;
    if (childMeter.retainedEntries > SERVER_BUDGET.transcriptIndexEntries) {
      throw new Error('Claude subagent usage has too many entries to backfill');
    }
  };
  for await (const line of transcriptLines(item.path, { stamp: item.stamp, signal, allowAppend: true })) {
    if (line.text === '') continue;
    const type = leadingRowType(line.prefix ?? line.text?.slice(0, SERVER_BUDGET.transcriptIdChars) ?? '');
    if (type && !SUBAGENT_METER_TYPES.has(type)) continue;
    if (line.text !== undefined) { take(parseRow(line.text, hooks.unbounded)); continue; }
    take(await projectOversizedClaudeRow(item.path, item.stamp, line, signal));
  }
  const settled = settledHint || childSettled;
  const steps = childMeter.steps().map(step => settled && step.live ? { ...step, live: false } : step);
  return { steps, meter: childMeter };
}

/**
 * The step measurements of a whole transcript (main plus its `subagents/agent-*.jsonl`), read as a
 * stream (docs/guide/performance.md §3.8). Each main row is mapped only so the meter can attribute
 * it to its run; rows, events and response text are not kept. Bytes after the last newline wait for
 * a later read. Throws `Claude transcript is unparsed` where a full read would leave the transcript
 * unparsed, and `… is unavailable` when the file is gone.
 */
export async function readClaudeMeasurements(
  file: string,
  session: Session,
  hooks: ClaudeTranscriptHooks = {},
  observed?: TranscriptFileStamp,
  abort?: AbortSignal,
  options: ReadClaudeMeasurementsOptions = {},
): Promise<ClaudeStepMeasurement[]> {
  const meter = new ClaudeStepMeter(false);
  const state: MapperState = {
    turnAt: '', calls: new OpenCalls(), tasks: new Map(),
    activities: new ClaudeActivities(session.id, { putBlob: () => undefined }, { retainEnded: RETAIN_ENDED }),
  };
  const take = (row: ClaudeRow | undefined, offset: number) => {
    if (!row || row.isSidechain === true || row.agentId !== undefined) return;
    meter.add(row, mapRow(row, offset, session, state, hooks));
    if (meter.retainedEntries + state.calls.size + state.tasks.size > SERVER_BUDGET.transcriptIndexEntries) {
      throw new Error('Claude usage has too many entries to backfill');
    }
  };
  const timeout = AbortSignal.timeout(SERVER_BUDGET.transcriptReadMs);
  const signal = abort ? AbortSignal.any([abort, timeout]) : timeout;
  try {
    signal.throwIfAborted();
    const stamp = observed ?? await captureTranscriptFile(file);
    // A fork's copy of its source is the source's usage, counted there.
    const start = inheritedBytes(session, session.nativeSessionId, stamp.size);
    for await (const line of transcriptLines(file, { stamp, start, signal, allowAppend: true })) {
      if (line.text === '') continue;
      const type = leadingRowType(line.prefix ?? line.text?.slice(0, SERVER_BUDGET.transcriptIdChars) ?? '');
      if (type && type !== 'api-request' && !MAPPED_TYPES.has(type)) continue;
      if (line.text !== undefined) { take(parseRow(line.text, hooks.unbounded), line.start); continue; }
      // Oversized media and tool envelopes can share a row with usage or a prompt. Read the
      // same pinned byte range again with just the fields the meter and turn mapper need.
      take(await projectOversizedClaudeRow(file, stamp, line, signal), line.start);
    }
  } catch (error) {
    abort?.throwIfAborted();
    throw new Error(`Claude transcript is ${(error as NodeJS.ErrnoException).code === 'ENOENT' ? 'unavailable' : 'unparsed'}`, { cause: error });
  }
  const allSteps = [...meter.steps()];
  const subagentFiles = options.subagentFiles ?? await listClaudeSubagentFiles(file, signal);
  if (!subagentFiles.length) return allSteps;
  const metas = await new ClaudeSubagentDiscovery().read(file, signal, true).catch(() => []);
  const filesByAgent = new Map(subagentFiles.map(item => [item.agentId, item]));
  const metaByAgent = new Map(metas.map(meta => [meta.agentId, meta]));
  const ordered: ClaudeSubagentFile[] = [];
  const seen = new Set<string>();
  for (const meta of metas) {
    const item = filesByAgent.get(meta.agentId);
    if (item && !seen.has(item.agentId)) { ordered.push(item); seen.add(item.agentId); }
  }
  for (const item of subagentFiles) {
    if (!seen.has(item.agentId)) { ordered.push(item); seen.add(item.agentId); }
  }
  const resolvedByAgent = new Map<string, { commandId?: string; nativeMessageId?: string; meter: ClaudeStepMeter }>();
  for (const item of ordered) {
    signal.throwIfAborted();
    const meta = metaByAgent.get(item.agentId);
    const parentResolved = meta?.parentAgentId ? resolvedByAgent.get(meta.parentAgentId) : undefined;
    const toolParent = meta?.toolUseId
      ? (parentResolved ? parentResolved.meter.toolParent(meta.toolUseId) : meter.toolParent(meta.toolUseId))
      : undefined;
    const subagentType = meta?.info.subagentType ?? toolParent?.subagentType;
    const commandId = toolParent?.commandId ?? parentResolved?.commandId;
    const nativeMessageId = toolParent?.nativeMessageId ?? parentResolved?.nativeMessageId;
    const context: ClaudeSubagentContext = {
      agentId: item.agentId,
      ...(meta?.toolUseId ? { toolUseId: meta.toolUseId } : {}),
      ...(subagentType ? { subagentType } : {}),
      ...(toolParent?.stepId ? { parentStepId: toolParent.stepId } : {}),
      ...(commandId ? { commandId } : {}),
      ...(nativeMessageId ? { nativeMessageId } : {}),
    };
    const childQuiet = !options.terminalMayWrite && options.quietMs !== undefined && Date.now() - item.stamp.mtimeMs >= options.quietMs;
    const settledHint = Boolean(meta?.finished || meta?.stopped || childQuiet);
    try {
      const result = await readClaudeSubagentMeasurements(item, context, hooks, signal, settledHint);
      allSteps.push(...result.steps);
      resolvedByAgent.set(item.agentId, { ...(commandId ? { commandId } : {}), ...(nativeMessageId ? { nativeMessageId } : {}), meter: result.meter });
    } catch (error) {
      abort?.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
    }
  }
  return allSteps;
}
