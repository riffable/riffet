import { AppError } from '../errors.js';
import type { Store } from '../store.js';
import { fingerprint } from './shared.js';

interface Execution {
  updatedAt: string;
  attempts: { id: string; status: string; supersededAt?: string }[];
}

interface Records<T> {
  byRequest(requestId: string): { run: T; fingerprint: string } | undefined;
  get(id: string): T | undefined;
  activeCount(): number;
  active(): T[];
  insert(run: T, fingerprint: string): void;
  update(run: T, active: boolean): void;
}

/**
 * Durable transitions shared by resumable jobs. The owner supplies the record layout and
 * advancement rule. No asynchronous side effects inside a transition: persist the attempt
 * first, dispatch with its stable identity after commit, then attach the receipt to it.
 */
export class DurableExecution<T extends Execution> {
  constructor(
    private readonly store: Pick<Store, 'transaction'>,
    private readonly records: Records<T>,
    private readonly policy: { maxActive: number; active(run: T): boolean; advance(run: T): void },
  ) {}

  get(id: string): T {
    const run = this.records.get(id);
    if (!run) throw new AppError('NOT_FOUND', 'Execution not found', 404);
    return run;
  }

  active(): T[] { return this.records.active(); }

  private ensureCapacity(): void {
    if (this.records.activeCount() >= this.policy.maxActive) throw new AppError('CALL_LIMIT', 'Too many active executions', 429);
  }

  /** Resolve references only after deduplicating. A retry must never pick a newer version. */
  create(requestId: string, input: unknown, build: () => T): T {
    return this.store.transaction(() => {
      const hash = fingerprint(input);
      const prior = this.records.byRequest(requestId);
      if (prior) {
        if (prior.fingerprint !== hash) throw new AppError('REQUEST_ID_CONFLICT', 'Request already used for another execution', 409);
        return prior.run;
      }
      this.ensureCapacity();
      const run = build();
      this.records.insert(run, hash);
      return run;
    });
  }

  update(id: string, mutate: (run: T) => void | false): T {
    return this.store.transaction(() => {
      const run = this.get(id);
      const wasActive = this.policy.active(run);
      if (mutate(run) === false) return run;
      this.policy.advance(run);
      const active = this.policy.active(run);
      if (!wasActive && active) this.ensureCapacity();
      run.updatedAt = new Date().toISOString();
      this.records.update(run, active);
      return run;
    });
  }

  /** Superseded, stopped or settled attempts cannot advance the job even if their receipts arrive late. */
  receive(id: string, attemptId: string, apply: (attempt: T['attempts'][number], run: T) => void | false): T {
    return this.update(id, run => {
      const attempt = run.attempts.find(a => a.id === attemptId);
      if (!attempt || attempt.status !== 'running' || attempt.supersededAt) return false;
      return apply(attempt, run);
    });
  }
}
