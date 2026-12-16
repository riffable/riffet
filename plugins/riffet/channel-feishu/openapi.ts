/*
 * The Feishu / Lark OpenAPI over plain `fetch`: tenant token (cached per app, refreshed early,
 * concurrent requests coalesced), one error class that sorts failures by code, and the handful of
 * endpoints the channel uses. Only the long connection itself goes through the SDK.
 */
import { CHANNEL_READ_BUDGET } from '@contracts';

export type FeishuDomain = 'feishu' | 'lark';

export const DOMAIN_BASE: Record<FeishuDomain, string> = {
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com',
};

export const feishuDomain = (value: string | undefined): FeishuDomain => value === 'lark' ? 'lark' : 'feishu';

const TOKEN_REFRESH_MARGIN_MS = 60_000;
/** Business codes meaning the tenant token is unusable; one fresh token and one retry. */
const TOKEN_INVALID_CODES = new Set([99991661, 99991663, 99991668, 99991671]);
const REQUEST_TIMEOUT_MS = 30_000;
/** A 30 MB file on a slow uplink; images (10 MB at most) use the plain request timeout. */
const UPLOAD_TIMEOUT_MS = 180_000;

/** The upload's `file_type`: the few the platform previews by type, everything else as a plain file. */
function fileType(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'pdf') return 'pdf';
  if (ext === 'doc' || ext === 'docx') return 'doc';
  if (ext === 'xls' || ext === 'xlsx') return 'xls';
  if (ext === 'ppt' || ext === 'pptx') return 'ppt';
  return 'stream';
}

const CARD_LIMIT_CODES = new Set([230099, 11310]);
const ELEMENT_LIMIT = /element exceeds the limit|element count over limit/i;
const TABLE_LIMIT = /table number over limit|table count over limit/i;
const BUILD_FAILURE = /errcode\s*:\s*200800|create universal card fail/i;
const BAD_IMAGE_KEY = /errcode\s*:\s*200570|invalid image keys?|image key .+ (?:is )?invalid/i;
const DETAIL_HINT = new RegExp([ELEMENT_LIMIT, TABLE_LIMIT, BUILD_FAILURE, BAD_IMAGE_KEY, /sensitive|audit/i].map(r => r.source).join('|'), 'i');

export class FeishuApiError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: number | undefined,
    readonly label: string,
    readonly msg: string,
    /** The most specific detail string found anywhere in the response; the outer `msg` often hides it. */
    readonly detail?: string,
  ) {
    super(`${label}: http=${httpStatus} code=${code ?? ''} msg=${msg}${detail ? `, detail=${detail}` : ''}`);
    this.name = 'FeishuApiError';
  }
  private text(): string { return `${this.msg} ${this.detail ?? ''}`; }
  /** 230028: the content was blocked by moderation; only this payload is refused. */
  isModeration(): boolean { return this.code === 230028; }
  isRateLimit(): boolean { return this.httpStatus === 429 || this.code === 230020; }
  isCardElementLimit(): boolean { return this.code !== undefined && CARD_LIMIT_CODES.has(this.code) && ELEMENT_LIMIT.test(this.text()); }
  isCardTableLimit(): boolean { return this.code !== undefined && CARD_LIMIT_CODES.has(this.code) && TABLE_LIMIT.test(this.text()); }
  /** 200800 is wrapped in 230099 like the limits, but is no size problem. 200621 is an invalid card icon/header token. */
  isCardBuildFailure(): boolean { return (this.code === 230099 && BUILD_FAILURE.test(this.text())) || this.code === 200621; }
  isInvalidImageKey(): boolean { return (this.code === 230099 || this.code === 200570) && BAD_IMAGE_KEY.test(this.text()); }
  /** Whether trying again later could work; a malformed payload never will. */
  isTransient(): boolean { return this.isRateLimit() || this.httpStatus >= 500 || this.httpStatus === 0; }
}

export interface FeishuApiOptions { appId: string; appSecret: string; domain: FeishuDomain }

interface TokenEntry { token: string; expiresAt: number }
// perf-rules: allow one tenant token per configured Feishu/Lark app (domain+appId, a fixed account set); an expired token is replaced in place on refresh
const tokens = new Map<string, TokenEntry>();
// perf-rules: allow in-flight token refreshes coalesced per app key; the entry is deleted in finally when the refresh settles
const refreshing = new Map<string, Promise<string>>();

function findDetail(value: unknown, depth = 0): string | undefined {
  if (value == null || depth > 6) return undefined;
  if (typeof value === 'string') return DETAIL_HINT.test(value) ? value : undefined;
  if (typeof value !== 'object') return undefined;
  for (const child of Object.values(value as Record<string, unknown>)) {
    const found = findDetail(child, depth + 1);
    if (found) return found;
  }
  return undefined;
}

export interface RequestOptions {
  query?: Record<string, string | undefined>;
  body?: unknown;
  /** A multipart body (uploads); takes the place of `body`. */
  form?: FormData;
  label?: string;
  timeoutMs?: number;
}

