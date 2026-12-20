import { estimateTokens, runTracker, type RunMetricsTracker } from '@riffet/plugin-api/kit';
import type { AgentHost } from '@riffet/plugin-api/experimental/agent';
import { agyRecord, type AgyRecord, type AgySnapshot } from './protocol.js';
import type { MappedAgyTranscript } from './transcript.js';

const SETTLED_STEP = /_(?:DONE|ERROR|CANCELED|INTERRUPTED|CLEARED|INVALID)$/;
const STEP_LIMIT = 512;
/**
 * Ratio above which provider tokens clearly include unstreamed work (hidden thinking or tool-call JSON).
 * Models like gemini-helium emit folded thought summaries whose `thinkingOutputTokens` are 3–12× the
 * visible summary estimate, so dividing provider totals by the visible-text span would inflate TPS 3–4×.
 */
const UNSTREAMED_RATIO = 2;
const UNSTREAMED_FLOOR_TOKENS = 40;

interface LiveStepTiming {
  firstDeltaAt?: number;
  lastDeltaAt?: number;
  settledAt?: number;
  lastTextLen: number;
  thinkingTokensEst: number;
  textTokensEst: number;
  hasToolCalls: boolean;
  /** True when the step already had text on a baseline snapshot (mid-flight attach/resync). */
  baselineOnly: boolean;
}

/**
 * The Riffet run of one agy execution: agy's `executionId` is a native turn id, not a run id. The owner is the
 * first run that is not a steer, else the only one; none means the turn was not started from Riffet.
 */
export function resolveRun(host: AgentHost, sessionId: string, nativeSessionId: string, turnId: string): string | undefined {
  const runs = host.view?.runsOfTurn(sessionId, nativeSessionId, turnId) ?? [];
  return (runs.find(run => run.intent !== 'steer') ?? (runs.length === 1 ? runs[0] : undefined))?.id;
}

function plannerParts(response: AgyRecord): { thinking: string; combined: string; hasToolCalls: boolean } {
  const thinking = typeof response.thinking === 'string' ? response.thinking : '';
  const body = typeof response.modifiedResponse === 'string'
    ? response.modifiedResponse
    : typeof response.response === 'string' ? response.response : '';
  const combined = thinking && body ? `${thinking}\n${body}` : (thinking || body);
  const hasToolCalls = Array.isArray(response.toolCalls) && response.toolCalls.length > 0;
  return { thinking, combined, hasToolCalls };
}

/**
 * Run speed from the main conversation's live RPC stream and settled planner steps.
 *
 * agy 1.5.31 writes identical `startedAt`, `finishedGeneratingAt`, and `completedAt` timestamps once a step
 * settles, so step metadata alone cannot separate decode time from TTFT. Its Connect RPC stream delivers
 * incremental `thinking`/`response` updates as tokens arrive; observing those frames records the visible
 * first-to-last delta window (`window: 'stream'`) and publishes throttled live estimates while generating.
 * When a step settles with `modelUsage.outputTokens`, the stream window is used only if the provider count
 * matches the visible text; steps with tool calls or large hidden-thinking counts fall back to the full
 * request span (`createdAt` to `finishedGeneratingAt`, `window: 'transcript'`) instead of inflating TPS.
 * Turns that had already ended when this source first read the conversation are history and are never
 * re-published. Subagent conversations never come through here.
 */
export class AgyRunMetrics {
  private readonly trackers = new Map<string, RunMetricsTracker>();
  /** Step id to the usage signature last saved for a Riffet run, so unchanged re-reads publish nothing. */
  private readonly steps = new Map<string, string>();
  /** Step id to the last settled live-window signature emitted without a bound Riffet runId. */
  private readonly unboundSteps = new Map<string, string>();
  /** Per-step observed stream timestamps while this runtime is attached. */
  private readonly timings = new Map<string, LiveStepTiming>();

  observe(
    host: AgentHost,
    sessionId: string,
    snapshot: AgySnapshot,
    stepIdentity: (snapshot: AgySnapshot, step: AgyRecord, index: number) => string,
    options?: { isBaseline?: boolean; now?: number },
  ): void {
    const isBaseline = options?.isBaseline === true;
    const now = options?.now ?? Date.now();
    snapshot.steps.forEach((step, index) => {
      if (!agyRecord(step.plannerResponse)) return;
      const baseId = stepIdentity(snapshot, step, index);
      const stepId = `agy:${baseId}`;
      const key = `${sessionId}:${stepId}`;
      const isSettled = SETTLED_STEP.test(typeof step.status === 'string' ? step.status : '');
      const { thinking, combined, hasToolCalls } = plannerParts(step.plannerResponse);
      const textLen = combined.length;
      const existing = this.timings.get(key);
      if (!existing) {
        if (isSettled) return;
        this.timings.set(key, {
          lastTextLen: textLen,
          thinkingTokensEst: estimateTokens(thinking),
          textTokensEst: estimateTokens(combined),
          hasToolCalls,
          baselineOnly: isBaseline && textLen > 0,
          ...(textLen > 0 ? { firstDeltaAt: now, lastDeltaAt: now } : {}),
        });
        while (this.timings.size > STEP_LIMIT) this.timings.delete(this.timings.keys().next().value!);
        return;
      }
      if (hasToolCalls) existing.hasToolCalls = true;
      if (textLen > existing.lastTextLen) {
        existing.thinkingTokensEst = estimateTokens(thinking);
        existing.textTokensEst = estimateTokens(combined);
      }
      if (isSettled) {
        if (existing.firstDeltaAt !== undefined && existing.settledAt === undefined) existing.settledAt = now;
        return;
      }
      if (textLen <= existing.lastTextLen) return;
      if (existing.firstDeltaAt === undefined) existing.firstDeltaAt = now;
      existing.lastDeltaAt = now;
      existing.lastTextLen = textLen;
      if (existing.baselineOnly || existing.lastDeltaAt <= existing.firstDeltaAt) return;
      const md = agyRecord(step.metadata) ? step.metadata : {};
      const turnId = typeof md.executionId === 'string' ? md.executionId : undefined;
      const runId = turnId ? resolveRun(host, sessionId, snapshot.conversationId, turnId) : undefined;
      const trackerKey = runId ? `${sessionId}:${runId}` : `${sessionId}:turn:${turnId ?? stepId}`;
      runTracker(this.trackers, trackerKey, { runId }, {
        emit: message => host.emit(sessionId, message),
        save: (id, run) => host.stats.saveRunMetrics(id, run),
      }).update({
        stepId,
        text: combined,
        startedAt: existing.firstDeltaAt,
        endedAt: existing.lastDeltaAt,
        window: 'stream',
        live: true,
      });
    });
  }

