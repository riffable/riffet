import { createHash } from 'node:crypto';
import { basename, dirname } from 'node:path';
import type { NativeModelFallback } from '../../../../../packages/contracts/src/index.js';
import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { samePromptText } from '../../../../../packages/contracts/src/prompt-match.js';
import type { SyncLane } from '../../../../../packages/contracts/src/sync.js';
import { MEDIA_MAX_BYTES } from '../../timeline/media.js';
import { INLINE_IMAGE_LIMIT } from '../shared/tool-images.js';
import { compactedOutput, localCommandOutput, shellInputOf, shellOutputOf } from './activity.js';

export const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export const FINAL_STOP_REASONS = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal']);

/** Every other type is Claude's own bookkeeping and maps to no journal event. */
export const MAPPED_TYPES = new Set(['user', 'assistant', 'system', 'attachment', 'queue-operation', 'ai-title', 'custom-title', 'api-request']);

export function leadingRowType(prefix: string): string | undefined {
  return /^\s*\{\s*"type"\s*:\s*"([^"\\]+)"/.exec(prefix)?.[1];
}

export const clip = (value: string, limit = 24 * 1024) => value.length > limit ? `${value.slice(0, limit)}\n…` : value;

export const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export const string = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;

export function toolResultImages(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.flatMap(item => {
    const block = record(item);
    return block?.type === 'image' ? [block] : [];
  }) : [];
}

/** Raw image data may already have been replaced with its size by the bounded transcript parser. */
export function recordedImageBytes(source: Record<string, unknown> | undefined): number | undefined {
  if (source?.type !== 'base64' || !string(source.media_type)?.startsWith('image/')) return undefined;
  const data = string(source.data);
  if (data && BASE64.test(data)) return Buffer.byteLength(data, 'base64') || undefined;
  const bytes = source.omittedBytes;
  return typeof bytes === 'number' && bytes > 0 ? bytes : undefined;
}

export function toolResultsOf(row: ClaudeRow): Record<string, unknown>[] {
  const content = record(row.message)?.content;
  return row.type === 'user' && Array.isArray(content)
    ? content.map(record).filter((part): part is Record<string, unknown> => part?.type === 'tool_result')
    : [];
}

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const IMAGE_AGENT_ID = /^[\w-]{1,128}$/;
/** Claude writes the same base64 in both the tool result and its metadata. Allow room for both. */
export const MAX_IMAGE_SNAPSHOT_ROW_BYTES = Math.min(SERVER_BUDGET.parsedTranscriptBytes, MEDIA_MAX_BYTES * 4);

/** The reader only hands this the main or child transcript files it located. */
export function imageSnapshotFile(path: string, lane: SyncLane) {
  const name = basename(path, '.jsonl');
  const childRoot = dirname(path);
  const candidate = basename(childRoot) === 'subagents' && name.startsWith('agent-') ? name.slice(6) : undefined;
  const agentId = candidate && IMAGE_AGENT_ID.test(candidate) ? candidate : undefined;
  const sessionId = agentId ? basename(dirname(childRoot)) : name;
  if (!SESSION_ID.test(sessionId)) return undefined;
  return (offset: number, length: number) => {
    if (length > MAX_IMAGE_SNAPSHOT_ROW_BYTES) return undefined;
    return (rowId: string, toolUseId: string, index: number, eventId: string): string =>
      Buffer.from(JSON.stringify([sessionId, agentId ?? null, offset, length, rowId, toolUseId, index, lane, eventId])).toString('base64url');
  };
}

/**
 * The user row Claude Code writes for itself when a turn is cut short (`… for tool use` for the
 * variant that lands where a tool result was due). It names the prompt it interrupted, so the
 * transcript reads it as the end of that turn — but nobody said it, and it is not a message.
 */
export const INTERRUPTED_MARKER = '[Request interrupted by user';

/** How Claude Code words a Stop hook's blocking reason, as the meta row it hands the model (2.1.302: `Stop hook feedback:\n…`). */
export const STOP_HOOK_FEEDBACK = 'Stop hook feedback:';

/**
 * The start of the `system`/`informational` row Claude Code writes once its auto mode falls back to asking: the safety
 * check runs server-side, and a gateway that does not pass it through leaves each checked action to the user.
 */
