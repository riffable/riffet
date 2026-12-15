import type { SurfaceReading, TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import type { NativeStatus, Session } from '../../../../../packages/contracts/src/index.js';
import { recordCompatSignal, recordSurfaceUnknown } from '../../compat-signals.js';
import { AppError } from '../../errors.js';
import { admit, type AdmissionRejection } from './admission.js';
import { backendId, canUnwindLocalOverlay, type ClaudeScreenState } from './launch.js';
import type { ClaudeProcess } from './session-state.js';

type SurfaceOperation = 'send' | 'reconfigure' | 'interrupt';
type SurfaceSnapshot = Pick<ClaudeScreenState, 'terminalId' | 'epoch' | 'keyboard' | 'foreground' | 'background' | 'draft' | 'draftKind' | 'overlayDisposition' | 'escalationReady' | 'reason' | 'unknownSince'> & {
  unwindable?: boolean;
};

interface ClaudeSurfaceObservationDeps {
  terminalId(): string | undefined;
  cliVersion(): string | undefined;
  disposed(): boolean;
  process(): ClaudeProcess;
  nativeTurnOpen(): boolean;
  hasQueuedRun(): boolean;
  journalTurnId(): string | undefined;
  turnSeq(): number;
  session(): Session;
  getSession(id: string): Session;
  status(): NativeStatus;
  setStatus(status: NativeStatus, recheckDelivery: boolean, surfaceChanged: boolean): void;
}

export class ClaudeSurfaceObservation {
  private surface?: SurfaceSnapshot;
  private sampledUnknown?: string;
  private sampledSuspectDraft?: string;
  private decisionScope?: string;
  private readonly surfaceDecisions = new Map<SurfaceOperation, string>();

  constructor(private readonly deps: ClaudeSurfaceObservationDeps) {}

  clearSurface(): void { this.surface = undefined; }
  clearDecision(op: SurfaceOperation): void { this.surfaceDecisions.delete(op); }

  private scope(): string {
    return JSON.stringify([this.deps.terminalId(), this.deps.turnSeq()]);
  }

  private decisions(): Map<SurfaceOperation, string> {
    const scope = this.scope();
    if (scope !== this.decisionScope) {
      this.surfaceDecisions.clear();
      this.decisionScope = scope;
    }
    return this.surfaceDecisions;
  }

  boundSurface(): SurfaceSnapshot | undefined {
    return this.surface?.terminalId === this.deps.terminalId() ? this.surface : undefined;
  }

  sendSurfaceAdmission(surface: SurfaceSnapshot | undefined) {
    return admit({
      op: 'send',
      stage: 'observed',
      process: this.deps.process(),
      nativeTurnOpen: this.deps.nativeTurnOpen(),
      surface,
    });
  }

  recordUnknown(frame: TerminalSurfaceFrame, reading: SurfaceReading): void {
    if (this.deps.disposed() || frame.terminalId !== this.deps.terminalId()) return;
    const sample = JSON.stringify([this.scope(), frame.epoch, reading.unknownSince]);
    if (this.sampledUnknown === sample) return;
    if (!this.deps.nativeTurnOpen() && !this.deps.hasQueuedRun() && !this.deps.getSession(this.deps.session().id).configPending) return;
    this.sampledUnknown = sample;
    recordSurfaceUnknown(frame, reading, { backendId, profileId: backendId, cliVersion: this.deps.cliVersion() },
      this.decisions().get('reconfigure')?.startsWith('surface_unknown:'));
  }

  recordSuspectDraft(frame: TerminalSurfaceFrame, reading: SurfaceReading): void {
    if (this.deps.disposed() || frame.terminalId !== this.deps.terminalId()) return;
    if (!this.deps.hasQueuedRun() && !this.deps.getSession(this.deps.session().id).configPending) return;
    const sample = JSON.stringify([this.scope(), frame.epoch, frame.cursorX, frame.cursorY, reading.draftText?.length ?? 0]);
    if (this.sampledSuspectDraft === sample) return;
    this.sampledSuspectDraft = sample;
    recordSurfaceUnknown(frame, reading, {
      backendId, profileId: backendId, cliVersion: this.deps.cliVersion(), op: 'observe', stage: 'composer_draft',
    });
  }

  observeSurface(surface: ClaudeScreenState): void {
    if (!surface.escalationReady) this.sampledUnknown = undefined;
    if (surface.draftKind !== 'foreignDraft') this.sampledSuspectDraft = undefined;
    const previous = this.surface;
    const { terminalId, epoch, keyboard, foreground, background, draft, draftKind, overlayDisposition, escalationReady, reason, unknownSince } = surface;
    const unwindable = canUnwindLocalOverlay(surface);
    this.surface = { terminalId, epoch, keyboard, foreground, background, draft, draftKind, overlayDisposition, unwindable, escalationReady, reason, unknownSince };
    const changed = previous?.terminalId !== terminalId || previous.epoch !== epoch || previous.keyboard !== keyboard
      || previous.foreground !== foreground || previous.background !== background || previous.draftKind !== draftKind
      || previous.overlayDisposition !== overlayDisposition || previous.unwindable !== unwindable
      || previous.escalationReady !== escalationReady || previous.reason !== reason;
    const decision = this.sendSurfaceAdmission(this.surface);
    const blocked = decision.allow ? undefined : decision.reason;
    // The queue can change while the same obstruction stays on screen.
    if (!changed && blocked !== 'composer_draft' && blocked !== 'surface_unknown' && background !== 'unknown') return;
    if (changed && !decision.allow && this.deps.hasQueuedRun()) this.logSurface('send', decision);
    if (changed && decision.allow) this.surfaceDecisions.delete('send');
    const reopened = changed && decision.allow && !decision.defer
      && !this.sendSurfaceAdmission(previous).allow;
    this.deps.setStatus(this.deps.status(), reopened && this.deps.hasQueuedRun(), changed);
  }

  logSurface(op: SurfaceOperation, decision: AdmissionRejection, surface = this.boundSurface()): void {
    this.writeSurfaceLog(op, decision.reason, surface);
  }

  logSubmitBlock(reason: string, frame?: TerminalSurfaceFrame, reading?: SurfaceReading): void {
    // The send owns deduplication for this paste. The diagnostics store owns redaction and retention.
    this.writeSurfaceLog('enter', reason, frame && reading && {
      epoch: frame.epoch, keyboard: reading.keyboard, foreground: reading.foreground,
      background: reading.background, draftKind: reading.draft, reason: reading.reason,
    });
    if (frame && reading) {
      recordSurfaceUnknown(frame, reading, { backendId, profileId: backendId, cliVersion: this.deps.cliVersion() }, true);
    }
  }

  private writeSurfaceLog(op: SurfaceOperation | 'enter', reason: string,
    surface: Pick<SurfaceSnapshot, 'epoch' | 'keyboard' | 'foreground' | 'background' | 'draftKind' | 'reason'> | undefined = op === 'enter' ? undefined : this.boundSurface()): void {
    if (op !== 'enter') {
      const decisions = this.decisions();
      const verdict = `${reason}:${surface?.reason ?? ''}`;
      if (decisions.get(op) === verdict) return;
      decisions.set(op, verdict);
    }
    // A configuration hold is reported immediately. Sampling the same hold at its deadline does not count it twice.
    if (op === 'reconfigure' && (reason === 'background_unknown' || reason === 'surface_unknown' && !this.sampledUnknown)) {
      recordCompatSignal(backendId, 'surface-unknown', this.deps.cliVersion());
    }
    if (op === 'reconfigure') recordCompatSignal(backendId, 'reconfigure-blocked', this.deps.cliVersion());
    let session = this.deps.session();
    try { session = this.deps.getSession(session.id); } catch { /* Closing runtimes still log their last binding. */ }
    console.info(`[claude-surface] ${JSON.stringify({
      session: session.id, op, decision: 'blocked', reason,
      surface: { epoch: surface?.epoch ?? null, keyboard: surface?.keyboard ?? 'unknown',
        foreground: surface?.foreground ?? 'unknown', background: surface?.background ?? 'unknown',
        draft: surface?.draftKind ?? 'unknown', reason: surface?.reason, },
      ...(op === 'enter' ? { nativeTurnOpen: this.deps.nativeTurnOpen() } : {}),
      journal: { openTurn: this.deps.journalTurnId() ?? null, turnSeq: this.deps.turnSeq() },
      config: { pending: Boolean(session.configPending), rev: session.configRevision ?? 0 },
    })}`);
  }

  logSurfaceFailure(op: 'send' | 'interrupt', error: unknown): void {
    const code = error instanceof AppError ? error.code : '';
    const reason = /^[A-Z_]+$/.test(code) ? code.toLowerCase() : 'operation_failed';
    const previous = this.decisions().get(op);
    if (op === 'send' && previous && ['cli_busy', 'cli_interaction_required'].includes(reason)) return;
    this.writeSurfaceLog(op, reason);
  }
}
