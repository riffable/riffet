/*
 * One turn on Feishu: a native process message (cot.ts) plus an answer card that is edited as the
 * answer grows. The card is rewritten whole (PATCH), which Feishu limits to roughly 60 edits per
 * two minutes for the app, so edits are paced by size and time and degrade instead of failing:
 * tables to code blocks, then one markdown element, then a stable prefix plus the latest text.
 * The final render is split into several cards when the limits need it.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { ChannelAddress, ChannelContext, ReplyAnchor, SurfaceState, TurnFile, TurnSurface, TurnView } from '@riffet/plugin-api';
import { finalCards, isLiveTurn, placeholderCard, turnCard, turnStatusText, CARD_SAFE_BYTES, type AnswerMode, type Card } from './cards.js';
import { CotRun, stripAnsi, type CotOutcome, type CotRunState } from './cot.js';
import { CHANNEL_SEND_BUDGET } from '@contracts';
import { rewriteMentionLinks, type AnswerImage, type AnswerMedia } from './markdown.js';
import { FeishuApiError, type FeishuApi } from './openapi.js';
import { oneLine } from './kit.js';
import { mentionIds } from './mentions.js';

export interface SurfaceDeps {
  api: FeishuApi;
  log: ChannelContext['log'];
  botOpenId?: string;
  budget?: PatchBudget;
}

// ── Pacing ──

const WINDOW_MS = 120_000;
const GLOBAL_BUDGET = 60;
const GLOBAL_WARN = 40;
const CHAT_BUDGET = 45;
const BASE_INTERVAL_MS = 500;
const MAX_INTERVAL_MS = 3000;
const TRAILING_MS = 300;
const BACKOFF_START_MS = 1000;
const BACKOFF_MAX_MS = 10_000;
const MAX_STREAM_FAILURES = 5;
/** Cap how long final card delivery waits for COT closure so a slow COT outage never stalls the answer. */
const COT_CLOSE_WAIT_MS = 2500;

/** Edit counts of the whole process in the last two minutes, per chat and overall. */
export class PatchBudget {
  private entries: Array<{ at: number; chat: string }> = [];
  private backoffUntil = 0;
  private backoff = BACKOFF_START_MS;

  private prune(now: number): void { this.entries = this.entries.filter(entry => now - entry.at < WINDOW_MS); }

  record(chat: string, now = Date.now()): void { this.prune(now); this.entries.push({ at: now, chat }); }

  /** Minimum spacing for the next edit: grows from 500 ms to 3 s as the budget is used up. */
  interval(chat: string, now = Date.now()): number {
    this.prune(now);
    const global = Math.min(Math.max(this.entries.length - GLOBAL_WARN, 0) / (GLOBAL_BUDGET - GLOBAL_WARN), 1);
    const own = this.entries.filter(entry => entry.chat === chat).length;
    const chatWarn = CHAT_BUDGET * (GLOBAL_WARN / GLOBAL_BUDGET);
    const perChat = this.entries.length >= GLOBAL_WARN / 2 ? Math.min(Math.max(own - chatWarn, 0) / (CHAT_BUDGET - chatWarn), 1) : 0;
    return Math.round(BASE_INTERVAL_MS + Math.max(global, perChat) * (MAX_INTERVAL_MS - BASE_INTERVAL_MS));
  }

  /** How long until an edit is allowed: the backoff after a rate limit, or the window freeing a slot. */
  wait(chat: string, now = Date.now()): number {
    this.prune(now);
    let until = this.backoffUntil;
    const own = this.entries.filter(entry => entry.chat === chat);
    if (this.entries.length >= GLOBAL_BUDGET) until = Math.max(until, this.entries[0]!.at + WINDOW_MS);
    if (own.length >= CHAT_BUDGET) until = Math.max(until, own[0]!.at + WINDOW_MS);
    return Math.max(until - now, 0);
  }

