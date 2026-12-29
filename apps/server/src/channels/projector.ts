import { catalogEntry, catalogParams, paramKind, parseSelection, resolveCatalogSelection, type ModelInfo, type ModelParam, type Run, type Session } from '../../../../packages/contracts/src/index.js';
import type { NativeStopState } from '../../../../packages/contracts/src/control.js';
import type { TimelineRow } from '../../../../packages/contracts/src/sync.js';
import { describeFailure } from '../../../../packages/timeline/src/failures.js';
import { contentDiffStats } from '../../../../packages/timeline/src/lineDiff.js';
import { describeToolRow, type ToolRowPresentation } from '../../../../packages/timeline/src/toolPresentation.js';
import { stripRoot } from '../../../../packages/timeline/src/toolTitle.js';
import { isRecord, str } from '../../../../packages/timeline/src/values.js';
import { mergeRedactionHits, redactOutbound, type OutboundRedaction } from '../settings/outbound-redaction.js';
import { executionOfLifecycle, lifecycleOf, type RunLifecycle } from '../store/run-lifecycle.js';
import type { ChannelCardOptions } from '../../../../packages/contracts/src/channels.js';
import type { ModelPickerView, TurnFooter, TurnStep, TurnSubagent, TurnToolIcon, TurnView } from './types.js';

/*
 * Folds the timeline rows of one turn into the platform-free `TurnView` every provider draws
 * (docs/design/channels.md, 投影). Pure: the caller reads rows, runs and status.
 */

const OUTPUT_LIMIT = 800;
const PROMPT_LIMIT = 500;
const TERMINAL: ReadonlySet<Run['state']> = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

/** Whether the older `queued` or `running` state holds: the input waits, its turn runs, or a steer's target turn is open. */
const unended = (life: RunLifecycle): boolean => {
  const execution = executionOfLifecycle(life);
  return ['queued', 'preparing', 'fenced'].includes(life.ingress.kind) || execution?.kind === 'running' || (life.role === 'steer' && Boolean(life.target.open));
};

export const isTerminalRun = (run: Run): boolean => {
  const legacy = TERMINAL.has(run.state);
  const life = lifecycleOf(run);
  return life ? !unended(life) : legacy;
};

/** Still waiting in the session queue before the dispatcher has claimed or started delivering it. */
export const isQueuedRun = (run: Pick<Run, 'state' | 'native'>): boolean => {
  const life = lifecycleOf(run as Run);
  return life ? life.ingress.kind === 'queued' : run.state === 'queued';
};

/** The model selection this turn actually ran with: fenced `resolvedConfig`, else its accepted config, else `session.model`. */
export function turnModelSelection(session: Pick<Session, 'model' | 'configPending'>, run: Pick<Run, 'state' | 'native'>): string | undefined {
  const resolved = run.native?.resolvedConfig?.model;
  if (resolved) return resolved;
  if (isQueuedRun(run) && !session.configPending) return session.model ?? run.native?.config?.model;
  return run.native?.config?.model ?? session.model;
}

/** An inferred end releases the CLI, but a later provider outcome can still correct the card. */
export function inferredEnd(run: Run): boolean {
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return execution?.kind === 'settled' && execution.finality === 'inferred';
}

/** `run.state === 'completed'`, read from the lifecycle. */
export function completedRun(run: Run, label: string): boolean {
  const legacy = run.state === 'completed';
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return !life ? legacy : life.role === 'steer' ? life.ingress.kind === 'delivered' && !life.target.open
    : execution?.kind === 'settled' && execution.finality === 'authoritative' && execution.by === 'provider' && execution.outcome === 'completed';
}

