import type {
  NativeInteraction, NativeInteractionResponse, NativeInteractionResult, NativeStatus, Session,
} from '../../../../../packages/contracts/src/index.js';
import type { TerminalSurfaceFrame } from '../../../../../packages/plugin-api/src/kit/surface-grid.js';
import { NativeInteractions, type DialogTerminal, type NativeInteractionGuard, type ScreenAnswerFollowup } from '../../agent-host/interactions.js';

/**
 * Terminal dialogs for sessions whose driver owns the conversation.
 *
 * Cursor's driver parses its own screen. Claude Code and Codex are protocol-first, yet each still
 * draws blocking screens that no protocol request describes — startup trust, hook review, plan
 * approval — and the workbench runs their real TUI. This observer reads those terminals, lifts a
 * recognized dialog into the same interaction shape the web already renders, and answers it by
 * driving the CLI's own keys.
 *
 * A driver's request wins unless that driver can hand this very decision to the visible menu.
 */

/** Fallback poll cadence when `watchSurface` is unavailable (legacy tmux / unit test stubs). */
const FALLBACK_POLL_MS = 1500;
/** Slow rebind check while waiting for a session to bind or rebind its terminal under `watchSurface`. */
const WATCH_REBIND_MS = 1500;

interface DialogWatchEntry {
  timer?: NodeJS.Timeout;
  unwatch?: () => void;
  watchedTerminalId?: string;
  pushGeneration: number;
  idleTicks: number;
}

export class TerminalDialogObserver {
  private readonly interactions: NativeInteractions;
  private readonly dialogs = new Map<string, NativeInteraction>();
  private readonly bindings = new Map<string, { terminalId: string; epoch?: number; frameId?: number }>();
  private readonly pumps = new Map<string, DialogWatchEntry>();

  /**
   * `endorses` lets a driver refuse a dialog it has no reason to believe is blocking its CLI: a menu
   * recognized by shape alone is also what a suggestion or a quoted option list looks like, and a card
   * for one that is not waiting can never be answered.
   */
  constructor(
    private readonly terminal: DialogTerminal,
    private readonly endorses?: (session: Session, dialog: NativeInteraction) => boolean,
    private readonly handoff?: (session: Session, request: NativeInteraction, dialog: NativeInteraction) => (() => boolean) | undefined,
  ) {
    this.interactions = new NativeInteractions(terminal);
  }

  /** A remembered dialog is only current while its driver still endorses it. */
  current(session: Session): NativeInteraction | undefined {
    return this.cachedDialog(session);
  }

  ownsInteraction(id: string): boolean { return this.interactions.ownsInteraction(id); }

  replay(session: Session, response: NativeInteractionResponse): Promise<NativeInteractionResult> | undefined {
    return this.interactions.replay(session, response);
  }

  /** Capture ownership before awaiting a terminal read. Direct API reads can outlive
   * their binding even when nobody has subscribed to this session. */
  private bindingFor(sessionId: string, terminalId: string) {
    let binding = this.bindings.get(sessionId);
    if (binding?.terminalId !== terminalId) {
      this.dialogs.delete(sessionId);
      binding = { terminalId };
      this.bindings.set(sessionId, binding);
    }
    return binding;
  }

  /** A takeover invalidates old keys even when the first capture fails. Frame numbers
   * are ordered only within an epoch. */
  private acceptBinding(sessionId: string, terminalId: string, epoch: number, frameId?: number): boolean {
    const binding = this.bindingFor(sessionId, terminalId);
    if (binding.epoch !== undefined && epoch < binding.epoch) return false;
    if (epoch !== binding.epoch) {
      this.dialogs.delete(sessionId);
      binding.epoch = epoch;
      binding.frameId = undefined;
    }
    if (frameId === undefined) return true;
    if (binding.frameId !== undefined && frameId < binding.frameId) return false;
    binding.frameId = frameId;
    return true;
  }

