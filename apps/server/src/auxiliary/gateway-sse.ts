import type { ChatStreamRequest, ChatStreamResult, GatewayProtocol } from './gateway.js';

export type Delta = (kind: 'text' | 'reasoning', text: unknown) => void;

export const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export const count = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

export function setStopReason(result: ChatStreamResult, reason: string): void {
  Object.defineProperty(result, 'stopReason', {
    value: reason,
    writable: true,
    configurable: true,
    enumerable: false,
  });
}

export function textOf(protocol: GatewayProtocol, body: unknown): string | undefined {
  const value = body as Record<string, unknown> | undefined;
  if (protocol === 'anthropic') {
    const blocks = Array.isArray(value?.content) ? value.content as Array<Record<string, unknown>> : [];
    return blocks.filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text as string).join('');
  }
  if (protocol === 'chat') {
    const message = (Array.isArray(value?.choices) ? value.choices[0] as Record<string, unknown> : undefined)?.message as Record<string, unknown> | undefined;
    const content = message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map(part => typeof part?.text === 'string' ? part.text : '').join('');
    return undefined;
  }
  if (typeof value?.output_text === 'string') return value.output_text;
  const output = Array.isArray(value?.output) ? value.output as Array<Record<string, unknown>> : [];
  return output.flatMap(item => Array.isArray(item.content) ? item.content as Array<Record<string, unknown>> : [])
    .filter(part => part.type === 'output_text' && typeof part.text === 'string').map(part => part.text as string).join('');
}

