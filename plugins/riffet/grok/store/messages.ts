import { basename } from 'node:path';
import { isImagePath, toolImageContent } from '@riffet/plugin-api/kit';
import { reasoningChannel, type ChatMessage, type ChatPart } from './proto.js';

/*
 * Grok Build's messages are the Cursor CLI's AI-SDK style JSON, so this is the Cursor plugin's message decoding and
 * tool describers, copied and trimmed (no live tap, steer carriers, task notifications, job logs or user image
 * attachments), with one change that matters: Grok records the tool result of Write, Shell and Task under
 * `providerOptions.cursor.highLevelToolCallResult.outputDigest` where Cursor has `output` (Read keeps `output`).
 */

const TEXT_LIMIT = 24 * 1024;
const FILE_LIMIT = 256 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown) => (typeof value === 'string' ? value : undefined);
const clip = (text: string, limit = TEXT_LIMIT) => (text.length > limit ? `${text.slice(0, limit)}\n… 已截断 ${text.length - limit} 个字符` : text);
const base = (path: string | undefined) => (path ? basename(path) : '');
const toolPath = (input: Record<string, unknown>) => str(input.path) ?? str(input.target_file) ?? str(input.file_path);

export interface MappedEvent {
  type: string;
  createdAt: string;
  data: Record<string, unknown>;
  /** Set on the row of a prompt a person sent: what opens a turn. */
  prompt?: { requestId?: string };
}

/* ---------------------------------------------------------------- user prompts */

const STANDING_MEMBER_TAG = /^\s*<riffet-member>[\s\S]*?<\/riffet-member>\s*/;
const SYSTEM_NOTIFICATION = /^\s*(?:<timestamp>[\s\S]*?<\/timestamp>\s*)?<system_notification[\s>]/i;

const textsOf = (message: ChatMessage): string[] => (typeof message.content === 'string'
  ? [message.content]
  : message.content.flatMap((part) => (part.type === 'text' && typeof part.text === 'string' ? [part.text] : [])));

export const requestIdOf = (message: ChatMessage): string | undefined => str(message.providerOptions?.cursor?.requestId);

/**
 * Extract the prompt inside the outermost `<user_query>` wrapper. The prompt may quote the closing
 * tag (markup discussion or a reproduction), so a non-greedy first-close match would truncate it;
 * take from the first opening tag to the LAST closing tag and drop only the wire newline each side.
 */
function userQueryBody(text: string): string | undefined {
  const open = /<user_query>/.exec(text);
  if (!open) return undefined;
  const bodyStart = open.index + open[0].length;
  const closing = /<\/user_query>/g;
  closing.lastIndex = bodyStart;
  let lastClose: RegExpExecArray | undefined;
  let match: RegExpExecArray | null;
  while ((match = closing.exec(text))) lastClose = match;
  if (!lastClose) return undefined;
  let body = text.slice(bodyStart, lastClose.index);
  if (body.startsWith('\n')) body = body.slice(1);
  if (body.endsWith('\n')) body = body.slice(0, -1);
  return body;
}

/**
 * The text of a prompt a person sent. Context the CLI injects (`<user_info>`, reminders) and the CLI's own messages
 * to the agent ("Your previous response was interrupted. Continue...", task notifications) are not prompts.
 */
export function userQuery(message: ChatMessage): { text: string } | undefined {
  if (message.role !== 'user') return undefined;
  const texts = textsOf(message);
  if (texts.some((text) => SYSTEM_NOTIFICATION.test(text))) return undefined;
  for (const text of texts) {
    const query = userQueryBody(text);
    if (query !== undefined) return { text: query.replace(STANDING_MEMBER_TAG, '') };
  }
  if (!requestIdOf(message)) return undefined;
  const plain = texts.map((text) => text.replace(STANDING_MEMBER_TAG, '').trim()).filter((text) => text && !text.startsWith('<')).join('\n\n');
  return plain ? { text: plain } : undefined;
}

/* ---------------------------------------------------------------- tool calls */

function readLineRange(offset: unknown, limit: unknown): string | undefined {
  if (typeof offset === 'number' && Number.isFinite(offset)) {
    const start = Math.max(1, Math.trunc(offset));
    if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
      const count = Math.trunc(limit);
      return count === 1 ? `line ${start}` : `lines ${start}-${start + count - 1}`;
    }
    return `line ${start}`;
  }
  if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
    const count = Math.trunc(limit);
    return count === 1 ? 'line 1' : `lines 1-${count}`;
  }
  return undefined;
}

