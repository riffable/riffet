import { samePromptText } from '@contracts';
import type { AgentHost } from '@riffet/plugin-api/experimental/agent';
import { cursorPromptAlias, type CursorLive } from '../native/live.js';
import { withoutStandingMemberContext } from './standing.js';

/** Legacy recovered sends lacking `dispatchAt` tolerate slight clock skew against `inputSentAt`. */
const RECOVERED_SKEW_MS = 2000;
const LIMIT = 64;

/**
 * A Cursor run is received once its CLI sends the prompt to the agent server, which the live tap sees
 * long before the store records it (a text-only answer: at its end). That is the run's receipt, under
 * the request id the turn is filed under and the alias its prompt row carries (`cursorPromptAlias`).
 *
 * Matching is stateless and durable-store-driven: every live-tap update, transcript read, and
 * recovery check reconciles the current live step against all unfinished, unbound non-steer runs of
 * the conversation, with no in-memory registration list, stage whitelist, or expiry window.
 */
export class CursorLiveReceipts {
  /** Request ids already given to a run in this process: one CLI run answers one send. */
  private readonly taken = new Set<string>();
  /** Per-chat serialization so concurrent watch/reconcile calls never double-claim one live turn. */
  private readonly pending = new Map<string, Promise<void>>();
  private stop: (() => void) | undefined;

  constructor(private readonly live: Pick<CursorLive, 'read' | 'watch'>, private readonly onReceipt?: (sessionId: string) => void) {}

  /** Watches live-tap writes for every active Cursor conversation resolved by `chatId`. */
  watch(resolve: (chatId: string) => { host: AgentHost; sessionId: string } | undefined): void {
    if (this.stop) return;
    this.stop = this.live.watch(chatId => {
      const target = resolve(chatId);
      if (target) void this.reconcile(target.host, target.sessionId, chatId).catch(() => undefined);
    });
  }

  /** Reconciles the current live step of `chatId` against `sessionId`'s unfinished runs. */
  reconcile(host: AgentHost, sessionId: string, chatId: string): Promise<void> {
    const previous = this.pending.get(chatId) ?? Promise.resolve();
    const next = previous.catch(() => undefined)
      .then(() => this.match(host, sessionId, chatId))
      .finally(() => { if (this.pending.get(chatId) === next) this.pending.delete(chatId); });
    this.pending.set(chatId, next);
    return next;
  }

  private async match(host: AgentHost, sessionId: string, chatId: string): Promise<void> {
    const step = this.live.read(chatId);
    if (!step?.prompt || this.taken.has(step.turn)) return;
    const started = Date.parse(step.at);
    if (!Number.isFinite(started)) return;
    const runs = await host.runs?.find?.(sessionId, { unfinished: true }).catch(() => []) ?? [];
    if (this.taken.has(step.turn)) return;
    const alias = cursorPromptAlias(step.turn);
    if (runs.some(run => run.nativeTurnId === step.turn || run.nativeMessageId === alias || run.previousTurnIds?.includes(step.turn))) {
      this.rememberTaken(step.turn);
      return;
    }
    const livePrompt = withoutStandingMemberContext(step.prompt);
    const eligible = runs.filter(run => {
      if (run.intent === 'steer' || run.nativeMessageId) return false;
      if (run.delivery !== 'dispatching' && run.delivery !== 'input_sent' && run.delivery !== 'uncertain') return false;
      if (run.nativeSessionId && run.nativeSessionId !== chatId) return false;
      const earliest = run.dispatchAt !== undefined
        ? run.dispatchAt
        : run.inputSentAt !== undefined ? run.inputSentAt - RECOVERED_SKEW_MS : undefined;
      if (earliest === undefined || started < earliest) return false;
      if (run.queueReleasedAt !== undefined) {
        const releasedAt = Date.parse(run.queueReleasedAt);
        if (!(started < releasedAt)) return false;
      }
      const text = run.renderedText ?? run.inputText;
      return Boolean(text && samePromptText(withoutStandingMemberContext(text), livePrompt));
    });
    if (!eligible.length) return;
    // Prefer an active (unreleased) run over a released historical one so a new send is never stolen.
    const chosen = eligible.find(run => run.queueReleasedAt === undefined) ?? eligible[0]!;
    const text = chosen.renderedText ?? chosen.inputText ?? step.prompt;
    this.rememberTaken(step.turn);
    host.emitEvent(sessionId, {
      type: 'native_input_receipt', nativeId: alias, runId: chosen.id, nativeTurnId: step.turn, createdAt: step.at,
      data: { commandId: chosen.commandId, content: { type: 'text', text } },
    });
    this.onReceipt?.(sessionId);
  }

  private rememberTaken(turn: string): void {
    this.taken.delete(turn);
    this.taken.add(turn);
    while (this.taken.size > LIMIT) this.taken.delete(this.taken.values().next().value!);
  }

  close(): void {
    this.taken.clear();
    this.pending.clear();
    this.stop?.();
    this.stop = undefined;
  }
}