export function extractCompletionUsage(protocol: GatewayProtocol, body: unknown): {
  inputTokens?: number; outputTokens?: number; reasoningTokens?: number; reasoningChars: number;
} {
  const value = record(body);
  const usage = record(value?.usage);
  if (protocol === 'anthropic') {
    const blocks = Array.isArray(value?.content) ? value.content as Array<Record<string, unknown>> : [];
    const reasoningChars = blocks
      .filter(block => block.type === 'thinking' && typeof block.thinking === 'string')
      .reduce((sum, block) => sum + String(block.thinking).length, 0);
    return {
      ...(count(usage?.input_tokens) !== undefined ? { inputTokens: count(usage?.input_tokens)! } : {}),
      ...(count(usage?.output_tokens) !== undefined ? { outputTokens: count(usage?.output_tokens)! } : {}),
      reasoningChars,
    };
  }
  if (protocol === 'chat') {
    const message = record((Array.isArray(value?.choices) ? value.choices[0] : undefined))?.message;
    const msg = record(message);
    const reasoning = typeof msg?.reasoning_content === 'string' ? msg.reasoning_content : typeof msg?.reasoning === 'string' ? msg.reasoning : '';
    const details = record(usage?.completion_tokens_details);
    const reasoningTokens = count(details?.reasoning_tokens);
    return {
      ...(count(usage?.prompt_tokens) !== undefined ? { inputTokens: count(usage?.prompt_tokens)! } : {}),
      ...(count(usage?.completion_tokens) !== undefined ? { outputTokens: count(usage?.completion_tokens)! } : {}),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      reasoningChars: reasoning.length,
    };
  }
  const output = Array.isArray(value?.output) ? value.output as Array<Record<string, unknown>> : [];
  let reasoningChars = 0;
  for (const item of output) {
    if (item?.type !== 'reasoning') continue;
    const summary = Array.isArray(item.summary) ? item.summary : [];
    for (const part of summary) {
      const text = record(part)?.text;
      if (typeof text === 'string') reasoningChars += text.length;
    }
  }
  const details = record(usage?.output_tokens_details);
  const reasoningTokens = count(details?.reasoning_tokens);
  return {
    ...(count(usage?.input_tokens) !== undefined ? { inputTokens: count(usage?.input_tokens)! } : {}),
    ...(count(usage?.output_tokens) !== undefined ? { outputTokens: count(usage?.output_tokens)! } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    reasoningChars,
  };
}

/** The non-streaming form of a chat request, read into the same result a stream fills. */
export async function wholeAnswer(
  request: ChatStreamRequest,
  url: URL,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  signal: AbortSignal,
  result: ChatStreamResult,
  delta: Delta,
  modelRequest: (url: URL, init: RequestInit, fetchImpl?: typeof fetch) => Promise<Response>,
): Promise<ChatStreamResult> {
  const response = await modelRequest(url, { method: 'POST', headers: { ...headers, accept: 'application/json' }, body: JSON.stringify(body), signal }, request.fetchImpl);
  if (!response.ok) {
    const reason = errorOf(await response.text().catch(() => ''));
    throw new Error(`model returned HTTP ${response.status}${reason ? `: ${reason}` : ''}`);
  }
  const answer = record(await response.json() as unknown);
  if (typeof answer?.model === 'string') result.model = answer.model;
  const usage = record(answer?.usage);
  result.inputTokens = count(usage?.input_tokens);
  result.outputTokens = count(usage?.output_tokens);
  const cacheRead = count(usage?.cache_read_input_tokens) ?? count(record(usage?.input_tokens_details)?.cached_tokens);
  if (cacheRead !== undefined) result.cacheReadTokens = cacheRead;
  const cacheWrite = count(usage?.cache_creation_input_tokens);
  if (cacheWrite !== undefined) result.cacheWriteTokens = cacheWrite;
  if (request.protocol === 'anthropic') {
    if (typeof answer?.stop_reason === 'string' && answer.stop_reason) setStopReason(result, answer.stop_reason);
    for (const block of Array.isArray(answer?.content) ? answer.content : []) {
      const part = record(block);
      if (part?.type === 'thinking') delta('reasoning', part.thinking);
      else if (part?.type === 'text') {
        // An answer that searched is several text blocks, between the tool's own blocks.
        if (result.text && !result.text.endsWith('\n')) delta('text', '\n\n');
        delta('text', part.text);
      }
    }
  } else {
    if (typeof answer?.status === 'string' && answer.status) setStopReason(result, answer.status);
    for (const item of Array.isArray(answer?.output) ? answer.output : []) {
      const entry = record(item);
      if (entry?.type === 'reasoning') for (const part of Array.isArray(entry.summary) ? entry.summary : []) delta('reasoning', record(part)?.text);
      if (entry?.type === 'message') for (const part of Array.isArray(entry.content) ? entry.content : []) delta('text', record(part)?.text);
    }
  }
  result.cutOff = cutOff(request.protocol, answer);
  return result;
}

export function readAnthropic(type: string | undefined, value: Record<string, unknown>, result: ChatStreamResult, delta: Delta): void {
  if (type === 'message_start') {
    const message = record(value.message);
    if (typeof message?.model === 'string') result.model = message.model;
    const usage = record(message?.usage);
    result.inputTokens = count(usage?.input_tokens) ?? result.inputTokens;
    const cacheRead = count(usage?.cache_read_input_tokens);
    if (cacheRead !== undefined) result.cacheReadTokens = cacheRead;
    const cacheWrite = count(usage?.cache_creation_input_tokens);
    if (cacheWrite !== undefined) result.cacheWriteTokens = cacheWrite;
  } else if (type === 'content_block_start') {
    // An answer that searched arrives as several text blocks, between the tool's own blocks.
    if (record(value.content_block)?.type === 'text' && result.text && !result.text.endsWith('\n')) delta('text', '\n\n');
  } else if (type === 'content_block_delta') {
    const part = record(value.delta);
    if (part?.type === 'text_delta') delta('text', part.text);
    else if (part?.type === 'thinking_delta') delta('reasoning', part.thinking);
  } else if (type === 'message_delta') {
    const stopReason = record(value.delta)?.stop_reason;
    if (stopReason === 'max_tokens') result.cutOff = true;
    if (typeof stopReason === 'string' && stopReason) setStopReason(result, stopReason);
    const usage = record(value.usage);
    result.outputTokens = count(usage?.output_tokens) ?? result.outputTokens;
    const cacheRead = count(usage?.cache_read_input_tokens);
    if (cacheRead !== undefined) result.cacheReadTokens = cacheRead;
    const cacheWrite = count(usage?.cache_creation_input_tokens);
    if (cacheWrite !== undefined) result.cacheWriteTokens = cacheWrite;
  }
}

export function readChat(value: Record<string, unknown>, result: ChatStreamResult, delta: Delta): void {
  if (typeof value.model === 'string') result.model = value.model;
  const usage = record(value.usage);
  if (usage) {
    result.inputTokens = count(usage.prompt_tokens) ?? result.inputTokens;
    result.outputTokens = count(usage.completion_tokens) ?? result.outputTokens;
    result.reasoningTokens = count(record(usage.completion_tokens_details)?.reasoning_tokens) ?? result.reasoningTokens;
    const cacheRead = count(record(usage.prompt_tokens_details)?.cached_tokens) ?? count(usage.prompt_cache_hit_tokens);
    if (cacheRead !== undefined) result.cacheReadTokens = cacheRead;
  }
  const choice = record(Array.isArray(value.choices) ? value.choices[0] : undefined);
  const part = record(choice?.delta);
  // DeepSeek and the gateways copying it stream reasoning beside the answer.
  delta('reasoning', part?.reasoning_content ?? part?.reasoning);
  delta('text', part?.content);
  delta('text', part?.refusal);
  if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
    setStopReason(result, choice.finish_reason);
    if (choice.finish_reason === 'length') result.cutOff = true;
  }
}