/** Tool call -> the `tool_call` fields the shared timeline already renders. */
export function describeToolCall(toolName: string, args: unknown): Record<string, unknown> {
  const input = isRecord(args) ? args : {};
  const path = toolPath(input);
  const location = path ? [{ path, ...(typeof input.offset === 'number' && input.offset > 0 ? { line: input.offset } : {}) }] : [];
  switch (toolName) {
    case 'Shell':
      return { kind: 'execute', title: str(input.command) ?? 'Shell', rawInput: { command: str(input.command) ?? '', ...(str(input.working_directory) ? { cwd: input.working_directory } : {}) } };
    case 'Read': case 'ReadFile': {
      const range = readLineRange(input.offset, input.limit);
      return { kind: 'read', title: ['Read', base(path), range].filter(Boolean).join(' ').trim(), locations: location, rawInput: input };
    }
    case 'StrReplace': case 'Edit': case 'MultiEdit':
      return {
        kind: 'edit', title: `Edit ${base(path)}`.trim(), locations: location, rawInput: { path },
        ...(typeof input.old_string === 'string' || typeof input.new_string === 'string'
          ? { content: [{ type: 'diff', path, oldText: clip(str(input.old_string) ?? '', FILE_LIMIT), newText: clip(str(input.new_string) ?? '', FILE_LIMIT) }] } : {}),
      };
    case 'Write':
      return { kind: 'edit', title: `Write ${base(path)}`.trim(), locations: location, rawInput: { path }, ...(typeof input.contents === 'string' ? { content: [{ type: 'diff', path, oldText: '', newText: clip(input.contents, FILE_LIMIT) }] } : {}) };
    case 'Delete':
      return { kind: 'delete', title: `Delete ${base(path)}`.trim(), locations: location, rawInput: input };
    case 'Grep': case 'rg':
      return { kind: 'search', title: `grep ${str(input.pattern) ?? ''}`.trim(), ...(path ? { locations: [{ path }] } : {}), rawInput: input };
    case 'Glob': {
      const directory = str(input.target_directory) ?? path;
      return { kind: 'search', title: `glob ${str(input.glob_pattern) ?? ''}`.trim(), ...(directory ? { locations: [{ path: directory }] } : {}), rawInput: input };
    }
    case 'SemanticSearch': case 'codebase_search':
      return { kind: 'search', title: str(input.query) ?? 'Search', rawInput: input };
    case 'CreatePlan': {
      const text = [str(input.overview), str(input.plan)].filter(Boolean).join('\n\n');
      return {
        kind: 'plan', title: str(input.name) ? `Plan · ${str(input.name)}` : 'Proposed plan', rawInput: input,
        ...(text ? { content: [{ type: 'markdown', text: clip(text, FILE_LIMIT) }] } : {}),
      };
    }
    case 'WebFetch':
      return { kind: 'fetch', title: str(input.url) ?? 'Fetch', rawInput: input };
    case 'WebSearch':
      return { kind: 'fetch', title: str(input.search_term) ?? str(input.query) ?? 'Web search', rawInput: input };
    case 'Task': case 'Subagent':
      return { kind: 'agent', title: str(input.description) ?? 'Subagent', rawInput: input, subagent: { type: str(input.subagent_type), description: str(input.description), prompt: clip(str(input.prompt) ?? '', 8 * 1024), model: str(input.model), background: input.run_in_background === true } };
    case 'AskQuestion':
      return { kind: 'question', title: str(input.title) ?? '提问', rawInput: input };
    case 'SwitchMode':
      return { kind: 'switch_mode', title: `切换到 ${str(input.target_mode_id) ?? '模式'}`, rawInput: input };
    default:
      return { kind: 'other', title: toolName, rawInput: input };
  }
}

/* ---------------------------------------------------------------- tool results */

/**
 * The structured result of a tool call. Grok writes `outputDigest` for Write, Shell and Task and `output` for Read,
 * so both are read. `spawnError` (a tool the user interrupted: `{error: "Aborted"}`) counts as a failure.
 */
