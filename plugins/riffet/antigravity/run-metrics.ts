import { runTracker, type RunMetricsTracker } from '@riffet/plugin-api/kit';
import type { AgentHost } from '@riffet/plugin-api/experimental/agent';
import type { MappedAgyTranscript } from './transcript.js';

/**
 * The Riffet run of one agy execution: agy's `executionId` is a native turn id, not a run id. The owner is the
 * first run that is not a steer, else the only one; none means the turn was not started from Riffet.
 */
export function resolveRun(host: AgentHost, sessionId: string, nativeSessionId: string, turnId: string): string | undefined {
  const runs = host.view?.runsOfTurn(sessionId, nativeSessionId, turnId) ?? [];
  return (runs.find(run => run.intent !== 'steer') ?? (runs.length === 1 ? runs[0] : undefined))?.id;
}

/**
 * Run speed from the main conversation's settled planner steps. agy writes `modelUsage` only once a step
 * settles, so the count grows step by step, never token by token. Steps keep their own timestamps and are
 * never live. Turns that had already ended when this source first read the conversation are history and are
 * not re-published. Subagent conversations never come through here.
 */
export class AgyRunMetrics {
  private readonly trackers = new Map<string, RunMetricsTracker>();
  /** Step id to the usage it was last measured with, so a re-read of an unchanged step publishes nothing. */
  private readonly steps = new Map<string, string>();

  publish(host: AgentHost, sessionId: string, nativeSessionId: string, mapped: MappedAgyTranscript, firstRead: boolean): void {
    // Ended by its own status, or superseded by a later turn (agy states no status for a turn a newer one followed).
    const ended = new Set(mapped.turns.filter((t, i) => t.status || i < mapped.turns.length - 1).map(t => t.id));
    for (const { runId: turnId, usage } of mapped.usage) {
      const { outputTokens, startedAt, endedAt } = usage;
      if (!turnId || outputTokens === undefined || startedAt === undefined || endedAt === undefined || !Number.isFinite(startedAt + endedAt)) continue;
      const key = `${sessionId}:${usage.stepId}`;
      const signature = `${outputTokens}:${usage.reasoningTokens ?? ''}:${startedAt}:${endedAt}`;
      if (this.steps.get(key) === signature) continue;
      const history = firstRead && ended.has(turnId);
      const runId = history ? undefined : resolveRun(host, sessionId, nativeSessionId, turnId);
      // A run not yet bound to this turn is tried again on the next change, not marked as done.
      if (!history && !runId) continue;
      this.steps.set(key, signature);
      if (this.steps.size > 4096) this.steps.delete(this.steps.keys().next().value!);
      if (!runId) continue;
      runTracker(this.trackers, `${sessionId}:${runId}`, { runId }, {
        emit: message => host.emit(sessionId, message),
        save: (id, run) => host.stats.saveRunMetrics(id, run),
      }).update({
        stepId: usage.stepId,
        outputTokens,
        ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
        startedAt,
        endedAt,
        window: 'transcript',
        live: false,
      });
    }
  }
}
