import { AppError } from '../errors.js';
import type { InteractionTransaction } from './shared.js';

type ExclusiveLock =
  | { kind: 'interaction'; transaction: InteractionTransaction }
  | { kind: 'external' };

interface TerminalLockState {
  exclusive?: ExclusiveLock;
  surfaceMutations: number;
  generation: number;
  waiters: Set<() => void>;
}

export interface TerminalLockHooks {
  isShuttingDown(): boolean;
  isStopping(id: string): boolean;
  onInvalidate?(id: string): void;
}

export function interactionBusyError(): AppError {
  return new AppError('TERMINAL_INTERACTION_BUSY', 'Another operation currently controls this terminal', 409);
}

/**
 * Per-terminal concurrency and surface-generation coordinator.
 *
 * Consolidates exclusive interaction locks, external mutations (`interrupt`/`paste`/`sendKeys`),
 * surface mutations (`resize`, interaction writes/pastes), waiters, and write-generation tracking
 * into a single per-terminal state:
 * - At most one exclusive lock (`interaction` or `external`) is held at a time.
 * - `surfaceGeneration(id)` is suppressed while shutting down, stopping, holding an `external`
 *   lock, or running any `withSurfaceMutation` (so `SurfaceFrameCache` never caches mid-write),
 *   while an `interaction` lock alone still permits `control.surfaceFrame()` between writes.
 * - Completing a mutation bumps the generation and invokes `onInvalidate` automatically.
 */
export class TerminalLock {
  private readonly states = new Map<string, TerminalLockState>();

  constructor(private readonly hooks: TerminalLockHooks) {}

  private ensure(id: string): TerminalLockState {
    let state = this.states.get(id);
    if (!state) {
      state = { surfaceMutations: 0, generation: 0, waiters: new Set() };
      this.states.set(id, state);
    }
    return state;
  }

  /** Whether an exclusive operation (`interaction` or `external` mutation) currently holds `id`. */
  isBusy(id: string): boolean {
    return this.states.get(id)?.exclusive !== undefined;
  }

  /** Throws `TERMINAL_INTERACTION_BUSY` if `id` is stopping or held by an exclusive operation. */
  assertIdle(id: string): void {
    if (this.hooks.isStopping(id) || this.isBusy(id)) {
      throw interactionBusyError();
    }
  }

  /** Waits until no exclusive operation holds `id` (re-checks on wakeup so callers need no spin loop). */
  async waitUntilFree(id: string): Promise<void> {
    while (this.isBusy(id)) {
      const state = this.ensure(id);
      await new Promise<void>(resolve => {
        state.waiters.add(resolve);
      });
    }
  }

  /** Current write generation for screen-read caching. */
  generation(id: string): number {
    return this.states.get(id)?.generation ?? 0;
  }

  /**
   * Current write generation for `SurfaceFrameCache`, or `undefined` while shutting down,
   * stopping, or mutating the terminal surface.
   */
  surfaceGeneration(id: string): number | undefined {
    if (this.hooks.isShuttingDown() || this.hooks.isStopping(id)) return undefined;
    const state = this.states.get(id);
    if (state && (state.surfaceMutations > 0 || state.exclusive?.kind === 'external')) return undefined;
    return state?.generation ?? 0;
  }

  /** Advances the write generation and notifies cache invalidation hooks. */
  bumpSurfaceGeneration(id: string): void {
    const state = this.ensure(id);
    state.generation += 1;
    this.hooks.onInvalidate?.(id);
  }

  /** Whether `transaction` is the currently active interaction on `id`. */
  isCurrentInteraction(id: string, transaction: InteractionTransaction): boolean {
    const exclusive = this.states.get(id)?.exclusive;
    return exclusive?.kind === 'interaction' && exclusive.transaction === transaction;
  }

  /** Runs `fn` under an exclusive `interaction` lock, releasing and waking waiters on completion. */
  async withInteraction<T>(id: string, transaction: InteractionTransaction, fn: () => Promise<T>): Promise<T> {
    if (this.isBusy(id)) throw interactionBusyError();
    const state = this.ensure(id);
    const lock: ExclusiveLock = { kind: 'interaction', transaction };
    state.exclusive = lock;
    try {
      const client = transaction.runtime.mux;
      if (client?.supportsInputLease) transaction.lease = await client.acquireInput();
      try {
        return await fn();
      } finally {
        const lease = transaction.lease;
        if (lease && !client.isClosed) {
          // Preserve the original operation result even if the host expired the lease.
          await client.requestJson('release_input', { leaseId: lease.leaseId }).catch(() => undefined);
        }
      }
    } finally {
      if (state.exclusive === lock) state.exclusive = undefined;
      this.notifyWaiters(id);
    }
  }

  /** Runs `fn` under an exclusive `external` mutation lock (`interrupt`, `paste`, `sendKeys`). */
  async withExternalMutation<T>(id: string, fn: () => Promise<T>): Promise<T> {
    this.assertIdle(id);
    const state = this.ensure(id);
    const lock: ExclusiveLock = { kind: 'external' };
    state.exclusive = lock;
    try {
      return await fn();
    } finally {
      this.bumpSurfaceGeneration(id);
      if (state.exclusive === lock) state.exclusive = undefined;
      this.notifyWaiters(id);
    }
  }

  /**
   * Runs a surface-mutating operation (`resize`, interaction `keys`/`paste`).
   * Suppresses `surfaceGeneration` while in flight and bumps generation on completion.
   */
  async withSurfaceMutation<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const state = this.ensure(id);
    state.surfaceMutations += 1;
    try {
      return await fn();
    } finally {
      state.surfaceMutations -= 1;
      this.bumpSurfaceGeneration(id);
    }
  }

  /** Drops per-terminal generation state when a terminal stops (preserves active locks/waiters if any). */
  clear(id: string): void {
    const state = this.states.get(id);
    if (!state) return;
    if (!state.exclusive && state.surfaceMutations === 0 && state.waiters.size === 0) {
      this.states.delete(id);
    } else {
      state.generation = 0;
    }
  }

  private notifyWaiters(id: string): void {
    const state = this.states.get(id);
    if (!state || state.exclusive || state.waiters.size === 0) return;
    const waiters = [...state.waiters];
    state.waiters.clear();
    for (const resolve of waiters) resolve();
  }
}