export const AUTO_MODE_UNCHECKED = "Auto mode can't check actions in this session";

/** Parses a `system/model_refusal_fallback` row into the contract's structured fallback state. */
export function claudeModelFallback(row: ClaudeRow): NativeModelFallback | undefined {
  if (row.type !== 'system' || row.subtype !== 'model_refusal_fallback') return undefined;
  const model = string(row.fallbackModel)?.trim();
  if (!model) return undefined;
  const originalModel = string(row.originalModel)?.trim() || undefined;
  const trigger = string(row.trigger)?.trim() || undefined;
  const scope = string(row.scope)?.trim() || undefined;
  const parts = [string(row.content)?.trim(), string(row.apiRefusalExplanation)?.trim()]
    .filter((part): part is string => Boolean(part));
  const reason = parts.length ? clip(parts.join('\n\n'), 2048) : undefined;
  return {
    model,
    ...(originalModel ? { originalModel } : {}),
    ...(trigger ? { trigger } : {}),
    ...(scope ? { scope } : {}),
    ...(reason ? { reason } : {}),
  };
}

/** How a failed turn ends when the CLI gives no words of its own. */
export const CLAUDE_TURN_FAILED = 'Claude Code could not finish the response.';

/** A failure as a run's end shows it: one line, bounded. */
export function claudeFailureText(text: string | undefined): string {
  return text?.replace(/\s+/g, ' ').trim().slice(0, 500) || CLAUDE_TURN_FAILED;
}

/**
 * A terminal API error. The CLI also writes `isApiErrorMessage` on a cut stream
 * whose `stop_reason` is `tool_use`: those tools still return and the same turn continues. That row
 * stays in the transcript, but is not the failure a StopFailure hook / turn_duration would confirm.
 */
export function claudeApiFailure(row: ClaudeRow): string | undefined {
  if (row.type !== 'assistant' || row.isApiErrorMessage !== true) return undefined;
  if (record(row.message)?.stop_reason === 'tool_use') return undefined;
  return claudeFailureText(rowText(record(row.message)?.content));
}

/**
 * A non-error synthetic assistant row Claude Code writes to close an unanswered or interrupted user
 * turn in its history (e.g. on `--resume`: `model: "<synthetic>"`, `isApiErrorMessage: false`,
 * text `"No response requested."`). Neither the user nor the model produced it, so it must not open
 * a turn, render as an answer, or count as a metered model step.
 */
export function isClaudeSyntheticPlaceholder(row: ClaudeRow): boolean {
  if (row.type !== 'assistant' || row.isApiErrorMessage === true) return false;
  const message = record(row.message);
  if (string(message?.model) !== '<synthetic>') return false;
  const content = message?.content;
  return !(Array.isArray(content) && content.some(part => record(part)?.type === 'tool_use'));
}

/** A turn has exactly one end; the hook and the file record are two reports of the same one. */
export const isTerminalType = (type: string): boolean => type === 'run_completed' || type === 'run_failed' || type === 'run_cancelled';

/** Some providers serialize replay-only reasoning state into Claude's thinking string. */
export function readableThinking(text: string): string {
  if (!text.trimStart().startsWith('{')) return text;
  let envelope: Record<string, unknown> | undefined;
  try { envelope = record(JSON.parse(text)); } catch { return text; }
  if (!envelope || (envelope.type !== 'openai_responses_reasoning_item'
    && !(envelope.type === 'reasoning' && typeof envelope.encrypted_content === 'string' && Array.isArray(envelope.summary)))) return text;
  if (!Array.isArray(envelope.summary)) return '';
  return envelope.summary.flatMap(item => {
    const block = record(item);
    const summary = typeof item === 'string' ? item : block?.type === 'summary_text' ? string(block.text) : undefined;
    return summary?.trim() ? [summary] : [];
  }).join('\n');
}

/**
 * Whether a thinking block is the progress note the CLI shows as prose (`· summary`) rather than reasoning.
 * Under `thinking.display: "updates"` the API returns reasoning empty and only progress notes with text,
 * and every note's signature header carries the `narration` tag. Only that tag decides: `thinkingDisplay`
 * is what the CLI requested, not what came back, and a gateway relaying another model's reasoning
 * (Gemini thought summaries) keeps the request flag and fills the signature with a placeholder.
 */
