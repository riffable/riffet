import { createHash } from 'node:crypto';
import { SERVER_BUDGET, TRACE_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { projectTranscript, type Projection } from './context-transcript.js';
import { captureTranscriptFile, transcriptChunks, transcriptLines } from './transcript-file.js';
import type { SyncLane } from '../../../../../packages/contracts/src/sync.js';
import type { TraceContextMessage, TracePrompt, TracePromptBlock, TraceRequest, TraceRequests, TraceToolDefinition } from '../../../../../packages/contracts/src/trace.js';

/*
 * The parts both drivers' request reads share (docs/TRACE.md §2.1): prompts and parameter sets kept once by
 * content, injected messages kept once by id, long texts cut at the budget, and the oldest requests and prompts
 * dropped past it. A driver parses its own records and hands them here; the answer is built once at the end.
 */

const digest = (value: unknown): string => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex').slice(0, 16);

/** A text cut at the budget, with the whole length when it was cut. */
export function boundedText(text: string): { text: string; chars?: number } {
  return text.length > TRACE_BUDGET.requestTextChars ? { text: text.slice(0, TRACE_BUDGET.requestTextChars), chars: text.length } : { text };
}

/** What an injected message says it is: its leading tag, or a heading line. */
export function contextLabel(text: string): string | undefined {
  const head = text.trimStart();
  const tag = /^<([a-zA-Z][\w-]{0,40})[\s>]/.exec(head)?.[1];
  if (tag) return tag;
  const heading = /^#{1,3}\s+(.{1,60})/.exec(head)?.[1];
  return heading?.trim();
}

/** Keeps the newest records by count and serialized size while reading a lane. */
export class TraceRetained<T> {
  private readonly records = new Map<string, { value: T; bytes: number }>();
  private bytes = 0;
  truncated = false;

  constructor(
    private readonly entries: number = TRACE_BUDGET.requestRecords,
    private readonly cap = TRACE_BUDGET.requestRetainedBytes / 6,
  ) {}

  has(id: string): boolean { return this.records.has(id); }
  get(id: string): T | undefined { return this.records.get(id)?.value; }

  *values(): IterableIterator<T> {
    for (const { value } of this.records.values()) yield value;
  }

  set(id: string, value: T): void {
    const bytes = Buffer.byteLength(JSON.stringify(id)) + Buffer.byteLength(JSON.stringify(value)) + 2;
    if (bytes > this.cap) { this.truncated = true; return; }
    this.remove(id);
    this.records.set(id, { value, bytes });
    this.bytes += bytes;
    while (this.bytes > this.cap || this.records.size > this.entries) {
      this.remove(this.records.keys().next().value!);
      this.truncated = true;
    }
  }

  private remove(id: string): void {
    const prior = this.records.get(id);
    if (!prior) return;
    this.records.delete(id);
    this.bytes -= prior.bytes;
  }
}

export class TraceRequestsBuilder {
  private readonly prompts = new TraceRetained<TracePrompt>(TRACE_BUDGET.requestPrompts);
  private readonly params = new TraceRetained<Record<string, unknown>>();
  private readonly context = new TraceRetained<TraceContextMessage>(TRACE_BUDGET.requestRecords, TRACE_BUDGET.requestRetainedBytes / 2);
  private readonly requests = new TraceRetained<TraceRequest>();
  private requestCount = 0;
  version?: string;
  truncated = false;

  constructor(private readonly lane: SyncLane, private readonly backendId: string, private readonly granularity: 'request' | 'turn') {}

  /** The id of a prompt with these blocks and tools, kept on first sight. */
  prompt(at: string, system: TracePromptBlock[], tools: TraceToolDefinition[], id = digest({ system, tools })): string {
    if (!this.prompts.has(id)) this.prompts.set(id, { id, at, system: system.map((block) => ({ ...block, ...boundedText(block.text) })), tools });
    return id;
  }

  /** The id of a parameter set, kept on first sight. */
  paramSet(params: Record<string, unknown>): string {
    const id = digest(params);
    if (!this.params.has(id)) this.params.set(id, params);
    return id;
  }

  /** Keeps an injected message under `id` (a content hash of the agent's, or one made from the text). */
  contextMessage(role: string, text: string, id = digest(`${role}\n${text}`)): string {
    if (!this.context.has(id)) {
      const label = contextLabel(text);
      this.context.set(id, { role, ...boundedText(text), ...(label ? { label } : {}) });
    }
    return id;
  }

  hasContext(id: string): boolean { return this.context.has(id); }

  request(request: TraceRequest): void { this.requests.set(String(++this.requestCount), request); }

  build(): TraceRequests {
    const requests = [...this.requests.values()].map(request => {
      const { prompt, params, ...rest } = request;
      return {
        ...rest,
        ...(prompt && this.prompts.has(prompt) ? { prompt } : {}),
        ...(params && this.params.has(params) ? { params } : {}),
      };
    });
    const promptIds = new Set(requests.flatMap(request => request.prompt ? [request.prompt] : []));
    const prompts = [...this.prompts.values()].filter(prompt => promptIds.has(prompt.id) || !requests.length);
    const paramIds = new Set(requests.flatMap(request => request.params ? [request.params] : []));
    const params = new Map<string, Record<string, unknown>>();
    for (const id of paramIds) {
      const value = this.params.get(id);
      if (value) params.set(id, value);
    }
    const contextIds = new Set(requests.flatMap(request => (request.added ?? []).filter((id): id is string => id !== null)));
    // Injected texts in all, newest first: past the budget an older message keeps its label and length.
    let room = TRACE_BUDGET.requestContextChars;
    const context = new Map<string, TraceContextMessage>();
    for (const id of [...contextIds].reverse()) {
      const message = this.context.get(id);
      if (!message) continue;
      if (message.text.length <= room) { room -= message.text.length; context.set(id, message); continue; }
      room = 0;
      context.set(id, { role: message.role, text: '', chars: message.chars ?? message.text.length, omitted: true, ...(message.label ? { label: message.label } : {}) });
    }
    return {
      lane: this.lane,
      status: requests.length || prompts.length ? 'ok' : 'unrecognized',
      backendId: this.backendId,
      ...(this.version ? { version: this.version } : {}),
      granularity: this.granularity,
      prompts,
      requests,
      params: Object.fromEntries(params),
      context: Object.fromEntries(context),
      ...(this.truncated || this.prompts.truncated || this.params.truncated || this.context.truncated || this.requests.truncated ? { truncated: true as const } : {}),
    };
  }
}

/** An answer with nothing in it, saying why. */
export function noRequests(lane: SyncLane, status: Exclude<TraceRequests['status'], 'ok'>, backendId?: string): TraceRequests {
  return { lane, status, ...(backendId ? { backendId } : {}), prompts: [], requests: [], params: {}, context: {} };
}

/**
 * Reads only the records needed by a trace. Raw transcript bytes use a fixed-size scan buffer.
 * The work budget applies to candidate JSON bytes, and one deadline covers every input file.
 */
export async function readRecordLines(
  files: readonly string[], needles: readonly string[], line: (record: Record<string, unknown>) => void, signal: AbortSignal,
  project?: { schema: Record<string, Projection>; accept: (record: Record<string, unknown>) => boolean; ignore?: (record: Record<string, unknown>) => boolean },
): Promise<'read' | 'partial' | 'missing' | 'tooLarge'> {
  let bytes = 0;
  let partial = false;
  const deadline = AbortSignal.timeout(SERVER_BUDGET.transcriptReadMs);
  const scanSignal = AbortSignal.any([signal, deadline]);
  try {
    for (const file of files) {
      const stamp = await captureTranscriptFile(file);
      for await (const { text, start, end } of transcriptLines(file, { stamp, signal: scanSignal, includeUnterminated: true, allowAppend: true })) {
        if (text === undefined) {
          let recovered = false;
          if (project) {
            const chunks = transcriptChunks(file, { stamp, signal: scanSignal, start, end, allowAppend: true });
            for await (const result of projectTranscript(chunks, project.schema, { includeUnterminated: true })) {
              if (!result.row) continue;
              if (project.ignore?.(result.row)) { recovered = true; continue; }
              if (!project.accept(result.row)) continue;
              bytes += result.bytes;
              if (bytes > TRACE_BUDGET.requestFileBytes) return 'tooLarge';
              line(result.row);
              recovered = true;
            }
          }
          partial ||= !recovered;
          continue;
        }
        if (!needles.some(needle => text.includes(needle))) continue;
        bytes += end - start;
        if (bytes > TRACE_BUDGET.requestFileBytes) return 'tooLarge';
        let value: unknown;
        try { value = JSON.parse(text); } catch { continue; }
        if (isRecord(value)) line(value);
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.aborted) return 'tooLarge';
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
  return partial ? 'partial' : 'read';
}

export const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
export const stringOf = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined;

/** The text of a message's content: a string, or the text parts of a block list (other parts named by type). */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content === undefined ? '' : JSON.stringify(content);
  return content.map((part) => {
    if (!isRecord(part)) return '';
    const text = stringOf(part.text);
    if (text !== undefined) return text;
    return `[${stringOf(part.type) ?? 'part'}]`;
  }).filter(Boolean).join('\n\n');
}