function highLevel(message: ChatMessage): { output?: Record<string, unknown>; isError: boolean } {
  const result = message.providerOptions?.cursor?.highLevelToolCallResult;
  if (!isRecord(result)) return { isError: false };
  const output = isRecord(result.output) ? result.output : isRecord(result.outputDigest) ? result.outputDigest : undefined;
  return { ...(output ? { output } : {}), isError: result.isError === true };
}

const textContent = (text: string) => [{ type: 'content', content: { type: 'text', text: clip(text) } }];

function resultText(result: unknown): string {
  if (typeof result === 'string') return result;
  if (result === undefined || result === null) return '';
  try { return JSON.stringify(result, null, 2); } catch { return String(result); }
}

/** Drops the unchanged lines around an edit, keeping the context lines a diff view shows. */
export function trimDiff(before: string, after: string, context = 3): { oldText: string; newText: string; lineOffset?: number; trailingLines?: number } {
  if (!before) return { oldText: before, newText: after };
  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let suffix = 0;
  while (suffix < a.length - start && suffix < b.length - start && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
  const lineOffset = Math.max(0, start - context);
  const trailingLines = Math.max(0, suffix - context);
  if (!lineOffset && !trailingLines) return { oldText: before, newText: after };
  return {
    oldText: a.slice(lineOffset, a.length - trailingLines).join('\n'),
    newText: b.slice(lineOffset, b.length - trailingLines).join('\n'),
    ...(lineOffset ? { lineOffset } : {}),
    ...(trailingLines ? { trailingLines } : {}),
  };
}

/** Hunks of a unified diff, for a file too large to ship whole. */
function parseUnifiedDiffBlocks(diff: string, path: string, status: 'created' | 'modified'): Array<Record<string, unknown>> {
  const hunks: Array<{ oldLines: string[]; newLines: string[]; offset: number; newOffset: number }> = [];
  let hunk: (typeof hunks)[number] | undefined;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('@@')) {
      const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      oldLeft = header ? Number(header[2] ?? 1) : 0;
      newLeft = header ? Number(header[4] ?? 1) : 0;
      const offset = header ? Math.max(0, Number(header[1]) - (oldLeft ? 1 : 0)) : 0;
      const newOffset = header ? Math.max(0, Number(header[3]) - (newLeft ? 1 : 0)) : 0;
      hunks.push(hunk = { oldLines: [], newLines: [], offset, newOffset });
      continue;
    }
    const inBody = oldLeft > 0 || newLeft > 0;
    if (line.startsWith('\\') || (!inBody && (line.startsWith('+++') || line.startsWith('---')))) continue;
    const marker = inBody && line === '' ? ' ' : line[0];
    if (marker !== '+' && marker !== '-' && marker !== ' ') continue;
    if (!hunk) hunks.push(hunk = { oldLines: [], newLines: [], offset: 0, newOffset: 0 });
    const text = line.slice(1);
    if (marker !== '+') { hunk.oldLines.push(text); oldLeft -= 1; }
    if (marker !== '-') { hunk.newLines.push(text); newLeft -= 1; }
  }
  return hunks
    .filter(({ oldLines, newLines }) => oldLines.length || newLines.length)
    .map(({ oldLines, newLines, offset, newOffset }) => ({
      type: 'diff', path,
      oldText: clip(oldLines.join('\n'), FILE_LIMIT), newText: clip(newLines.join('\n'), FILE_LIMIT),
      status, created: status === 'created',
      ...(offset ? { lineOffset: offset } : {}),
      ...(newOffset !== offset ? { newLineOffset: newOffset } : {}),
    }));
}