export function isNarration(signature: unknown): boolean {
  if (typeof signature !== 'string' || !signature) return false;
  return Buffer.from(signature.slice(0, 64), 'base64').includes('narration');
}

export interface ClaudeRow {
  uuid?: string;
  type?: string;
  timestamp?: string;
  isSidechain?: boolean;
  agentId?: string;
  prompt_id?: string;
  promptId?: string;
  message?: Record<string, unknown>;
  [key: string]: unknown;
}

/** These rows record a notification without submitting it to the model. */
export function isTranscriptOnly(row: ClaudeRow): boolean {
  return row.queueTranscriptOnly === true || row.isVisibleInTranscriptOnly === true;
}

export function promptIdOf(row: ClaudeRow): string | undefined {
  return string(row.promptId) ?? string(row.prompt_id) ?? string(record(row.message)?.prompt_id);
}

/**
 * A hidden prompt that wakes the main agent — a peer's message, or a wake-up the agent scheduled for
 * itself (`/loop`, ScheduleWakeup) — opens a turn of its own; ordinary meta context cannot open one.
 */
export function hiddenTurnPrompt(row: ClaudeRow): string | undefined {
  if (row.type !== 'user' || row.isMeta !== true || row.isSidechain === true || row.agentId !== undefined
    || row.isCompactSummary === true || isTranscriptOnly(row) || hiddenTurnOrigin(row) === undefined) return undefined;
  const content = record(row.message)?.content;
  if (Array.isArray(content) && content.some(block => record(block)?.type === 'tool_result')) return undefined;
  const promptId = promptIdOf(row);
  return promptId?.trim() ? promptId : undefined;
}

export function hiddenTurnOrigin(row: ClaudeRow): ClaudeTurnOrigin | undefined {
  if (record(row.origin)?.kind === 'peer') return 'peer';
  return row.turnOrigin === 'scheduled' ? 'other' : undefined;
}

/**
 * A message written to a subagent by the agent that leads it (or a peer). It is guidance while the
 * child works; once the child has answered, it starts the child's next round.
 */
export function subagentWake(row: ClaudeRow): boolean {
  if (row.type !== 'user' || row.isMeta !== true) return false;
  const kind = string(record(row.origin)?.kind);
  if (kind !== 'coordinator' && kind !== 'peer') return false;
  const content = record(row.message)?.content;
  return !(Array.isArray(content) && content.some(block => record(block)?.type === 'tool_result'));
}

/**
 * Whether a child row ends its round (a final answer), reopens it (a call to any tool but the hand-back
 * that delivers that answer), or says nothing either way.
 */
export function subagentSettles(row: ClaudeRow): boolean | undefined {
  if (row.type !== 'assistant' || isClaudeSyntheticPlaceholder(row)) return undefined;
  const message = record(row.message);
  if (FINAL_STOP_REASONS.has(string(message?.stop_reason) ?? '')) return true;
  const calls = Array.isArray(message?.content) ? message.content.map(record).filter(part => part?.type === 'tool_use') : [];
  return calls.some(part => string(part?.name) !== 'SubagentHandback') ? false : undefined;
}

/**
 * Whether a child row leaves the child owing another step: its prompt or a tool result waiting on
 * the model, or a model step that called a tool or is still being written. A final answer or
 * Claude's own interruption marker ends it; rows that are not conversation say nothing.
 */
export function claudeRowOwesStep(row: ClaudeRow): boolean | undefined {
  const message = record(row.message);
  if (row.type === 'assistant') return isClaudeSyntheticPlaceholder(row) ? undefined : !FINAL_STOP_REASONS.has(string(message?.stop_reason) ?? '');
  if (row.type !== 'user') return undefined;
  const content = message?.content;
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map(block => record(block)?.type === 'text' ? string(record(block)?.text) ?? '' : '').join('') : '';
  return !text.trimStart().startsWith(INTERRUPTED_MARKER);
}