  private observeFrame(session: Session, frame: TerminalSurfaceFrame): NativeInteraction | undefined {
    if (!session.terminalId || session.archivedAt || frame.terminalId !== session.terminalId
      || !this.acceptBinding(session.id, frame.terminalId, frame.epoch, frame.frameId)) return this.cachedDialog(session);
    if (frame.paneDead || frame.passwordInput) {
      this.dialogs.delete(session.id);
      if (!frame.paneDead) this.interactions.observeFrame(frame, { id: frame.terminalId, epoch: frame.epoch });
      return undefined;
    }
    if (frame.paneInMode || frame.truncated || frame.grid.truncated || frame.cols !== frame.grid.cols || frame.rows !== frame.grid.rows) {
      return this.cachedDialog(session);
    }
    const observed = this.interactions.observeFrame(frame, { id: frame.terminalId, epoch: frame.epoch })?.interaction;
    const dialog = observed && (this.endorses?.(session, observed) ?? true) ? observed : undefined;
    if (dialog) this.dialogs.set(session.id, dialog);
    else this.dialogs.delete(session.id);
    return dialog;
  }

  /**
   * Read the session's terminal once and remember what it shows. An unreadable screen keeps the
   * previous answer: a capture that failed is not evidence that the dialog went away.
   */
  async refresh(session: Session): Promise<NativeInteraction | undefined> {
    if (!session.terminalId || session.archivedAt) {
      this.dialogs.delete(session.id);
      this.bindings.delete(session.id);
      return undefined;
    }
    const owner = this.pumps.get(session.id);
    const binding = this.bindingFor(session.id, session.terminalId);
    const current = () => this.bindings.get(session.id) === binding
      && (!owner?.watchedTerminalId || owner.watchedTerminalId === session.terminalId);
    const info = await this.terminal.get(session.terminalId).catch(() => undefined);
    if (!current()) return undefined;
    // A failed lookup is not evidence either: only a terminal that is known to be gone drops the
    // dialog, so a transient error cannot flicker a live card away mid-answer.
    if (!info || !this.acceptBinding(session.id, info.id, info.epoch)) return this.cachedDialog(session);
    if (info.state !== 'running' || info.passwordInput) {
      this.dialogs.delete(session.id);
      return undefined;
    }
    if (this.terminal.surfaceFrame) {
      const frame = await this.terminal.surfaceFrame(info.id, { fresh: true }).catch(() => undefined);
      if (!current()) return undefined;
      if (!frame || frame.terminalId !== info.id || frame.epoch !== info.epoch) {
        return this.cachedDialog(session);
      }
      return this.observeFrame(session, frame);
    }
    const screen = await this.terminal.screen(info.id).catch(() => undefined);
    if (!current()) return undefined;
    if (screen === undefined || !this.acceptBinding(session.id, info.id, info.epoch)) return this.cachedDialog(session);
    const observed = this.interactions.observe(screen, info)?.interaction;
    const dialog = observed && (this.endorses?.(session, observed) ?? true) ? observed : undefined;
    if (dialog) this.dialogs.set(session.id, dialog);
    else this.dialogs.delete(session.id);
    return dialog;
  }

  /** Status, direct reads and submissions must agree on both the card and its answer route. */
  select(session: Session, request?: NativeInteraction): { interaction?: NativeInteraction; release?: () => boolean } {
    if (request && !this.handoff) return { interaction: request };
    const dialog = this.cachedDialog(session);
    if (!request) return { interaction: dialog };
    const release = dialog && this.handoff?.(session, request, dialog);
    return release ? { interaction: dialog, release } : { interaction: request };
  }

  merge(session: Session, status: NativeStatus): NativeStatus {
    // Never resurrect a cached screen dialog onto an offline session whose CLI/terminal already exited.
    if (status.phase === 'offline') return status;
    const { interaction } = this.select(session, status.interaction);
    return interaction && interaction !== status.interaction ? { ...status, phase: 'attention', interaction } : status;
  }

  /**
   * The cached dialog, if the driver still endorses it. A card can outlive the policy that endorsed
   * it: a driver may connect the app-server after the screen was read. Re-check before serving it,
   * so neither a status nor an unreadable-screen fallback can revive a card the driver no longer
   * wants.
   */
  private cachedDialog(session: Session): NativeInteraction | undefined {
    const dialog = this.dialogs.get(session.id);
    if (!dialog) return undefined;
    if (!session.terminalId || session.archivedAt || dialog.terminalId !== session.terminalId || !(this.endorses?.(session, dialog) ?? true)) {
      this.dialogs.delete(session.id);
      return undefined;
    }
    return dialog;
  }

  respond(session: Session, response: NativeInteractionResponse, guard?: NativeInteractionGuard, followup?: ScreenAnswerFollowup, release?: () => boolean): Promise<NativeInteractionResult> {
    return this.interactions.respond(session, response, guard, followup, release);
  }