export interface FeishuApi {
  readonly appId: string;
  /** One call; resolves with the `data` object (empty when the response has none). */
  call(method: string, path: string, options?: RequestOptions): Promise<Record<string, unknown>>;
  /** The raw JSON response, for the few endpoints that answer outside `data` (bot info). */
  callRaw(method: string, path: string, options?: RequestOptions): Promise<Record<string, unknown>>;
  botInfo(): Promise<{ openId: string; name?: string; avatarUrl?: string }>;
  /** `uuid`: Feishu's idempotency key; the same one on a retry returns the first message instead of a duplicate. */
  sendCard(chatId: string, card: unknown, uuid?: string): Promise<string>;
  replyCard(messageId: string, card: unknown, inThread: boolean, uuid?: string): Promise<string>;
  patchCard(messageId: string, card: unknown): Promise<void>;
  /** Any other message type, `content` as the type's JSON object. */
  sendMessage(chatId: string, msgType: string, content: unknown, uuid?: string): Promise<string>;
  replyMessage(messageId: string, msgType: string, content: unknown, inThread: boolean, uuid?: string): Promise<string>;
  /** An image to show in a card (`image_type=message`); resolves with its `image_key`. */
  uploadImage(data: Buffer, name: string): Promise<string>;
  /** A file to send as a file message; resolves with its `file_key`. */
  uploadFile(data: Buffer, name: string): Promise<string>;
  addReaction(messageId: string, emoji: string): Promise<string>;
  removeReaction(messageId: string, reactionId: string): Promise<void>;
  downloadResource(messageId: string, fileKey: string, type: 'image' | 'file'): Promise<{ data: Buffer; mimeType: string }>;
}