/** Answers the CLI stores as question ids plus option ids, resolved against the question that was asked. */
function questionAnswerContent(input: Record<string, unknown>, success: Record<string, unknown>): Record<string, unknown>[] | undefined {
  if (!Array.isArray(input.questions) || !Array.isArray(success.answers)) return undefined;
  const questions = input.questions;
  const answers = success.answers;
  if (!questions.length || !answers.length) return undefined;
  const questionsById = new Map<string, { prompt: string; options: Map<string, string> }>();
  for (const raw of questions) {
    if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.prompt !== 'string' || !Array.isArray(raw.options) || questionsById.has(raw.id)) return undefined;
    const options = new Map<string, string>();
    for (const option of raw.options) {
      if (!isRecord(option) || typeof option.id !== 'string' || typeof option.label !== 'string' || options.has(option.id)) return undefined;
      options.set(option.id, option.label);
    }
    questionsById.set(raw.id, { prompt: raw.prompt, options });
  }
  const answersByQuestion = new Map<string, string[]>();
  for (const raw of answers) {
    if (!isRecord(raw) || typeof raw.questionId !== 'string' || !Array.isArray(raw.selectedOptionIds) || answersByQuestion.has(raw.questionId)) return undefined;
    const question = questionsById.get(raw.questionId);
    if (!question || raw.selectedOptionIds.some((id: unknown) => typeof id !== 'string' || !question.options.has(id))) return undefined;
    const labels = (raw.selectedOptionIds as string[]).map((id) => question.options.get(id)!);
    if (raw.freeformText !== undefined && typeof raw.freeformText !== 'string') return undefined;
    const freeform = typeof raw.freeformText === 'string' ? raw.freeformText.trim() : '';
    if (freeform) labels.push(freeform);
    answersByQuestion.set(raw.questionId, labels);
  }
  return questions.map((raw) => {
    const question = raw as Record<string, unknown>;
    return { type: 'question_answer', question: question.prompt as string, answers: answersByQuestion.get(question.id as string) ?? [] };
  });
}

/** What a result reads of its call. */
export interface PendingCall { toolName: string; args?: unknown }

type ToolResultPart = { toolName: string; result?: unknown; content?: unknown };

export function describeToolResult(part: ToolResultPart, message: ChatMessage, call?: PendingCall): Record<string, unknown> {
  const described = describeToolOutcome(part, message, call);
  if (described.status === 'failed') return described;
  const inline = (Array.isArray(part.content) ? part.content : []).filter((block): block is Record<string, unknown> => isRecord(block) && block.type === 'image' && typeof block.data === 'string');
  if (!inline.length) return described;
  const { output } = highLevel(message);
  const success = isRecord(output?.success) ? output.success : undefined;
  const input = isRecord(call?.args) ? call.args : {};
  const sourcePath = [success?.path, input.path, input.target_file].find(isImagePath);
  const images = inline.slice(0, 4).map((block, index) => toolImageContent({
    ...(index === 0 && sourcePath ? { path: sourcePath } : {}),
    data: block.data as string,
    ...(str(block.mimeType) ?? str(block.mediaType) ? { mimeType: str(block.mimeType) ?? str(block.mediaType) } : {}),
  }, { unbounded: false, capture: true }));
  return { ...described, content: [...(Array.isArray(described.content) ? described.content : []), ...images] };
}