  /**
   * Keep reading one session while anyone is watching, and report every identity change so the
   * caller can republish its status. Prefers event-driven `watchSurface` on `riffet-mux` and falls
   * back to polling only when `watchSurface` is unavailable (legacy tmux or test stubs).
   */
  watch(sessionId: string, read: () => Session, onChange: () => void): void {
    if (this.pumps.has(sessionId)) return;
    const entry: DialogWatchEntry = { pushGeneration: 0, idleTicks: 0 };
    this.pumps.set(sessionId, entry);

    let reading = false;
    const tick = () => {
      if (reading) return;
      reading = true;
      const previous = this.dialogs.get(sessionId)?.id;
      const startGen = entry.pushGeneration;
      void this.refresh(read())
        .then(dialog => {
          if (this.pumps.get(sessionId) === entry && entry.pushGeneration === startGen && previous !== dialog?.id) onChange();
        })
        .catch(() => undefined)
        .finally(() => { reading = false; });
    };

    const syncSurfaceWatch = (current = read()) => {
      if (!this.terminal.watchSurface || this.pumps.get(sessionId) !== entry) return false;
      const targetId = !current.archivedAt ? current.terminalId : undefined;
      if (!targetId) {
        entry.unwatch?.();
        entry.unwatch = undefined;
        entry.watchedTerminalId = undefined;
        this.bindings.delete(sessionId);
        if (this.dialogs.delete(sessionId)) onChange();
        return false;
      }
      // On legacy tmux or exited terminals `supportsSurfaceWatch` is false: keep the 1500 ms fallback poll running.
      const pushSupported = this.terminal.supportsSurfaceWatch ? this.terminal.supportsSurfaceWatch(targetId) : true;
      if (!pushSupported) {
        entry.unwatch?.();
        entry.unwatch = undefined;
        entry.watchedTerminalId = undefined;
        return false;
      }
      if (targetId === entry.watchedTerminalId) return Boolean(entry.unwatch);
      entry.unwatch?.();
      entry.unwatch = undefined;
      entry.watchedTerminalId = targetId;
      entry.idleTicks = 0;
      entry.unwatch = this.terminal.watchSurface(targetId, frame => {
        if (this.pumps.get(sessionId) !== entry) return;
        const previous = this.dialogs.get(sessionId)?.id;
        const dialog = this.observeFrame(read(), frame);
        entry.pushGeneration += 1;
        entry.idleTicks = 0;
        if (previous !== dialog?.id) onChange();
      }, { mode: 'sync_or_quiet', quietMs: 80, maxIntervalMs: 300, deltaOnly: true });
      tick();
      return true;
    };

    // Read once now: a page that opens onto an already-blocked CLI should not wait a full interval.
    if (this.terminal.watchSurface) {
      if (!syncSurfaceWatch()) tick();
      const timer = setInterval(() => {
        // When `watchSurface` is active for the current terminal, skip rapid capture polling;
        // verify terminal rebinding and active-dialog endorsement in memory, and keep a 7.5 s
        // low-frequency safety net so terminal exits or transient watch drops self-heal.
        const current = read();
        const hasWatch = syncSurfaceWatch(current);
        if (!hasWatch) {
          entry.idleTicks = 0;
          tick();
          return;
        }
        if (this.dialogs.has(sessionId) && !this.cachedDialog(current)) {
          onChange();
        }
        if (entry.watchedTerminalId === current.terminalId && ++entry.idleTicks < 5) {
          return;
        }
        entry.idleTicks = 0;
        tick();
      }, WATCH_REBIND_MS);
      timer.unref();
      entry.timer = timer;
      return;
    }

    tick();
    const timer = setInterval(tick, FALLBACK_POLL_MS);
    // An idle workbench must still be able to exit while a pump is alive.
    timer.unref();
    entry.timer = timer;
  }

  release(sessionId: string): void {
    const entry = this.pumps.get(sessionId);
    if (entry) {
      if (entry.timer) clearInterval(entry.timer);
      entry.unwatch?.();
      this.pumps.delete(sessionId);
    }
    this.dialogs.delete(sessionId);
    this.bindings.delete(sessionId);
  }

  releaseAll(): void {
    for (const sessionId of [...this.pumps.keys()]) this.release(sessionId);
    this.dialogs.clear();
    this.bindings.clear();
  }
}