type ClaudeTurnOrigin = 'human' | 'task-notification' | 'peer' | 'other';

type ClaudeRowSignal =
  | { type: 'prompt'; source: 'transcript'; promptId?: string; origin: ClaudeTurnOrigin; compact?: boolean; slash?: boolean; uuid?: string }
  | { type: 'turn_end'; source: 'transcript'; reason: 'stop' | 'stop_failure' | 'duration' | 'interrupted'; promptId?: string; error?: string }
  | { type: 'compact_boundary' | 'command_output' | 'stop_blocked' | 'auto_mode_unchecked' };

export function isNotificationText(text: string): boolean {
  return /^\s*<task-notification\b/i.test(text) || /^Background agent ".*" (?:was|has been) /.test(text.trim());
}

/**
 * Turn boundaries and metadata from one main-thread transcript row, applied by LaneRead in file order.
 *
 * A prompt is a `user` row that carries an `origin` (human, task-notification, peer) — or the bare
 * `/compact` the CLI writes for the command itself. A peer can open a turn while its message stays
 * hidden as meta context. Tool results, ordinary meta rows, the compaction summary and a local
 * command's output are the same turn's furniture, not prompts. Transcript-only task reports
 * still settle background work, but open no turn. A turn is closed by the summary of its Stop hooks, by
 * `turn_duration` or by the interruption marker (which names the prompt it interrupted) — unless a Stop hook
 * blocked first, which sends the model on (`stop_blocked`); `compact_boundary` closes a compaction.
 */
export function claudeRowSignals(row: ClaudeRow, parents?: Map<string, string>, activePromptId?: string): ClaudeRowSignal[] {
  if (row.isSidechain === true || row.agentId !== undefined) return [];
  // System end records carry their parent row rather than a prompt id. A delayed duration can
  // follow the next prompt in file order while still pointing to the previous Stop summary.
  const referenced = promptIdOf(row) ?? (typeof row.parentUuid === 'string' ? parents?.get(row.parentUuid) : undefined);
  const failure = claudeApiFailure(row);
  const terminal = row.type === 'system' && (row.subtype === 'turn_duration' || row.subtype === 'stop_hook_summary') || failure !== undefined;
  // Missing ancestry is not evidence about the current prompt: the parent may have been evicted
  // or be outside a tail read. In particular, omitting promptId would still close the active turn.
  if (terminal && parents && typeof row.parentUuid === 'string' && referenced === undefined) return [];
  const owner = referenced ?? activePromptId;
  if (parents && owner && row.uuid) {
    parents.set(row.uuid, owner);
    while (parents.size > 256) parents.delete(parents.keys().next().value!);
  }
  if (row.type === 'system') {
    if (row.subtype === 'turn_duration') return [{ type: 'turn_end', source: 'transcript', reason: 'duration', ...(owner ? { promptId: owner } : {}) }];
    // Written once every Stop hook has returned, which is when the CLI is done; `turn_duration` can be held back
    // past that while background work runs. Context a hook handed back sends the model on under the same prompt.
    if (row.subtype === 'stop_hook_summary') {
      return Array.isArray(row.hookAdditionalContext) && row.hookAdditionalContext.length ? [] : [{ type: 'turn_end', source: 'transcript', reason: 'stop', ...(owner ? { promptId: owner } : {}) }];
    }
    if (row.subtype === 'compact_boundary') return [{ type: 'compact_boundary' }];
    if (row.subtype === 'local_command' && row.isMeta !== true) {
      const output = localCommandOutput(string(row.content)?.trim() ?? '');
      if (output) return [{ type: compactedOutput(output) ? 'compact_boundary' : 'command_output' }];
      return [];
    }
    if (row.subtype === 'informational' && string(row.content)?.startsWith(AUTO_MODE_UNCHECKED)) return [{ type: 'auto_mode_unchecked' }];
    return [];
  }
  if (failure) return [{ type: 'turn_end', source: 'transcript', reason: 'stop_failure', error: failure, ...(owner ? { promptId: owner } : {}) }];
  if (row.type !== 'user') return [];
  const content = record(row.message)?.content;
  if (Array.isArray(content) && content.some(block => record(block)?.type === 'tool_result')) return [];
  const promptId = promptIdOf(row);
  if (hiddenTurnPrompt(row)) return [{
    type: 'prompt', source: 'transcript', origin: hiddenTurnOrigin(row)!, promptId,
    ...(string(row.uuid) ? { uuid: string(row.uuid)! } : {}),
  }];
  const text = stripPastedContent(rowText(content)).trim();
  if (isClearCommandRow(row, text)) return [];
  // A Stop hook that blocks hands the model its reason, before the summary of that round, and the model goes on.
  if (row.isMeta === true && text.startsWith(STOP_HOOK_FEEDBACK)) return [{ type: 'stop_blocked' }];
  if (text.startsWith(INTERRUPTED_MARKER)) return [{ type: 'turn_end', source: 'transcript', reason: 'interrupted', ...(promptId ? { promptId } : {}) }];
  const output = localCommandOutput(text);
  // 2.1.322 can persist the command after its compact_boundary. Its success output also closes
  // the command's journal turn, which did not exist yet when that boundary was read.
  if (output) return [{ type: compactedOutput(output) ? 'compact_boundary' : 'command_output' }];
  // A `!` command is a local command: its output ends it, unless the CLI hands that output to the model
  // (2.1.322's `respondToBashCommands`), when it marks the output row as the turn's input and the model answers.
  if (row.isMeta !== true && shellInputOf(text) !== undefined) {
    return [{ type: 'prompt', source: 'transcript', origin: 'human', ...(promptId ? { promptId } : {}), slash: true, ...(string(row.uuid) ? { uuid: string(row.uuid)! } : {}) }];
  }
  if (row.isMeta !== true && shellOutputOf(text) !== undefined) return row.turnOrigin === undefined ? [{ type: 'command_output' }] : [];
  const kind = string(record(row.origin)?.kind);
  if (row.isMeta === true || row.isCompactSummary === true || isTranscriptOnly(row)) return [];
  const compact = /^\/compact(?:\s|$)/.test(text);
  if (kind === undefined && !compact) return [];
  const origin: ClaudeTurnOrigin = kind === 'human' ? 'human' : kind === 'task-notification' ? 'task-notification' : kind === 'peer' ? 'peer' : compact ? 'human' : 'other';
  return [{
    type: 'prompt', source: 'transcript', origin, ...(promptId ? { promptId } : {}), ...(compact ? { compact } : {}),
    ...(text.startsWith('/') ? { slash: true } : {}), ...(string(row.uuid) ? { uuid: string(row.uuid)! } : {}),
  }];
}