function describeToolOutcome(part: ToolResultPart, message: ChatMessage, call?: PendingCall): Record<string, unknown> {
  const { output, isError } = highLevel(message);
  const success = isRecord(output?.success) ? output.success : undefined;
  const failure = isRecord(output?.failure) ? output.failure : isRecord(output?.error) ? output.error : isRecord(output?.spawnError) ? output.spawnError : undefined;
  const status = isError || failure ? 'failed' : 'completed';
  const name = call?.toolName ?? part.toolName;
  const input = isRecord(call?.args) ? call.args : {};
  const detail = success ?? failure;
  switch (name) {
    case 'Shell': {
      const raw = resultText(part.result);
      const out = str(detail?.interleavedOutput) ?? [str(detail?.stdout), str(detail?.stderr)].filter(Boolean).join('\n');
      const exitCode = typeof failure?.exitCode === 'number' ? failure.exitCode : undefined;
      const exit = exitCode !== undefined ? `\n[exit ${exitCode}]` : '';
      // An interrupted command has no output of its own: what the CLI said (`Aborted`) is the reader's only clue.
      const text = detail && !isRecord(output?.spawnError) ? out : raw || str(failure?.error) || '';
      const runningMs = typeof success?.localExecutionTimeMs === 'number' ? success.localExecutionTimeMs : undefined;
      return {
        status,
        jobResult: {
          status: status === 'failed' ? 'failed' : 'succeeded',
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(typeof runningMs === 'number' && Number.isFinite(runningMs) && runningMs > 0 ? { runningMs } : {}),
        },
        ...(text.trim() || exit ? { content: textContent(`${text.replace(/\n+$/, '')}${exit}`) } : {}),
      };
    }
    case 'StrReplace': case 'Edit': case 'MultiEdit': case 'Write': {
      const before = str(success?.beforeFullFileContent);
      const after = str(success?.afterFullFileContent);
      const path = str(success?.path) ?? toolPath(input);
      const changeStatus = before === undefined ? 'created' : 'modified';
      if (after !== undefined && after.length <= FILE_LIMIT && (before ?? '').length <= FILE_LIMIT) {
        return { status, content: [{ type: 'diff', path, ...trimDiff(before ?? '', after), status: changeStatus, created: changeStatus === 'created' }] };
      }
      const diffString = str(success?.diffString);
      if (diffString && path) {
        const parsed = parseUnifiedDiffBlocks(diffString, path, changeStatus);
        return { status, content: parsed.length ? parsed : textContent(diffString) };
      }
      return { status, ...(status === 'failed' ? { content: textContent(resultText(part.result)) } : {}) };
    }
    case 'Delete': {
      const path = str(success?.path) ?? toolPath(input);
      if (status !== 'failed' && path) {
        return { status, content: [{ type: 'diff', path, oldText: clip(str(success?.beforeFullFileContent) ?? '', FILE_LIMIT), newText: '', status: 'deleted', created: false }] };
      }
      return { status, ...(status === 'failed' ? { content: textContent(resultText(part.result)) } : {}) };
    }
    case 'Read': case 'ReadFile':
      return { status, ...(status === 'failed' ? { content: textContent(resultText(part.result)) } : {}) };
    case 'Task': case 'Subagent': {
      const agentId = str(success?.agentId);
      const duration = Number(success?.durationMs);
      return {
        status, content: textContent(resultText(part.result).replace(/^This is the output of the subagent:\s*/, '')),
        subagentResult: { ...(agentId ? { agentId } : {}), ...(Number.isFinite(duration) ? { durationMs: duration } : {}), background: success?.isBackground === true },
      };
    }
    case 'AskQuestion': {
      const answers = status === 'completed' && success ? questionAnswerContent(input, success) : undefined;
      return { status, content: answers ?? textContent(resultText(part.result)) };
    }
    default:
      return { status, content: textContent(resultText(part.result)) };
  }
}

/* ---------------------------------------------------------------- the mapper */

interface Todo { id: string; content: string; status: string }

function todoEntries(input: Record<string, unknown>, current: Map<string, Todo>): Record<string, unknown>[] | undefined {
  if (!Array.isArray(input.todos)) return undefined;
  if (input.merge !== true) current.clear();
  for (const raw of input.todos) {
    if (!isRecord(raw)) continue;
    const id = str(raw.id) ?? String(current.size);
    const previous = current.get(id);
    current.set(id, { id, content: str(raw.content) ?? previous?.content ?? id, status: str(raw.status) ?? previous?.status ?? 'pending' });
  }
  return [...current.values()].map((todo) => ({ ...todo }));
}

/** Calls still waiting for a result past this many have lost it (an interrupted step); the oldest go. */
const PENDING_CALL_LIMIT = 256;

/** The few arguments a result reads of its call; a `Write` call's file is not among them. */
function pendingCall(toolName: string, args: unknown): PendingCall {
  const input = isRecord(args) ? args : {};
  const kept = Object.fromEntries(['questions', 'path', 'target_file'].filter((key) => input[key] !== undefined).map((key) => [key, input[key]]));
  return { toolName, ...(Object.keys(kept).length ? { args: kept } : {}) };
}

/** What a {@link MessageMapper} carries from one message to the next, as plain data. */
export interface MessageMapperState {
  /** Whether the last message mapped leaves the model owing another step. */
  awaitingReply: boolean;
  calls: Array<[string, PendingCall]>;
  todos: Todo[];
}

/**
 * Maps stored messages one at a time to the events the timeline renders; feeding them one by one gives what a full
 * rebuild gives, so a growing transcript is appended to rather than redone.
 */
export class MessageMapper {
  awaitingReply = false;
  private readonly calls = new Map<string, PendingCall>();
  private readonly todos = new Map<string, Todo>();