  rateLimited(now = Date.now()): number {
    const delay = this.backoff;
    this.backoffUntil = now + delay;
    this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX_MS);
    return delay;
  }

  succeeded(): void { this.backoff = BACKOFF_START_MS; }
}

const sharedBudget = new PatchBudget();

/** Characters to accumulate before an edit pays off; longer answers edit in bigger steps. */
export const charThreshold = (length: number): number => length >= 8000 ? 128 : length >= 2000 ? 64 : 15;

// ── Degrading ──

const NEXT_MODE: Record<AnswerMode, AnswerMode | undefined> = { native: 'code-tables', 'code-tables': 'single', single: 'window', window: undefined };

function degradeFor(mode: AnswerMode, error: FeishuApiError): AnswerMode | undefined {
  if (error.isCardTableLimit()) return mode === 'native' ? 'code-tables' : NEXT_MODE[mode];
  if (error.isCardElementLimit()) return mode === 'window' ? undefined : mode === 'single' ? 'window' : 'single';
  if (error.isCardBuildFailure() || error.isInvalidImageKey()) return NEXT_MODE[mode];
  return undefined;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

// ── Where messages go ──

const isMessageId = (id: string | undefined): id is string => typeof id === 'string' && id.startsWith('om_');

/** The message a reply attaches to: an anchor or thread key only counts when it is a real message id. */
export function replyTarget(address: ChannelAddress, anchor?: ReplyAnchor): string | undefined {
  return isMessageId(anchor?.messageId) ? anchor.messageId : isMessageId(address.threadKey) ? address.threadKey : undefined;
}

/** Replies always open or continue a thread; a withdrawn anchor falls back to a plain chat message. */
async function deliver(api: FeishuApi, chatId: string, target: string | undefined, msgType: string, content: unknown, uuid: string): Promise<string> {
  if (!target || !isMessageId(target)) return api.sendMessage(chatId, msgType, content, uuid);
  try {
    return await api.replyMessage(target, msgType, content, true, uuid);
  } catch (error) {
    if (error instanceof FeishuApiError && error.code === 230011) return api.sendMessage(chatId, msgType, content, uuid);
    throw error;
  }
}

export const deliverCard = (api: FeishuApi, chatId: string, target: string | undefined, card: Card, uuid: string = randomUUID()): Promise<string> =>
  deliver(api, chatId, target, 'interactive', card, uuid);

/** Sends one card, degrading the answer or swapping in the placeholder as the platform demands. */
export async function sendDegrading<T>(
  state: { mode: AnswerMode },
  build: (mode: AnswerMode) => Card,
  placeholder: () => Card,
  send: (card: Card) => Promise<T>,
  /** Fixes what the error points at in the content itself; true retries in the same mode. */
  recover?: (error: FeishuApiError) => boolean,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await send(build(state.mode));
    } catch (error) {
      if (!(error instanceof FeishuApiError)) throw error;
      if (error.isModeration()) return send(placeholder());
      if (attempt < 6 && recover?.(error)) continue;
      const next = degradeFor(state.mode, error);
      if (!next || attempt >= 6) throw error;
      state.mode = next;
    }
  }
}

/** A card with its image elements, and the images its Markdown shows, taken out. */
function withoutImages(card: Card): Card {
  const strip = (value: unknown): unknown => {
    if (typeof value === 'string') return value.replace(/!\[[^\]]*\]\(img_[^)\s]*\)/g, '');
    if (Array.isArray(value)) return value.filter(item => (item as { tag?: unknown } | null)?.tag !== 'img').map(strip);
    return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, strip(item)])) : value;
  };
  return strip(card) as Card;
}

// ── Persisted state ──

interface SurfaceData {
  v: 1;
  sessionId: string;
  runId: string;
  chatId: string;
  target?: string;
  messageId?: string;
  extra?: string[];
  mode: AnswerMode;
  sentLength: number;
  cot?: CotRunState;
  done?: boolean;
  /** Older surfaces remember only that a notification was sent. */
  mentioned?: true | string[];
  /** Original recipients suppressed before splitting. Reproduce the same boundaries on recovery. */
  continuing?: string[];
}