export function rowText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap((part) => {
    const item = record(part);
    return item?.type === 'text' && typeof item.text === 'string' ? [item.text] : [];
  }).join('\n');
}

const PASTED_SPAN = /<pasted_content\s+id="([^"]+)">\r?\n?([\s\S]*?)\r?\n?<\/pasted_content\s+id="\1">|<pasted_content>\r?\n?([\s\S]*?)\r?\n?<\/pasted_content>/g;
const ESCAPED_PASTED_TAG = /<\\(\/?pasted_content\b)/gi;

function unescapePastedBody(body: string): string {
  return body.replace(ESCAPED_PASTED_TAG, '<$1');
}

/**
 * Claude Code 2.1.302 wraps a multi-line bracketed paste, once submitted, in
 * `<pasted_content id="x">\n…\n</pasted_content id="x">` (the closing tag repeats the attribute, each
 * tag sits on its own line, and the wrapper may be preceded by newlines). Before wrapping, the CLI
 * escapes literal `<pasted_content` / `</pasted_content` tags inside the pasted body with a backslash
 * (`<\pasted_content`, `<\/pasted_content`) so they cannot break out of the wrapper. The wrapper and
 * its inner tag escapes are transport, not something the reader typed: they are reversed in a single
 * pass wherever the text is shown or compared against what was sent, so restored literal tags inside
 * a paste are never stripped a second time. An unpaired tag is left as written.
 */
export function stripPastedContent(text: string): string {
  return text.replace(PASTED_SPAN, (_match, _id: string | undefined, idBody: string | undefined, bareBody: string | undefined) =>
    unescapePastedBody(idBody ?? bareBody ?? ''));
}