  static restore(state: MessageMapperState | undefined): MessageMapper {
    const mapper = new MessageMapper();
    if (!state) return mapper;
    mapper.awaitingReply = state.awaitingReply;
    for (const [id, call] of state.calls) mapper.calls.set(id, call);
    for (const todo of state.todos) mapper.todos.set(todo.id, { ...todo });
    return mapper;
  }

  state(): MessageMapperState {
    return { awaitingReply: this.awaitingReply, calls: [...this.calls], todos: [...this.todos.values()].map((todo) => ({ ...todo })) };
  }

  /** A copy to map a provisional message with, leaving this mapper as it was. */
  fork(): MessageMapper { return MessageMapper.restore(this.state()); }

  /** Whether `message` is a prompt a person sent, and under which request. */
  static prompt(message: ChatMessage): { requestId?: string; text: string } | undefined {
    const query = userQuery(message);
    if (!query) return undefined;
    const requestId = requestIdOf(message);
    return { ...(requestId ? { requestId } : {}), text: query.text };
  }

  map(message: ChatMessage, at: string): MappedEvent[] {
    if (message.role === 'system') return [];
    if (message.role !== 'assistant') this.awaitingReply = true;
    if (message.role === 'user') {
      const prompt = MessageMapper.prompt(message);
      if (!prompt) return [];
      return [{ type: 'user_message_chunk', createdAt: at, prompt: { ...(prompt.requestId ? { requestId: prompt.requestId } : {}) }, data: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: prompt.text } } }];
    }
    const parts: ChatPart[] = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
    // The CLI shows its narration summary instead of raw reasoning, so a message that narrates drops its thinking parts.
    const narrates = parts.some((part) => part.type === 'reasoning' && reasoningChannel(part.signature) === 'narration');
    if (message.role === 'assistant') this.awaitingReply = parts.some((part) => part.type === 'tool-call');
    const events: MappedEvent[] = [];
    for (const part of parts) {
      if (part.type === 'text' && typeof part.text === 'string' && message.role === 'assistant') {
        if (part.text.trim()) events.push({ type: 'agent_message_chunk', createdAt: at, data: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: clip(part.text) } } });
      } else if (part.type === 'reasoning' && typeof part.text === 'string') {
        const channel = reasoningChannel(part.signature) === 'narration' ? 'narration' : 'thinking';
        if (channel === 'thinking' && narrates) continue;
        if (part.text.trim()) events.push({ type: 'agent_thought_chunk', createdAt: at, data: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: clip(part.text) }, channel } });
      } else if (part.type === 'tool-call' && typeof part.toolCallId === 'string' && typeof part.toolName === 'string') {
        this.calls.delete(part.toolCallId);
        this.calls.set(part.toolCallId, pendingCall(part.toolName, part.args));
        if (this.calls.size > PENDING_CALL_LIMIT) this.calls.delete(this.calls.keys().next().value!);
        const input = isRecord(part.args) ? part.args : {};
        if (part.toolName === 'TodoWrite') {
          const entries = todoEntries(input, this.todos);
          if (entries) events.push({ type: 'plan', createdAt: at, data: { sessionUpdate: 'plan', entries } });
          continue;
        }
        if (part.toolName === 'CreatePlan') {
          const entries = todoEntries(input, this.todos);
          if (entries) events.push({ type: 'plan', createdAt: at, data: { sessionUpdate: 'plan', entries } });
        }
        events.push({ type: 'tool_call', createdAt: at, data: { sessionUpdate: 'tool_call', toolCallId: part.toolCallId, toolName: part.toolName, status: 'in_progress', ...describeToolCall(part.toolName, part.args) } });
      } else if (part.type === 'tool-result' && typeof part.toolCallId === 'string') {
        const call = this.calls.get(part.toolCallId);
        if (call?.toolName === 'TodoWrite') { this.calls.delete(part.toolCallId); continue; }
        const described = describeToolResult({ toolName: str(part.toolName) ?? call?.toolName ?? 'tool', result: part.result, content: part.experimental_content }, message, call);
        events.push({ type: 'tool_call_update', createdAt: at, data: { sessionUpdate: 'tool_call_update', toolCallId: part.toolCallId, ...(!call ? { contextMissing: true } : {}), ...described } });
        this.calls.delete(part.toolCallId);
      }
    }
    return events;
  }
}