const renderKey = (view: TurnView): string => {
  const { context, contextPercent } = view.footer;
  const meter = view.card.footer.context ? `${context?.used ?? ''}/${context?.size ?? ''}/${contextPercent ?? ''}` : '';
  return `${view.status}\u0000${view.error ?? ''}\u0000${meter}\u0000${view.answer}`;
};

const OUTCOME: Record<TurnView['status'], CotOutcome> = {
  completed: 'done', failed: 'failed', cancelled: 'interrupted', interrupted: 'interrupted', queued: 'interrupted', running: 'interrupted', waiting: 'interrupted',
};

class FeishuTurnSurface implements TurnSurface {
  private view: TurnView;
  private mode: AnswerMode;
  private cotClosing?: Promise<void>;
  private messageId?: string;
  private extra: string[] = [];
  private sentLength = 0;
  /** What the card on screen shows; a patch is due whenever its status, reason or answer differs. */
  private renderedKey?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private working?: Promise<void>;
  private lastPatchAt = 0;
  private failures = 0;
  private done = false;
  private mentioned: true | string[];
  private continuing?: string[];
  private finishing?: Promise<void>;

  constructor(
    private readonly deps: SurfaceDeps,
    private readonly chatId: string,
    private readonly group: boolean,
    private readonly target: string | undefined,
    private readonly cot: CotRun | undefined,
    view: TurnView,
    resumed?: SurfaceData,
  ) {
    this.view = view;
    this.mode = resumed?.mode ?? 'native';
    this.messageId = resumed?.messageId;
    this.extra = [...(resumed?.extra ?? [])];
    this.sentLength = resumed?.sentLength ?? 0;
    this.done = resumed?.done ?? false;
    this.mentioned = resumed?.mentioned ?? [];
    this.continuing = resumed?.continuing;
  }

  private get budget(): PatchBudget { return this.deps.budget ?? sharedBudget; }

  private closeCot(view: TurnView, outcome: CotOutcome, error?: string): Promise<void> | undefined {
    if (!this.cot) return undefined;
    if (!this.cotClosing) {
      try { this.cot.sync(view.steps, true); } catch (err) { this.deps.log.warn('feishu process sync failed', { error: String(err) }); }
      this.cotClosing = this.cot.finish(outcome, error).catch(err => this.deps.log.warn('feishu process close failed', { error: String(err) }));
    }
    return this.cotClosing;
  }