export interface ProjectInput {
  session: Session;
  run: Run;
  /** The turn's rows in order; empty while the run is still queued. */
  rows: TimelineRow[];
  /** Bounded recent rows of each subagent lane, keyed by the parent tool row's `key`. */
  subagentRows?: ReadonlyMap<string, { rows: TimelineRow[]; truncated?: boolean }>;
  source: TurnView['source'];
  /** The project directory, stripped from paths in tool titles and output. */
  root?: string;
  /** The conversation waits for an answer to a question or approval. */
  waiting?: boolean;
  /** `timeline.turnText()` answer of a completed turn; preferred over the streamed one. */
  finalAnswer?: string;
  stopRef?: string;
  /** Confirmed stop receipt for this exact run. */
  stop?: NativeStopState;
  /** The bot's merged card options, read when the view is built. */
  card: ChannelCardOptions;
  /** The Agent's display name ("Claude Code", "Cursor", "Codex"). */
  agentName?: string;
  /** The selection's display name from the model catalog, when it is known. */
  modelName?: string;
  /** The cached catalog, so a native variant id in the session's model shows its effort. */
  models?: ModelInfo[];
  /** Filled with the credential redactions of this view (`settings/outbound-redaction.ts`) when given. */
  redactions?: OutboundRedaction['hits'];
  /** Latest `used` / `size` tokens of the context meter, when reported. */
  context?: { used: number; size: number };
  now?: number;
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** Text a tool call produced: a job's or activity's output, else the call's own content. */
function toolOutput(row: Extract<TimelineRow, { kind: 'tool' }>): string | undefined {
  const data = row.event.data;
  const direct = row.job?.output ?? row.activity?.detail;
  if (direct) return direct;
  const raw = data.rawOutput ?? data.output;
  if (typeof raw === 'string') return raw;
  const content = Array.isArray(data.content) ? data.content : [];
  const parts = content.flatMap(item => {
    if (!isRecord(item)) return [];
    const inner = isRecord(item.content) ? item.content : item;
    return inner.type === 'text' && str(inner.text) ? [str(inner.text)!] : [];
  });
  return parts.length ? parts.join('\n') : undefined;
}

function toolState(row: Extract<TimelineRow, { kind: 'tool' }>): TurnStep['state'] {
  if (row.job) return row.job.status === 'running' ? 'running' : row.job.status === 'failed' ? 'failed' : 'done';
  if (row.activity) return row.activity.status === 'running' || row.activity.status === 'stopping' ? 'running' : row.activity.status === 'failed' ? 'failed' : 'done';
  const status = str(row.event.data.status) ?? str(row.event.data.state) ?? 'completed';
  if (status === 'failed' || status === 'error') return 'failed';
  return ['pending', 'in_progress', 'running', 'queued'].includes(status) ? 'running' : 'done';
}

function planText(entries: Record<string, unknown>[]): string {
  return entries.map(entry => `${entry.status === 'completed' ? '[x]' : '[ ]'} ${str(entry.content) ?? str(entry.step) ?? ''}`.trimEnd()).join('\n');
}

function toolStepIcon(p: ToolRowPresentation, rawName: string): TurnToolIcon {
  if (p.verb === 'Write') return 'write';
  switch (p.icon) {
    case 'read': return 'read';
    case 'edit': case 'delete': case 'move': return 'edit';
    case 'search': case 'fetch': return 'search';
    case 'execute': case 'git': return 'bash';
    case 'agent': return 'task';
    case 'skill': case 'plan': case 'message': return 'doc';
    default: break;
  }
  const haystack = `${rawName} ${p.primary}`;
  if (/calendar|日程/i.test(haystack)) return 'calendar';
  if (/meeting|会议|vc[_-]/i.test(haystack)) return 'meeting';
  if (/doc|sheet|wiki|bitable|drive|slide/i.test(haystack)) return 'doc';
  return 'default';
}

function formatShortElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function projectSubagent(
  row: Extract<TimelineRow, { kind: 'tool' }>,
  presented: { toolName: string; toolIcon: TurnToolIcon; title: string },
  childSample: { rows: readonly TimelineRow[]; truncated?: boolean } | undefined,
  models: ModelInfo[] | undefined,
  root: string | undefined,
  terminal: boolean,
  runState: Run['state'],
  now: number,
  redacted: (text: string) => string,
): TurnSubagent {
  const sub = row.subagent;
  const rawInput = row.event.data.rawInput ?? row.event.data.input;
  const input = isRecord(rawInput) ? rawInput : undefined;
  const type = (sub?.subagentType ?? str(input?.subagent_type) ?? str(input?.type))?.trim() || undefined;
  const fallbackTitle = presented.title.replace(/^Agent\s*·\s*/i, '').trim() || '子任务';
  const rawTitle = (sub?.title ?? str(input?.description) ?? fallbackTitle).replace(/\s+/g, ' ').trim();
  const title = redacted(clip(stripRoot(rawTitle, root), 100));
  const rawModel = (sub?.model ?? str(input?.model))?.trim();
  const model = rawModel
    ? (catalogEntry(models ?? [], parseSelection(readSelection(models, rawModel)).model)?.name ?? parseSelection(rawModel).model)
    : undefined;

  let state: TurnSubagent['state'];
  if (sub) {
    if (sub.running) state = 'running';
    else if (sub.status === 'failed') state = 'failed';
    else if (sub.status === 'cancelled' || sub.status === 'interrupted') state = 'cancelled';
    else state = 'done';
  } else {
    state = toolState(row);
  }
  if (terminal && state === 'running') state = runState === 'completed' ? 'done' : 'cancelled';

  const startMs = Date.parse(sub?.startedAt ?? row.event.createdAt);
  const endMs = state === 'running' ? now : Date.parse(sub?.endedAt ?? row.event.lastAt);
  const subResult = isRecord(row.event.data.subagentResult) ? row.event.data.subagentResult : undefined;
  const reportedMs = typeof subResult?.durationMs === 'number' && Number.isFinite(subResult.durationMs) && subResult.durationMs > 0 ? subResult.durationMs : undefined;
  const elapsedMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs ? endMs - startMs : reportedMs;

  let added = 0;
  let removed = 0;
  for (const change of sub?.changes ?? []) { added += change.added; removed += change.removed; }
  const changes = added || removed ? { added, removed } : undefined;

  const toolRows = (childSample?.rows ?? []).filter((child): child is Extract<TimelineRow, { kind: 'tool' }> => child.kind === 'tool');
  const recentTools = toolRows.slice(-6).map(child => redacted(clip(projectToolStep(child.event.data, root).title, 80)));
  // Only trust the tail sample's tool count when the child lane was not truncated; otherwise keep the lane's full row count.
  const steps = !childSample?.truncated && toolRows.length > 0
    ? toolRows.length
    : (sub?.rows && sub.rows > 0 ? sub.rows : (toolRows.length > 0 ? toolRows.length : undefined));

  return {
    id: sub?.agentId || row.key,
    title,
    ...(type ? { type: redacted(clip(type, 32)) } : {}),
    ...(model ? { model } : {}),
    state,
    ...(steps !== undefined ? { steps } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(changes ? { changes } : {}),
    ...(recentTools.length ? { recentTools } : {}),
  };
}

function cleanSubagentOutput(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  const unwrapped = raw
    .replace(/^response:\s*\n?/i, '')
    .replace(/<response>\s*([\s\S]*?)\s*<\/response>/i, '$1')
    .replace(/\n*Agent ID:\s*[^\n]+$/i, '')
    .trim();
  return unwrapped || undefined;
}

function formatSubagentCotOutput(sub: TurnSubagent, rawOutput: string | undefined, terminal: boolean): string {
  const trimmed = cleanSubagentOutput(rawOutput);
  // Mid-turn, wait until real child tool history or result text lands so we do not prematurely close the COT row with only metadata.
  if (!terminal && !sub.recentTools?.length && !trimmed) return '';
  const meta: string[] = [];
  if (sub.model) meta.push(sub.model);
  if (sub.steps) meta.push(`${sub.steps} 步`);
  if (sub.elapsedMs !== undefined && sub.elapsedMs >= 1000) meta.push(formatShortElapsed(sub.elapsedMs));
  if (sub.changes && (sub.changes.added || sub.changes.removed)) meta.push(`+${sub.changes.added} −${sub.changes.removed}`);
  const lines: string[] = [];
  if (meta.length) lines.push(meta.join(' · '));
  for (const tool of (sub.recentTools ?? []).slice(-5)) lines.push(`· ${tool}`);
  if (trimmed) lines.push(lines.length ? clip(trimmed, 300) : trimmed);
  return lines.join('\n');
}

function projectToolStep(data: Record<string, unknown>, root: string | undefined): { toolName: string; toolIcon: TurnToolIcon; title: string } {
  const p = describeToolRow(data, '工具调用', root);
  const rawName = str(data.toolName) ?? str(data.name) ?? '';
  const toolIcon = toolStepIcon(p, rawName);
  if (p.verb === 'MCP') {
    const toolName = p.primary || 'MCP';
    const detail = p.secondary?.trim();
    return { toolName, toolIcon, title: detail ? `${toolName} · ${detail}` : toolName };
  }
  const toolName = p.verb;
  const detail = [
    p.prefix,
    p.primary,
    p.secondary,
    p.lineRange,
    p.extraCommands ? `+${p.extraCommands}` : undefined,
    p.extraFiles ? `+${p.extraFiles} files` : undefined,
  ].filter(Boolean).join(' ').trim();
  const title = detail && detail !== toolName ? `${toolName} · ${detail}` : toolName;
  return { toolName, toolIcon, title };
}

/** A stored selection read through the catalog, so a flat native variant id keeps its effort and fast. */
function readSelection(models: ModelInfo[] | undefined, selection: string | undefined): string | undefined {
  return models?.length ? resolveCatalogSelection(models, selection) ?? selection : selection;
}

/** The marks of a selection worth showing beside the model name: "fast", an effort, "1M". */
export function modelMarks(params: Record<string, string>): string[] {
  const marks: string[] = [];
  if (params.fast === 'true') marks.push('fast');
  if (params.effort && params.effort !== 'default') marks.push(params.effort);
  if (params.context?.toLowerCase() === '1m') marks.push('1M');
  return marks;
}

const MODEL_LIMIT = 100;
const PARAM_TITLES: Record<string, string> = { effort: '推理强度', reasoning: '推理强度', reasoning_effort: '推理强度', context: '上下文窗口', fast: '速度', thinking: '思考' };

function paramTitle(param: ModelParam): string {
  return PARAM_TITLES[param.id] ?? param.name;
}

const EFFORT_LABELS: Record<string, string> = {
  default: '默认',
  none: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'xhigh',
  'extra-high': 'xhigh',
  max: 'Max',
};

function optionTitle(param: ModelParam, option: { value: string; label: string }): string {
  const kind = paramKind(param);
  if (kind === 'effort') {
    const key = option.value.toLowerCase();
    return EFFORT_LABELS[key] ?? (option.label.length > 16 && option.value ? option.value : option.label);
  }
  if (kind === 'fast') return option.value === 'true' ? '快速' : option.value === 'false' ? '标准' : option.label;
  if (kind === 'toggle') return option.value === 'true' ? '开' : '关';
  return option.label;
}

export interface ModelViewInput {
  ref: string;
  scope: ModelPickerView['scope'];
  backend: ModelPickerView['backend'];
  backends?: ModelPickerView['backends'];
  models: ModelInfo[];
  /** The full selection string (`model[k=v,…]`); empty means the backend's default, passed as `defaultModel`. */
  selection: string;
  defaultModel?: string;
  note?: string;
  error?: string;
}

/** The `/model` card: the model list, and the selected model's parameters with their current values. */
export function buildModelView(input: ModelViewInput): ModelPickerView {
  const { model, params: overrides } = parseSelection(readSelection(input.models, input.selection || input.defaultModel));
  const info = catalogEntry(input.models, model);
  const modelId = info?.value ?? model;
  const params = catalogParams(input.models, modelId, overrides);
  const marks = modelMarks(Object.fromEntries(params.map(param => [param.id, param.value])));
  const summary = [info?.name ?? (modelId || '默认'), ...marks].join(' · ');
  const choices = input.models.map(item => ({ id: item.value, name: item.name }));
  const models = choices.length > MODEL_LIMIT ? [...choices.slice(0, MODEL_LIMIT - 1), ...choices.filter(item => item.id === modelId)].slice(0, MODEL_LIMIT) : choices;
  return {
    kind: 'model-picker', ref: input.ref, scope: input.scope, backend: input.backend,
    ...(input.backends ? { backends: input.backends } : {}),
    models, modelId,
    params: params.map(param => ({ id: param.id, label: paramTitle(param), value: param.value, options: param.options.map(option => ({ value: option.value, label: optionTitle(param, option) })) })),
    summary,
    ...(input.note ? { note: input.note } : {}),
    ...(input.error ? { error: input.error } : {}),
  };
}

const DIFF_CACHE_LIMIT = 1000;
// perf-rules: allow bounded to DIFF_CACHE_LIMIT (1000) session/row keys with FIFO eviction in toolDiffStats
const diffCache = new Map<string, { added: number; removed: number } | undefined>();

/** Line counts of a tool row's edits. A finished row no longer changes, so its LCS runs once, not on every push. */
function toolDiffStats(sessionId: string, row: Extract<TimelineRow, { kind: 'tool' }>): { added: number; removed: number } | undefined {
  const compute = () => contentDiffStats(Array.isArray(row.event.data.content) ? row.event.data.content.filter(isRecord) : []);
  if (toolState(row) === 'running') return compute();
  const key = `${sessionId}:${row.key}`;
  if (diffCache.has(key)) return diffCache.get(key);
  const stats = compute();
  diffCache.set(key, stats);
  while (diffCache.size > DIFF_CACHE_LIMIT) diffCache.delete(diffCache.keys().next().value!);
  return stats;
}

export function projectTurn(input: ProjectInput): TurnView {
  const { session, run, rows, root } = input;
  const terminal = isTerminalRun(run);
  // Everything a card shows leaves the server. Hits go to the caller's tally, so the finished turn is logged once.
  const redacted = (text: string) => { const result = redactOutbound(text); if (input.redactions) mergeRedactionHits(input.redactions, result.hits); return result.text; };
  const steps: TurnStep[] = [];
  const subagents: TurnSubagent[] = [];
  const answers: Array<Extract<TimelineRow, { kind: 'assistant' }>> = [];
  const failures: string[] = [];
  let added = 0;
  let removed = 0;
  let edits = 0;
  const now = input.now ?? Date.now();
  const hasFinalAnswer = rows.some(row => row.kind === 'assistant' && row.phase === 'final_answer' && Boolean(row.text.trim()));
  let lastContentIndex = -1;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.kind === 'tool' || row.kind === 'plan' || (row.kind === 'assistant' && row.text.trim())) lastContentIndex = i;
  }
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    switch (row.kind) {
      case 'thought':
        if (row.text.trim()) steps.push({ id: row.key, kind: 'thought', text: redacted(row.text), state: 'done' });
        break;
      case 'assistant':
        if (!row.text.trim()) break;
        // Commentary is always narration; an unphased assistant row followed by later steps (or superseded by an explicit final_answer) is confirmed narration too.
        if (row.phase === 'commentary' || (row.phase === undefined && (hasFinalAnswer || i < lastContentIndex))) {
          steps.push({ id: row.key, kind: 'narration', text: redacted(row.text), state: 'done' });
        } else {
          answers.push(row);
        }
        break;
      case 'tool': {
        const stats = toolDiffStats(session.id, row);
        if (stats) { added += stats.added; removed += stats.removed; edits += 1; }
        const presented = projectToolStep(row.event.data, root);
        const rawOutput = toolOutput(row);
        const clippedOutput = rawOutput ? redacted(clip(stripRoot(rawOutput, root), OUTPUT_LIMIT)) : undefined;
        if (row.subagent || presented.toolIcon === 'task') {
          const sub = projectSubagent(row, presented, input.subagentRows?.get(row.key), input.models, root, terminal, run.state, now, redacted);
          subagents.push(sub);
          const prefix = sub.type && !sub.title.toLowerCase().startsWith(sub.type.toLowerCase()) ? `${sub.type} · ` : '';
          const title = `Agent · ${prefix}${sub.title}`;
          const summaryOutput = formatSubagentCotOutput(sub, clippedOutput, terminal);
          steps.push({
            id: row.key,
            kind: 'tool',
            title,
            toolName: 'Agent',
            toolIcon: 'task',
            text: '',
            state: sub.state === 'running' ? 'running' : sub.state === 'failed' ? 'failed' : 'done',
            ...(summaryOutput ? { output: summaryOutput } : {}),
          });
          break;
        }
        // Clipped before redaction so a huge output is not scanned whole on every push.
        steps.push({
          id: row.key,
          kind: 'tool',
          title: redacted(presented.title),
          toolName: redacted(presented.toolName),
          toolIcon: presented.toolIcon,
          text: '',
          state: toolState(row),
          ...(clippedOutput ? { output: clippedOutput } : {}),
        });
        break;
      }
      case 'plan':
        steps.push({ id: row.key, kind: 'plan', title: '计划', text: planText(row.entries), state: 'done' });
        break;
      case 'status':
        if (row.tone === 'danger') failures.push(row.text);
        break;
      default: break;
    }
  }
  // Text that ended up before a later row is no longer the live edge; only the newest step of an open turn is still running.
  const last = steps.at(-1);
  if (!terminal && last && last.kind !== 'tool' && last.kind !== 'plan') last.state = 'running';
  if (terminal) for (const step of steps) if (step.state === 'running') step.state = 'done';

  // When COT owns the process surface, hold a trailing unphased assistant row until turn end so we do not open the answer card prematurely on interim narration.
  const explicitFinal = answers.findLast(row => row.phase === 'final_answer');
  const trailingPlain = answers.findLast(row => row.phase === undefined);
  const streamed = (explicitFinal ?? (terminal || !input.card.process ? trailingPlain : undefined))?.text ?? '';
  // Only a finished turn has a settled answer; an interrupted one keeps what was streamed, never the thoughts.
  const completed = completedRun(run, 'channels/projector.projectTurn');
  const answer = redacted(completed && input.finalAnswer?.trim() ? input.finalAnswer : streamed);
  const lifeNow = lifecycleOf(run);
  const lifeExecution = lifeNow && executionOfLifecycle(lifeNow);
  const queued = lifeNow ? ['queued', 'preparing', 'fenced'].includes(lifeNow.ingress.kind) : run.state === 'queued';
  const running = !lifeNow ? run.state === 'running' : lifeNow.role === 'steer' ? Boolean(lifeNow.target.open)
    : lifeExecution?.kind === 'running';
  const status: TurnView['status'] = queued ? 'queued' : running ? (input.waiting ? 'waiting' : 'running') : run.state;
  let reason = run.error?.trim() || failures.at(-1);
  if (status === 'cancelled' && lifeNow?.ingress.kind === 'aborted' && lifeNow.ingress.cause === 'withdrawn') reason = '消息尚未执行';
  if (status === 'interrupted' && lifeExecution?.kind === 'settled') {
    if (lifeExecution.finality === 'inferred') {
      if (lifeExecution.by === 'runtime_exit') reason ||= '执行进程已退出';
      else reason = failures.at(-1) ?? '结果未确认';
    } else if (input.stop?.replacementRunId) reason = '已中断，切换到下一条消息';
    else if (input.stop || lifeExecution.by === 'user_stop') reason ||= '已停止';
  }
  const error = !completed && reason ? describeFailure(redacted(reason)).message : undefined;
  const createdAt = Date.parse(run.createdAt);
  const dispatchedAt = run.native?.timings?.dispatchAt ?? run.native?.timings?.inputSentAt;
  const start = typeof dispatchedAt === 'number' && Number.isFinite(dispatchedAt) && (!Number.isFinite(createdAt) || dispatchedAt >= createdAt)
    ? dispatchedAt
    : createdAt;
  const end = terminal ? Date.parse(run.updatedAt) : (input.now ?? Date.now());
  const elapsedMs = Math.max(0, end - start);
  const rawModel = turnModelSelection(session, run);
  const selection = rawModel ? parseSelection(readSelection(input.models, rawModel)) : undefined;
  const context = input.context && input.context.size > 0 && input.context.used > 0 ? input.context : undefined;
  // The context reading names the window's size ("36.7k/1M"), so the model needs no "1M" beside it.
  const marks = selection ? modelMarks(selection.params).filter(mark => !(context && mark === '1M')) : [];
  const footer: TurnFooter = {
    ...(input.agentName ? { agent: input.agentName } : {}),
    ...(selection?.model ? { model: input.modelName ?? selection.model } : {}),
    ...(marks.length ? { modelMarks: marks } : {}),
    ...(Number.isFinite(elapsedMs) ? { elapsedMs } : {}),
    ...(context ? { context, contextPercent: Math.min(100, Math.round(context.used / context.size * 100)) } : {}),
    ...(edits ? { changes: { added, removed } } : {}),
  };
  return {
    sessionId: session.id, runId: run.id, title: session.displayTitle ?? session.title, status, source: input.source,
    ...(input.source === 'other-client' ? { prompt: clip(run.prompt, PROMPT_LIMIT) } : {}),
    steps, ...(subagents.length ? { subagents } : {}), answer, ...(error ? { error } : {}),
    card: input.card, footer,
    ...(!terminal && input.stopRef ? { stopRef: input.stopRef } : {}),
  };
}