  publish(host: AgentHost, sessionId: string, nativeSessionId: string, mapped: MappedAgyTranscript, firstRead: boolean): void {
    // Ended by its own status, or superseded by a later turn (agy states no status for a turn a newer one followed).
    const ended = new Set(mapped.turns.filter((t, i) => t.status || i < mapped.turns.length - 1).map(t => t.id));
    for (const { runId: turnId, usage } of mapped.usage) {
      const { outputTokens, startedAt: metaStart, endedAt: metaEnd } = usage;
      if (!turnId || outputTokens === undefined) continue;
      const key = `${sessionId}:${usage.stepId}`;
      const timing = this.timings.get(key);
      const liveEnd = timing && !timing.baselineOnly && timing.firstDeltaAt !== undefined
        ? (timing.lastDeltaAt !== undefined && timing.lastDeltaAt > timing.firstDeltaAt
          ? timing.lastDeltaAt
          : timing.settledAt !== undefined && timing.settledAt > timing.firstDeltaAt
            ? timing.settledAt
            : undefined)
        : undefined;
      const hasUnstreamedThinking = usage.reasoningTokens !== undefined
        && usage.reasoningTokens > Math.max(UNSTREAMED_FLOOR_TOKENS, (timing?.thinkingTokensEst ?? 0) * UNSTREAMED_RATIO);
      const hasUnstreamedOutput = outputTokens > Math.max(UNSTREAMED_FLOOR_TOKENS, (timing?.textTokensEst ?? 0) * UNSTREAMED_RATIO);
      const hasHiddenWork = Boolean(timing?.hasToolCalls) || hasUnstreamedThinking || hasUnstreamedOutput;
      const hasMetaSpan = metaStart !== undefined && metaEnd !== undefined && Number.isFinite(metaStart + metaEnd) && metaEnd > metaStart;
      // Only use the visible-text stream span when it accounts for the settled tokens; otherwise prefer
      // the full request span (`createdAt` -> `finishedGeneratingAt`) so hidden thinking and tool calls
      // do not compress the denominator.
      const useLive = liveEnd !== undefined && (!hasHiddenWork || !hasMetaSpan);
      const startedAt = useLive ? timing!.firstDeltaAt! : metaStart;
      const endedAt = useLive ? liveEnd! : metaEnd;
      const window = useLive ? 'stream' as const : 'transcript' as const;
      if (startedAt === undefined || endedAt === undefined || !Number.isFinite(startedAt + endedAt)) continue;
      const signature = `${outputTokens}:${usage.reasoningTokens ?? ''}:${startedAt}:${endedAt}:${window}`;
      if (this.steps.get(key) === signature) continue;
      const history = firstRead && ended.has(turnId);
      const runId = history ? undefined : resolveRun(host, sessionId, nativeSessionId, turnId);
      // A run not yet bound to this turn is tried again on the next change, not marked as saved.
      // When we observed the step live, still settle the session's live output rate for native-terminal
      // turns without persisting run metrics until a Riffet runId exists.
      if (!history && !runId) {
        if (timing && !timing.baselineOnly && this.unboundSteps.get(key) !== signature) {
          this.unboundSteps.set(key, signature);
          if (this.unboundSteps.size > 4096) this.unboundSteps.delete(this.unboundSteps.keys().next().value!);
          runTracker(this.trackers, `${sessionId}:turn:${turnId}`, {}, {
            emit: message => host.emit(sessionId, message),
            save: (id, run) => host.stats.saveRunMetrics(id, run),
          }).update({
            stepId: usage.stepId,
            outputTokens,
            ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
            startedAt,
            endedAt,
            window,
            live: false,
          });
        }
        continue;
      }
      this.steps.set(key, signature);
      if (this.steps.size > 4096) this.steps.delete(this.steps.keys().next().value!);
      if (!runId) continue;
      this.unboundSteps.delete(key);
      runTracker(this.trackers, `${sessionId}:${runId}`, { runId }, {
        emit: message => host.emit(sessionId, message),
        save: (id, run) => host.stats.saveRunMetrics(id, run),
      }).update({
        stepId: usage.stepId,
        outputTokens,
        ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
        startedAt,
        endedAt,
        window,
        live: false,
      });
    }
  }
}