  private async waitCotClose(limitMs = COT_CLOSE_WAIT_MS): Promise<void> {
    if (!this.cotClosing) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.cotClosing,
      new Promise<void>(resolve => { timer = setTimeout(resolve, limitMs); timer.unref?.(); }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
  }

  state(): SurfaceState {
    const data: SurfaceData = {
      v: 1, sessionId: this.view.sessionId, runId: this.view.runId, chatId: this.chatId,
      ...(this.target ? { target: this.target } : {}),
      ...(this.messageId ? { messageId: this.messageId } : {}),
      ...(this.extra.length ? { extra: [...this.extra] } : {}),
      mode: this.mode, sentLength: this.sentLength,
      ...(this.cot && !this.done ? { cot: this.cot.state() } : {}),
      ...(this.done ? { done: true } : {}),
      ...(this.continuing ? { continuing: this.continuing } : {}),
      ...(this.mentioned === true || this.mentioned.length ? { mentioned: this.mentioned } : {}),
    };
    return { kind: 'feishu', data: data as unknown as Record<string, unknown> };
  }

  update(view: TurnView): void {
    if (this.finishing || this.done || !isLiveTurn(view)) return;
    this.view = view;
    if (this.cot && !this.cotClosing) {
      try { this.cot.sync(view.steps); } catch (error) { this.deps.log.warn('feishu process sync failed', { error: String(error) }); }
      // Close COT early only when visible answer text starts and no tool or subagent is still running.
      const busy = view.steps.some(step => step.state === 'running') || Boolean(view.subagents?.some(sub => sub.state === 'running'));
      if (view.answer.trim() && !busy) void this.closeCot(view, 'done');
    }
    this.schedule();
  }

  /** With COT active, wait for real answer text (except turns started elsewhere); without COT, open the card immediately for status/stop controls. */
  async start(): Promise<void> {
    if (!isLiveTurn(this.view)) return;
    if (this.view.source === 'other-client' || !this.cot) await this.runExclusive(() => this.createCard());
    this.update(this.view);
  }

  private schedule(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    if (this.working || this.finishing || this.failures >= MAX_STREAM_FAILURES) return;
    const length = this.view.answer.length;
    if (!this.messageId) {
      if (!this.view.answer.trim() && this.view.source !== 'other-client' && this.cot) return;
      this.timer = setTimeout(() => void this.runExclusive(() => this.createCard()), 0);
      return;
    }
    if (renderKey(this.view) === this.renderedKey) return;
    const grown = length - this.sentLength;
    const now = Date.now();
    const wait = Math.max(this.lastPatchAt + this.budget.interval(this.chatId, now) - now, this.budget.wait(this.chatId, now), 0);
    // Growth under the threshold waits for the stream to pause; over it, only the interval holds it back.
    // Any other change (status, a rewritten or emptied answer) goes out at the next interval.
    const delay = grown > 0 && this.view.answer.trim() && grown < charThreshold(length) ? Math.max(wait, TRAILING_MS) : wait;
    this.timer = setTimeout(() => void this.runExclusive(() => this.patch()), delay);
  }

  /** One request in flight; changes that arrive meanwhile are picked up by the next schedule. */
  private runExclusive(work: () => Promise<void>): Promise<void> {
    if (this.working) return this.working;
    this.working = work().catch(error => { this.deps.log.warn('feishu card update failed', { error: String(error) }); this.failures += 1; })
      .finally(() => { this.working = undefined; this.schedule(); });
    return this.working;
  }

  private streamingCard(view: TurnView): Card {
    let card = turnCard(view, this.mode);
    if (this.mode !== 'window' && Buffer.byteLength(JSON.stringify(card), 'utf8') > CARD_SAFE_BYTES) {
      this.mode = 'window';
      card = turnCard(view, 'window');
    }
    return card;
  }

  private async createCard(): Promise<void> {
    if (this.messageId) return;
    if (this.cotClosing) await this.waitCotClose();
    const view = this.view;
    const state = { mode: this.mode };
    try {
      this.messageId = await sendDegrading(state, mode => { this.mode = mode; return this.streamingCard(view); }, () => placeholderCard(view), card => deliverCard(this.deps.api, this.chatId, this.target, card));
      this.sentLength = view.answer.length;
      this.renderedKey = renderKey(view);
      this.failures = 0;
    } finally {
      this.mode = state.mode;
    }
  }

  private async patch(): Promise<void> {
    const messageId = this.messageId;
    const view = this.view;
    if (!messageId) return;
    const state = { mode: this.mode };
    try {
      this.budget.record(this.chatId);
      this.lastPatchAt = Date.now();
      await sendDegrading(state, mode => { this.mode = mode; return this.streamingCard(view); }, () => placeholderCard(view), card => this.deps.api.patchCard(messageId, card));
      this.sentLength = view.answer.length;
      this.renderedKey = renderKey(view);
      this.failures = 0;
      this.budget.succeeded();
    } catch (error) {
      if (error instanceof FeishuApiError && error.isRateLimit()) {
        this.budget.rateLimited();
        return;
      }
      throw error;
    } finally {
      this.mode = state.mode;
    }
  }

  finish(view: TurnView): Promise<void> {
    return this.finishing ??= this.finishTurn(view);
  }

  private async finishTurn(view: TurnView): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    // A streaming create may still be waiting for COT. Keep final recipients out of that request.
    await this.working?.catch(() => undefined);
    this.view = view;
    // Give COT a short window to settle cleanly above the final answer card without letting a COT outage stall delivery.
    const outcome = OUTCOME[view.status];
    const closing = this.closeCot(view, outcome, outcome === 'interrupted' ? turnStatusText(view) : view.error);
    await this.waitCotClose();
    try {
      const mentionUserIds = this.pendingMentions(view.mentionUserIds, this.continuing);
      const inlineMentions = this.group && this.mentioned !== true
        ? view.inlineMentions?.filter(person => person.id !== this.deps.botOpenId) : undefined;
      await this.renderFinal({ ...view, mentionUserIds, inlineMentions });
      this.continuing = undefined;
      this.done = true;
    } finally {
      await closing;
    }
  }

