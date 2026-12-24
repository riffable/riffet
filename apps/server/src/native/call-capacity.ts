import type { Run } from '../../../../packages/contracts/src/index.js';
import type { Store } from '../store.js';
import { executionOfLifecycle, lifecycleOf } from '../store/run-lifecycle.js';

// Workflows and server checks also use origin.kind === 'call'. Only agent_call
// opens and follow-ups share this capacity. A steer enters it only on fallback.
export const isAgentCallCommand = (run: Run) => run.commandId.startsWith('call-open-') || run.commandId.startsWith('call-follow-');

/** The durable queue is the session's own. Keep only the IDs needed to wake ready sessions in order. */
export class CallCapacity {
  // An immediate replacement can be preparing while its original turn is still running.
  private readonly running = new Map<string, { sessionId: string; reserved: boolean }>();
  private readonly waiting = new Map<string, string>();
  private readonly off: Array<() => void>;
  private scheduled = false;

  constructor(private readonly store: Store, private readonly parallel: number, private readonly wake: (id: string) => void) {
    for (const run of store.listActiveRuns()) this.changed(run);
    this.off = [
      store.onRunChanged(run => this.changed(run)),
      store.onSessionState((session, from) => {
        if (session.origin?.kind !== 'call' || (from !== 'waiting' && session.state !== 'waiting')) return;
        store.afterTransaction(committed => {
          if (committed) for (const run of store.listActiveRuns(session.id)) this.changed(run);
        });
      }),
    ];
  }

  queued(run: Run): boolean {
    return this.waiting.get(run.sessionId) === run.id;
  }

  /** Reserve synchronously, before the actor can await the session lock. */
  take(run: Run): boolean {
    if (!isAgentCallCommand(run) || this.store.getSession(run.sessionId).origin?.kind !== 'call') return true;
    if (this.running.size >= this.parallel) {
      this.waiting.set(run.sessionId, run.id);
      return false;
    }
    this.running.set(run.id, { sessionId: run.sessionId, reserved: true });
    return true;
  }

  /** A drain or a lost race under the lock may leave the run queued without a store event. */
  workerDone(runId: string): void {
    if (this.running.get(runId)?.reserved) this.release(runId);
  }

  private changed(run: Run): void {
    if (!isAgentCallCommand(run)) return;
    const life = lifecycleOf(run);
    // A queued run may still be awaiting the lock, or have been returned by a failed send-now.
    if (life?.ingress.kind === 'queued') {
      if (!this.running.get(run.id)?.reserved) this.release(run.id);
      return;
    }
    if (this.queued(run)) this.waiting.delete(run.sessionId);
    const executing = life?.role === 'message' && (life.ingress.kind === 'preparing' || life.ingress.kind === 'fenced'
      || executionOfLifecycle(life)?.kind === 'running');
    const session = executing && this.store.findSession(run.sessionId);
    if (session && session.origin?.kind === 'call' && session.state !== 'waiting') {
      this.running.set(run.id, { sessionId: run.sessionId, reserved: false });
    } else {
      this.release(run.id);
    }
  }

  forget(sessionId: string): void {
    this.waiting.delete(sessionId);
    for (const [id, entry] of this.running) if (entry.sessionId === sessionId) this.release(id);
  }

  private release(runId: string): void {
    if (!this.running.delete(runId) || !this.waiting.size || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      for (const id of this.waiting.keys()) {
        if (this.running.size >= this.parallel) break;
        this.waiting.delete(id);
        this.wake(id);
      }
    });
  }

  close(): void {
    for (const off of this.off) off();
    this.waiting.clear();
    this.running.clear();
  }
}