export function createFeishuApi(options: FeishuApiOptions): FeishuApi {
  const base = DOMAIN_BASE[options.domain];
  const cacheKey = `${base}|${options.appId}`;

  async function fetchToken(): Promise<string> {
    const response = await fetch(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: options.appId, app_secret: options.appSecret }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const json = await response.json().catch(() => ({})) as { code?: number; msg?: string; tenant_access_token?: string; expire?: number };
    if (!response.ok || json.code !== 0 || !json.tenant_access_token) {
      throw new FeishuApiError(response.status, json.code, 'tenant_access_token', json.msg ?? '');
    }
    tokens.set(cacheKey, { token: json.tenant_access_token, expiresAt: Date.now() + (json.expire ?? 7200) * 1000 });
    return json.tenant_access_token;
  }

  function tenantToken(): Promise<string> {
    const cached = tokens.get(cacheKey);
    if (cached && cached.expiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS) return Promise.resolve(cached.token);
    let inflight = refreshing.get(cacheKey);
    if (!inflight) {
      inflight = fetchToken().finally(() => refreshing.delete(cacheKey));
      refreshing.set(cacheKey, inflight);
    }
    return inflight;
  }

  function url(path: string, query?: RequestOptions['query']): string {
    const target = new URL(path, base);
    for (const [key, value] of Object.entries(query ?? {})) if (value !== undefined) target.searchParams.set(key, value);
    return target.toString();
  }

  async function send(method: string, path: string, opts: RequestOptions, retried = false): Promise<Record<string, unknown>> {
    const label = opts.label ?? `${method} ${path}`;
    const token = await tenantToken();
    let response: Response;
    try {
      response = await fetch(url(path, opts.query), {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(opts.body !== undefined && !opts.form ? { 'Content-Type': 'application/json; charset=utf-8' } : {}) },
        ...(opts.form ? { body: opts.form } : opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        signal: AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new FeishuApiError(0, undefined, label, error instanceof Error ? error.message : String(error));
    }
    const json = await response.json().catch(() => ({})) as Record<string, unknown>;
    const code = typeof json.code === 'number' ? json.code : undefined;
    if (response.ok && (code === undefined || code === 0)) return json;
    if (!retried && code !== undefined && TOKEN_INVALID_CODES.has(code)) {
      tokens.delete(cacheKey);
      return send(method, path, opts, true);
    }
    throw new FeishuApiError(response.status, code, label, typeof json.msg === 'string' ? json.msg : '', findDetail(json.error) ?? findDetail(json));
  }

  const call: FeishuApi['call'] = async (method, path, opts = {}) => {
    const json = await send(method, path, opts);
    return (json.data && typeof json.data === 'object' ? json.data : {}) as Record<string, unknown>;
  };
  const messageId = (data: Record<string, unknown>, label: string): string => {
    const id = data.message_id;
    if (typeof id !== 'string' || !id) throw new FeishuApiError(200, undefined, label, 'response has no message_id');
    return id;
  };
  const message = (msgType: string, content: unknown) => ({ msg_type: msgType, content: JSON.stringify(content) });
  const sendMessage = async (chatId: string, msgType: string, content: unknown, uuid: string | undefined, label: string) =>
    messageId(await call('POST', '/open-apis/im/v1/messages', { query: { receive_id_type: 'chat_id' }, body: { receive_id: chatId, ...message(msgType, content), ...(uuid ? { uuid } : {}) }, label }), label);
  const replyMessage = async (id: string, msgType: string, content: unknown, inThread: boolean, uuid: string | undefined, label: string) =>
    messageId(await call('POST', `/open-apis/im/v1/messages/${encodeURIComponent(id)}/reply`, { body: { ...message(msgType, content), reply_in_thread: inThread, ...(uuid ? { uuid } : {}) }, label }), label);
  const upload = async (path: string, fields: Record<string, string>, field: string, data: Buffer, name: string, key: string, label: string, timeoutMs: number): Promise<string> => {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    form.append(field, new Blob([new Uint8Array(data)]), name);
    const result = await call('POST', path, { form, label, timeoutMs });
    const value = result[key];
    if (typeof value !== 'string' || !value) throw new FeishuApiError(200, undefined, label, `response has no ${key}`);
    return value;
  };

  return {
    appId: options.appId,
    call,
    callRaw: (method, path, opts = {}) => send(method, path, opts),
    async botInfo() {
      const json = await send('GET', '/open-apis/bot/v3/info', { label: 'bot-info' });
      const bot = (json.bot ?? (json.data as { bot?: unknown } | undefined)?.bot ?? json.data) as { open_id?: string; app_name?: string; avatar_url?: string } | undefined;
      if (!bot?.open_id) throw new FeishuApiError(200, undefined, 'bot-info', 'bot open_id is missing; is the bot capability enabled for this app');
      return { openId: bot.open_id, ...(bot.app_name ? { name: bot.app_name } : {}), ...(bot.avatar_url ? { avatarUrl: bot.avatar_url } : {}) };
    },
    sendCard: (chatId, card, uuid) => sendMessage(chatId, 'interactive', card, uuid, 'send-card'),
    replyCard: (id, card, inThread, uuid) => replyMessage(id, 'interactive', card, inThread, uuid, 'reply-card'),
    sendMessage: (chatId, msgType, content, uuid) => sendMessage(chatId, msgType, content, uuid, `send-${msgType}`),
    replyMessage: (id, msgType, content, inThread, uuid) => replyMessage(id, msgType, content, inThread, uuid, `reply-${msgType}`),
    uploadImage: (data, name) => upload('/open-apis/im/v1/images', { image_type: 'message' }, 'image', data, name, 'image_key', 'upload-image', REQUEST_TIMEOUT_MS),
    uploadFile: (data, name) => upload('/open-apis/im/v1/files', { file_type: fileType(name), file_name: name }, 'file', data, name, 'file_key', 'upload-file', UPLOAD_TIMEOUT_MS),
    async patchCard(id, card) {
      await call('PATCH', `/open-apis/im/v1/messages/${encodeURIComponent(id)}`, { body: { content: JSON.stringify(card) }, label: 'patch-card' });
    },
    async addReaction(id, emoji) {
      const data = await call('POST', `/open-apis/im/v1/messages/${encodeURIComponent(id)}/reactions`, { body: { reaction_type: { emoji_type: emoji } }, label: 'add-reaction' });
      return typeof data.reaction_id === 'string' ? data.reaction_id : '';
    },
    async removeReaction(id, reactionId) {
      if (reactionId) await call('DELETE', `/open-apis/im/v1/messages/${encodeURIComponent(id)}/reactions/${encodeURIComponent(reactionId)}`, { label: 'remove-reaction' });
    },
    async downloadResource(id, fileKey, type) {
      const token = await tenantToken();
      const response = await fetch(url(`/open-apis/im/v1/messages/${encodeURIComponent(id)}/resources/${encodeURIComponent(fileKey)}`, { type }), {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(120_000),
      });
      if (!response.ok) throw new FeishuApiError(response.status, undefined, 'download-resource', (await response.text().catch(() => '')).slice(0, 200));
      // A file past the attachment limit is refused before (or while) its body is read, not after.
      const tooLarge = () => new FeishuApiError(413, undefined, 'download-resource', `file is larger than ${CHANNEL_READ_BUDGET.fileBytes / 1024 / 1024} MB`);
      if (Number(response.headers.get('content-length')) > CHANNEL_READ_BUDGET.fileBytes) { void response.body?.cancel().catch(() => undefined); throw tooLarge(); }
      const chunks: Buffer[] = [];
      let size = 0;
      const reader = response.body?.getReader();
      for (let next = await reader?.read(); reader && next && !next.done; next = await reader.read()) {
        size += next.value.byteLength;
        if (size > CHANNEL_READ_BUDGET.fileBytes) { void reader.cancel().catch(() => undefined); throw tooLarge(); }
        chunks.push(Buffer.from(next.value));
      }
      const mimeType = (response.headers.get('content-type') ?? '').split(';')[0]!.trim() || 'application/octet-stream';
      return { data: Buffer.concat(chunks), mimeType };
    },
  };
}