  private async withRateLimitRetry<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await work();
      } catch (error) {
        const transient = error instanceof FeishuApiError && error.isTransient();
        if (!transient || attempt >= 5) throw error;
        await sleep(error.isRateLimit() ? this.budget.rateLimited() : 1000 * (attempt + 1));
      }
    }
  }

  /** One logical send: the same idempotency key on every retry, so a timed-out POST cannot double up. */
  private sendOnce(card: Card, part: number): Promise<string> {
    const { sessionId, runId, status } = this.view;
    const uuid = createHash('sha256').update(JSON.stringify([sessionId, runId, status, 'card', part])).digest('hex').slice(0, 40);
    return this.withRateLimitRetry(() => deliverCard(this.deps.api, this.chatId, this.target, card, uuid));
  }

  private pendingMentions(ids?: string[], previous = this.mentioned): string[] {
    if (!this.group || this.mentioned === true || previous === true) return [];
    return mentionIds(ids, this.deps.botOpenId).filter(id => !previous.includes(id));
  }

  /** A continuation may fail after earlier parts have already notified their recipients. */
  private recordCard(view: TurnView, card: Card): void {
    const candidates = this.pendingMentions([...(view.mentionUserIds ?? []), ...(view.inlineMentions?.map(person => person.id) ?? [])]);
    if (!candidates.length || this.mentioned === true) return;
    const payload = JSON.stringify(card);
    this.mentioned = [...this.mentioned, ...candidates.filter(id => payload.includes(`<at id=${id}></at>`))];
  }

  private async sendFinalText(view: TurnView, content: 'summary' | 'continuation' | 'blocked', rejected = false): Promise<void> {
    const status = turnStatusText(content === 'blocked' ? { ...view, error: undefined } : view);
    // Only an explicit card rejection can safely retry body mentions. Never promote a clipped example.
    const markers = new Map<string, string>();
    const inlineMentions = rejected && view.status === 'completed' ? view.inlineMentions : undefined;
    const body = content === 'summary' ? rewriteMentionLinks(view.answer, {
      inlineMentions, mentioned: new Set(this.mentioned === true ? [] : this.mentioned),
    }, markers) : '';
    let summary = oneLine(stripAnsi(body), 1000);
    const inline = new Set<string>();
    if (markers.size && body.length > 1000) {
      summary = oneLine(stripAnsi(rewriteMentionLinks(view.answer)), 1000);
    } else {
      for (const [token, id] of markers) {
        if (!summary.includes(token)) continue;
        summary = summary.replace(token, `<at user_id="${id}"></at>`);
        inline.add(id);
      }
    }
    const note = content !== 'summary' || !status ? '无法显示此内容' : '';
    const mentions = this.pendingMentions(view.mentionUserIds).filter(id => !inline.has(id));
    const text = [mentions.map(id => `<at user_id="${id}"></at>`).join(' '), status && oneLine(status, 300), summary || note].filter(Boolean).join('\n');
    // Keep the key across retries and host recovery. A later correction is a different message.
    const uuid = createHash('sha256').update(JSON.stringify([view.sessionId, view.runId, view.status, text])).digest('hex').slice(0, 40);
    const { api } = this.deps;
    const target = this.target;
    await this.withRateLimitRetry(() => target
      ? api.replyMessage(target, 'text', { text }, true, uuid)
      : api.sendMessage(this.chatId, 'text', { text }, uuid));
    if (this.mentioned !== true) this.mentioned = [...this.mentioned, ...mentions, ...inline];
  }

  /** One upload: retried only when rate limited, so a stalled uplink costs one timeout, not six. */
  private async uploadOnce(work: () => Promise<string>): Promise<string> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof FeishuApiError) || !error.isRateLimit() || attempt >= 3) throw error;
        await sleep(this.budget.rateLimited());
      }
    }
  }

  /** The answer's images by `image_key`, uploaded before the final card within one deadline; one that fails or is late stays out. */
  private async uploadImages(files: TurnFile[]): Promise<Map<string, AnswerImage>> {
    const keys = new Map<string, AnswerImage>();
    const deadline = Date.now() + CHANNEL_SEND_BUDGET.imageWaitMs;
    for (const file of files) {
      if (file.kind !== 'image' || Date.now() >= deadline) continue;
      try {
        const data = await file.read();
        const key = await this.uploadOnce(() => this.deps.api.uploadImage(data, file.name));
        keys.set(file.ref, { key, ...(file.width && file.height ? { width: file.width, height: file.height } : {}) });
      } catch (error) {
        this.deps.log.warn('feishu answer image upload failed', { error: String(error) });
      }
    }
    return keys;
  }

  /** The answer's other files, after its cards and in the same thread, in the order it names them. */
  private async sendFiles(files: TurnFile[]): Promise<void> {
    for (const file of files) {
      if (file.kind !== 'file') continue;
      try {
        const data = await file.read();
        const key = await this.uploadOnce(() => this.deps.api.uploadFile(data, file.name));
        const uuid = randomUUID();
        this.extra.push(await this.withRateLimitRetry(() => deliver(this.deps.api, this.chatId, this.target, 'file', { file_key: key }, uuid)));
      } catch (error) {
        this.deps.log.warn('feishu answer file failed', { error: String(error) });
      }
    }
  }

  private async renderFinal(view: TurnView): Promise<void> {
    // A provisional result keeps its partial answer on the original card, so a correction can replace it.
    const preview = view.status === 'interrupted' || (this.done && view.status !== 'completed');
    const files = view.status === 'completed' ? view.files ?? [] : [];
    const images = await this.uploadImages(files);
    // A linked file follows the cards; its local path would be a dead link in them either way.
    const media: AnswerMedia = { images, files: new Set(files.filter(file => file.kind === 'file').map(file => file.ref)) };
    // A truncated streaming preview must not discard the middle of the completed reply.
    const fullMode = this.mode === 'window' ? 'native' : this.mode;
    const state: { mode: AnswerMode } = { mode: preview ? 'window' : fullMode };
    const prior = this.continuing ?? (this.mentioned === true ? [] : this.mentioned);
    let cards: Card[] = [];
    const build = (mode: AnswerMode): Card => {
      if (!preview) this.mode = mode;
      cards = preview ? [turnCard(view, mode)] : finalCards(view, mode, media, prior);
      return cards[0]!;
    };
    // An image the card refuses is dropped, not the card: the rest goes out as text.
    const recover = (error: FeishuApiError): boolean => {
      if (!error.isInvalidImageKey() || !images.size) return false;
      this.deps.log.warn('feishu card refused the answer images', { error: String(error) });
      images.clear();
      return true;
    };
    const first = this.messageId;
    const sendFirst = async (card: Card): Promise<string> => {
      const id = first
        ? await this.withRateLimitRetry(() => this.deps.api.patchCard(first, card)).then(() => first)
        : await this.sendOnce(card, 0);
      this.recordCard(view, card);
      return id;
    };
    let moderated = false;
    try {
      if (this.continuing && first) build(this.mode);
      else this.messageId = await sendDegrading(state, build, () => { moderated = true; return placeholderCard(view); }, sendFirst, recover);
    } catch (error) {
      this.deps.log.warn('feishu final card failed', { error: String(error) });
      await this.sendFinalText(view, moderated ? 'blocked' : 'summary', error instanceof FeishuApiError && !error.isTransient());
      if (!moderated) await this.sendFiles(files);
      return;
    }
    this.sentLength = view.answer.length;
    if (moderated) return;
    // The first card is the original message; any unsent continuations follow it in the thread.
    if (cards.length > 1) this.continuing = prior;
    for (const card of cards.slice(1 + this.extra.length)) {
      const part = 1 + this.extra.length;
      try {
        this.extra.push(await this.sendOnce(card, part).catch(error => {
          if (!(error instanceof FeishuApiError) || !error.isInvalidImageKey()) throw error;
          return this.sendOnce(withoutImages(card), part);
        }));
        this.recordCard(view, card);
      } catch (error) {
        this.deps.log.warn('feishu continuation card failed', { error: String(error) });
        const blocked = error instanceof FeishuApiError && error.isModeration();
        await this.sendFinalText(view, blocked ? 'blocked' : 'continuation');
        if (blocked) return;
        break;
      }
    }
    await this.sendFiles(files);
  }
}

