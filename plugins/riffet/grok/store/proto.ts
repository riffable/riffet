import type { NativeContext } from '@contracts';

/*
 * The message layer of a Grok Build session is the Cursor CLI's: a root blob is a protobuf whose field 1 lists
 * message blob ids in order, field 4 holds the assistant step still in progress (inline JSON) and field 5 the
 * `/context` breakdown. Copied from the Cursor plugin and maintained here (docs/GROK.md §7).
 */

export type Field = [number, number | Uint8Array];

function varint(buffer: Uint8Array, start: number): [number, number] {
  let result = 0;
  let shift = 0;
  let position = start;
  for (;;) {
    if (position >= buffer.length) throw new Error('truncated varint');
    const byte = buffer[position++]!;
    result += (byte & 0x7f) * 2 ** shift;
    if (!(byte & 0x80)) return [result, position];
    shift += 7;
    if (shift > 63) throw new Error('varint overflow');
  }
}

export function protoFields(buffer: Uint8Array): Field[] {
  const fields: Field[] = [];
  let position = 0;
  while (position < buffer.length) {
    const [key, next] = varint(buffer, position);
    position = next;
    const number = Math.floor(key / 8);
    const wire = key & 7;
    if (wire === 0) { const [value, after] = varint(buffer, position); fields.push([number, value]); position = after; }
    else if (wire === 2) {
      const [length, after] = varint(buffer, position);
      if (after + length > buffer.length) throw new Error('truncated field');
      fields.push([number, buffer.subarray(after, after + length)]);
      position = after + length;
    } else if (wire === 1) position += 8;
    else if (wire === 5) position += 4;
    else throw new Error(`unsupported wire type ${wire}`);
  }
  return fields;
}

export const bytesOf = (fields: Field[], number: number): Uint8Array[] => fields.filter(([n, v]) => n === number && v instanceof Uint8Array).map(([, v]) => v as Uint8Array);
export const numberOf = (fields: Field[], number: number): number | undefined => { const hit = fields.find(([n, v]) => n === number && typeof v === 'number'); return hit ? hit[1] as number : undefined; };

/** The channel in a reasoning part's signature header: `thinking` is the model's own reasoning, `narration` the short summary shown instead. */
export function reasoningChannel(signature: unknown): string | undefined {
  if (typeof signature !== 'string' || !signature) return undefined;
  try {
    const envelope = bytesOf(protoFields(Buffer.from(signature, 'base64')), 2)[0];
    const header = envelope && bytesOf(protoFields(envelope), 1)[0];
    const channel = header && bytesOf(protoFields(header), 8)[0];
    return channel ? Buffer.from(channel).toString('utf8') : undefined;
  } catch { return undefined; }
}

function decodeContext(buffer: Uint8Array): NativeContext | undefined {
  // Root field 5 is `ConversationTokenDetails`: f1 = used_tokens, f2 = max_tokens, f3 = snapshot (f1 total, f2 max, f3 categories[]).
  // The outer values lead; an inner snapshot that disagrees with them is left out rather than mixed in.
  const fields = protoFields(buffer);
  const used = numberOf(fields, 1);
  const size = numberOf(fields, 2);
  if (!used || !size) return undefined;
  const detail = bytesOf(fields, 3)[0];
  if (!detail) return { used, size, breakdown: [] };
  const inner = protoFields(detail);
  const innerUsed = numberOf(inner, 1);
  const innerSize = numberOf(inner, 2);
  if ((innerUsed !== undefined && innerUsed !== used) || (innerSize !== undefined && innerSize !== size)) return { used, size, breakdown: [] };
  const text = (value: Uint8Array | undefined) => (value ? Buffer.from(value).toString('utf8') : '');
  const breakdown = bytesOf(inner, 3).map((entry) => {
    const item = protoFields(entry);
    return { id: text(bytesOf(item, 1)[0]), label: text(bytesOf(item, 2)[0]), tokens: numberOf(item, 3) ?? 0 };
  }).filter((item) => item.id);
  return { used, size, breakdown };
}

/** A message as the CLI stores it: one JSON object, the same shape in a blob or inline in a root. */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool' | string;
  content: string | ChatPart[];
  providerOptions?: { cursor?: Record<string, unknown> };
}

export type ChatPart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string; signature?: unknown }
  | { type: 'tool-call'; toolCallId: string; toolName: string; args?: unknown }
  | { type: 'tool-result'; toolCallId: string; toolName: string; result?: unknown; experimental_content?: unknown }
  | { type: string; [key: string]: unknown };

export function parseMessage(data: Uint8Array | undefined): ChatMessage | undefined {
  if (!data || data[0] !== 0x7b) return undefined;
  try {
    const value = JSON.parse(Buffer.from(data).toString('utf8')) as ChatMessage;
    return typeof value.role === 'string' && (typeof value.content === 'string' || Array.isArray(value.content)) ? value : undefined;
  } catch { return undefined; }
}

export interface DecodedRoot {
  messageIds: string[];
  context?: NativeContext;
  /** The assistant step in progress: its text and the tool calls it waits on. It becomes a message blob once they return. */
  pending?: ChatMessage;
}

export function decodeRoot(buffer: Uint8Array): DecodedRoot {
  const fields = protoFields(buffer);
  const pendingMessage = parseMessage(bytesOf(fields, 4)[0]);
  const pending = pendingMessage?.role === 'assistant' ? pendingMessage : undefined;
  const messageIds = bytesOf(fields, 1).filter((value) => value.length === 32).map((value) => Buffer.from(value).toString('hex'));
  let context: NativeContext | undefined;
  const raw = bytesOf(fields, 5)[0];
  if (raw) { try { context = decodeContext(raw); } catch { context = undefined; } }
  return { messageIds, ...(context ? { context } : {}), ...(pending ? { pending } : {}) };
}