/** Replaces every paired `<pasted_content>` wrapper span with `replacement` in a single pass. */
export function stripPastedSpans(text: string, replacement: string): string {
  return text.replace(PASTED_SPAN, replacement);
}

/**
 * A prompt as compared between what was sent and what the CLI recorded (its queue, its transcript,
 * its hook): no paste wrapper, one run of whitespace.
 */
export function claudePromptKey(text: string): string {
  return stripPastedContent(text).replace(/\r\n/g, '\n').trim().replace(/\s+/g, ' ');
}

const QUEUE_RECEIPTS = 64;
type QueueKind = 'notification' | 'message';
export interface QueueReceipt { nativeId: string; runId: string; commandId: string }
interface QueuedInput {
  key?: string;
  kind?: QueueKind;
  receipt?: QueueReceipt;
  offset?: number;
  at?: number;
  /** Receipt scans may compare mangled text in memory. The Journal cursor only keeps hashes. */
  scanText?: string;
  dequeued?: 1;
  consumed?: 1;
  pending?: 1;
}

const hashQueueText = (text: string) => createHash('sha256').update(text).digest('hex');
const queueKey = (text: string) => hashQueueText(claudePromptKey(text));
const queueKind = (text: string): QueueKind => isNotificationText(text) ? 'notification' : 'message';

/** The same queue is replayed from a Journal cursor or from the start of a receipt scan. */
export class ClaudeInputQueue {
  constructor(readonly entries: QueuedInput[] = []) { this.trim(); }

  private matches(kind: QueueKind, keys: readonly string[], eligible: (input: QueuedInput, index: number) => boolean) {
    let fallback = -1;
    for (const [index, input] of this.entries.entries()) {
      if (input.pending || input.consumed || !eligible(input, index)) continue;
      // Older cursors stored only hashes. A receipt identifies a human input. For other legacy
      // entries only an exact key identifies the class, so they cannot take a mismatched prompt.
      const knownKind = input.kind ?? (input.receipt ? 'message' : undefined);
      if (knownKind !== undefined && knownKind !== kind) continue;
      if (input.key !== undefined && keys.includes(input.key)) return { index, matched: true };
      if (fallback < 0 && knownKind === kind) fallback = index;
    }
    return { index: fallback, matched: false };
  }

  operation(operation: unknown, text: string | undefined,
    observe?: (receipt?: QueueReceipt) => Pick<QueuedInput, 'receipt' | 'offset' | 'at'> | void): void {
    const kind = text === undefined ? undefined : queueKind(text);
    const key = text === undefined ? undefined : queueKey(text);
    const identity = { ...(kind ? { kind } : {}), ...(key ? { key } : {}) };
    if (operation === 'enqueue') {
      const evidence = observe?.();
      this.entries.push({ ...identity, ...evidence, ...(evidence?.offset !== undefined && text !== undefined ? { scanText: text } : {}) });
    } else if (operation === 'popAll') {
      for (let index = this.entries.length - 1; index >= 0; index -= 1) this.consume(index);
    } else if (operation === 'dequeue' || operation === 'remove') {
      const { index, matched } = kind && key && text !== undefined
        ? this.matches(kind, [key, hashQueueText(text)], input => !input.dequeued) : { index: -1, matched: false };
      // A remove with different text is insufficient evidence to settle a persisted Run.
      observe?.(matched ? this.entries[index]?.receipt : undefined);
      if (operation === 'remove') {
        if (index >= 0) this.consume(index);
      } else if (index >= 0) {
        this.entries[index]!.dequeued = 1;
      } else {
        // A contentless dequeue leaves its category unknown until the prompt arrives. Its
        // position excludes later enqueues. A scan can also start after a named dequeue's enqueue.
        this.entries.push(kind ? { ...identity, dequeued: 1 } : { pending: 1 });
      }
    }
    this.trim();
  }