function parseData(state: SurfaceState): SurfaceData | undefined {
  const data = state.data as Partial<SurfaceData>;
  return state.kind === 'feishu' && data.v === 1 && typeof data.chatId === 'string' && typeof data.runId === 'string' && typeof data.sessionId === 'string' ? data as SurfaceData : undefined;
}

export async function openTurnSurface(deps: SurfaceDeps, address: ChannelAddress, view: TurnView, anchor?: ReplyAnchor): Promise<TurnSurface> {
  const target = replyTarget(address, anchor);
  // Open the COT right away so the user sees ONE live process card from t=0; the answer card waits until answer text arrives or finish().
  const showProcess = view.card.process && (isLiveTurn(view) || view.steps.length > 0);
  const cot = showProcess ? await CotRun.open(deps.api, { chatId: address.chatId, ...(target ? { originMessageId: target } : {}) }, view.runId, view.sessionId) : undefined;
  if (showProcess && !cot) deps.log.warn('feishu process message unavailable for this turn', { chatId: address.chatId });
  const surface = new FeishuTurnSurface(deps, address.chatId, address.chatType === 'group', target, cot, view);
  await surface.start();
  return surface;
}

export async function resumeTurnSurface(deps: SurfaceDeps, address: ChannelAddress, state: SurfaceState): Promise<TurnSurface | undefined> {
  const data = parseData(state);
  if (!data) return undefined;
  const cot = data.cot ? CotRun.resume(deps.api, data.cot) : undefined;
  const view: TurnView = {
    sessionId: data.sessionId, runId: data.runId, title: '', status: 'running', source: 'channel', steps: [], answer: '', footer: {},
    card: { header: true, process: true, stopButton: true, footer: { model: true, changes: true, context: true, elapsed: true } },
  };
  return new FeishuTurnSurface(deps, address.chatId, address.chatType === 'group', data.target, cot, view, data);
}

/** Ends what a surface that cannot be taken over left on the platform: its process message. */
export async function closeOrphanedSurface(deps: SurfaceDeps, state: SurfaceState): Promise<void> {
  const data = parseData(state);
  const cot = data?.cot ? CotRun.resume(deps.api, data.cot) : undefined;
  await cot?.finish('failed', '已中断').catch(() => undefined);
}