export function readResponses(type: string | undefined, value: Record<string, unknown>, result: ChatStreamResult, delta: Delta): void {
  if (type === 'response.output_text.delta' || type === 'response.refusal.delta') delta('text', value.delta);
  else if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') delta('reasoning', value.delta);
  else if (type === 'response.completed' || type === 'response.incomplete') {
    const response = record(value.response);
    if (typeof response?.model === 'string') result.model = response.model;
    const usage = record(response?.usage);
    result.inputTokens = count(usage?.input_tokens) ?? result.inputTokens;
    result.outputTokens = count(usage?.output_tokens) ?? result.outputTokens;
    result.reasoningTokens = count(record(usage?.output_tokens_details)?.reasoning_tokens) ?? result.reasoningTokens;
    const cacheRead = count(record(usage?.input_tokens_details)?.cached_tokens);
    if (cacheRead !== undefined) result.cacheReadTokens = cacheRead;
    const stopReason = typeof response?.status === 'string' && response.status
      ? response.status
      : (type === 'response.incomplete' ? 'incomplete' : 'completed');
    setStopReason(result, stopReason);
    if (type === 'response.incomplete') result.cutOff = true;
  } else if (type === 'response.failed') {
    const message = record(record(value.response)?.error)?.message;
    throw new Error(typeof message === 'string' && message ? message.slice(0, 200) : 'model stream failed');
  }
}

/** The events of a `text/event-stream` body; `touch` is called whenever bytes arrive. */
export async function* serverSentEvents(body: ReadableStream<Uint8Array>, touch: () => void): AsyncGenerator<{ event?: string; data: string }> {
  const decoder = new TextDecoder();
  let buffer = '';
  const parse = (block: string) => {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    return data.length ? { ...(event ? { event } : {}), data: data.join('\n') } : undefined;
  };
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      touch();
      buffer += decoder.decode(value, { stream: true });
      let end: RegExpExecArray | null;
      while ((end = /\r?\n\r?\n/.exec(buffer))) {
        const parsed = parse(buffer.slice(0, end.index));
        buffer = buffer.slice(end.index + end[0].length);
        if (parsed) yield parsed;
      }
    }
    const rest = parse(buffer + decoder.decode());
    if (rest) yield rest;
  } finally {
    // A reader that stops early (`[DONE]`, an error event) still lets the connection go.
    await reader.cancel().catch(() => undefined);
  }
}

/** The gateway's own words for a refusal, such as a context length exceeded, kept short. */
export function errorOf(text: string): string | undefined {
  try {
    const body = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
    const message = typeof body.error === 'string' ? body.error : body.error?.message ?? body.message;
    return typeof message === 'string' && message.trim() ? message.trim().slice(0, 200) : undefined;
  } catch { return undefined; }
}

export function cutOff(protocol: GatewayProtocol, body: unknown): boolean {
  const value = body as Record<string, unknown> | undefined;
  if (protocol === 'anthropic') return value?.stop_reason === 'max_tokens';
  if (protocol === 'chat') return (Array.isArray(value?.choices) ? value.choices[0] as Record<string, unknown> | undefined : undefined)?.finish_reason === 'length';
  return value?.status === 'incomplete';
}