  take(row: ClaudeRow, text?: string): { input?: QueuedInput; matched: boolean } | undefined {
    const pending = this.entries.findIndex(input => input.pending);
    if (pending < 0 && !this.entries.some(input => input.dequeued && !input.consumed)) return undefined;
    const raw = rowText(row.message?.content);
    const kind = record(row.origin)?.kind === 'task-notification' ? 'notification' : queueKind(raw);
    const keys = [raw, ...(text === undefined || text === raw ? [] : [text])].flatMap(value => [queueKey(value), hashQueueText(value)]);
    const { index, matched } = this.matches(kind, keys, (input, at) => Boolean(input.dequeued) || at < pending);
    const input = this.entries[index];
    if (pending >= 0 && !input?.dequeued) this.entries.splice(pending, 1);
    if (input) this.consume(index);
    this.trim();
    if (!input && pending < 0) return undefined;
    return { input, matched: matched || (input?.scanText !== undefined && text !== undefined && claudeSamePrompt(text, input.scanText)) };
  }

  private consume(index: number): void {
    const input = this.entries[index]!;
    if (input.receipt) input.consumed = 1;
    else this.entries.splice(index, 1);
  }

  private trim(): void {
    const counts = new Map<QueueKind | 'consumed' | undefined, number>();
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      const input = this.entries[index]!;
      if (input.receipt && !input.consumed) continue;
      const group = input.consumed ? 'consumed' : input.kind;
      const count = (counts.get(group) ?? 0) + 1;
      if (count > QUEUE_RECEIPTS) this.entries.splice(index, 1);
      else counts.set(group, count);
    }
  }
}

/**
 * Compare raw text Riffet sent (or already-unwrapped prompt text) against what Claude recorded
 * (hook, queue, or transcript). Unwraps Claude's paste envelope on `observed` only, then applies
 * the cross-app `samePromptText` contract (whitespace normalization + U+FFFD mangling tolerance).
 */
export function claudeSamePrompt(sent: string, observed: string): boolean {
  return samePromptText(sent, stripPastedContent(observed));
}

/**
 * A slash command or skill is stored as `<command-message>`/`<command-name>`/`<command-args>` markup;
 * it reads back as what was typed. Recognized only when the row opens with the markup, so a prompt
 * quoting the tags stays as written.
 */
export function commandPrompt(text: string): string {
  if (!/^<command-(?:message|name)>/.test(text)) return text;
  const name = /<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/.exec(text)?.[1];
  if (!name) return text;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim() ?? '';
  return args ? `/${name} ${args}` : `/${name}`;
}

/** The input row of Claude's local `/clear`, which never starts a model turn. */
export function isClearCommandRow(row: ClaudeRow, text?: string): boolean {
  if (row.isMeta === true || row.isCompactSummary === true || isTranscriptOnly(row)) return false;
  if (row.type === 'system' && row.subtype === 'local_command') {
    return commandPrompt(text ?? string(row.content)?.trim() ?? '') === '/clear';
  }
  if (row.type !== 'user') return false;
  const origin = record(row.origin)?.kind;
  return (origin === undefined || origin === 'human') && commandPrompt(text ?? stripPastedContent(rowText(row.message?.content)).trim()) === '/clear';
}

/**
 * Drops base64 too long for any row to show inline (`INLINE_IMAGE_LIMIT`) from a parsed row, keeping
 * its decoded size as `omittedBytes` beside it. Claude Code writes every screenshot into its
 * transcript, under the tool result and again inside its own request records; a session that takes
 * many of them is mostly these strings, which the workbench would only ever describe as left out.
 */
export function slim(value: unknown, depth = 0): void {
  if (depth > 16 || !value || typeof value !== 'object') return;
  if (Array.isArray(value)) { for (const item of value) slim(item, depth + 1); return; }
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) {
    const item = object[key];
    if (typeof item !== 'string') { slim(item, depth + 1); continue; }
    if (item.length <= INLINE_IMAGE_LIMIT || !BASE64.test(item)) continue;
    delete object[key];
    object.omittedBytes = Buffer.byteLength(item, 'base64');
  }
}

/** One transcript line as a row; only a line long enough to carry an oversized picture is walked. */
export function parseRow(line: string, unbounded = false): ClaudeRow | undefined {
  const row = record(JSON.parse(line)) as ClaudeRow | undefined;
  if (!unbounded && row && line.length > INLINE_IMAGE_LIMIT) slim(row);
  return row;
}
