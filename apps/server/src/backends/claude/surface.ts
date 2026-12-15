import {
  SurfaceSession,
  type SurfaceBinding,
  type SurfaceResolveOptions,
  type SurfaceWatchOptions,
  type SurfaceWatchSubscriptionOptions,
  type TerminalSurfaceFrame,
} from '@riffet/plugin-api/kit';
import type { TerminalInfo } from '../../../../../packages/contracts/src/index.js';
import { CLAUDE_SURFACE_PROFILE, claudeStringFrame } from '../../adapters/cli/claude-code.js';
import type { TerminalInteractionControl } from '../../terminal/service.js';
import type { NativeBackendHost } from '../types.js';

type SurfaceTerminal = Pick<TerminalInfo, 'id' | 'epoch'>;

/** Reads one pane for one Claude runtime via `SurfaceSession`. Fallback captures carry no cursor or stream evidence. */
export class ClaudeSurfaceReader {
  private readonly session: SurfaceSession;
  private missingFrameId = 0;

  constructor(terminal: NativeBackendHost['terminal'], private readonly nativeTurnOpen: () => boolean) {
    this.session = new SurfaceSession(terminal, CLAUDE_SURFACE_PROFILE, { allowPlainPlaceholder: true });
  }

  capture(terminal: SurfaceTerminal, options: { fresh?: boolean } = {}, control?: TerminalInteractionControl): Promise<TerminalSurfaceFrame | undefined> {
    return this.session.capture(terminal, { fresh: options.fresh ?? false, control });
  }

  resolve(frame: TerminalSurfaceFrame | undefined, terminal: SurfaceTerminal, observe = false, bashComposer = false) {
    // Claude's profile uses the leading ! to distinguish the explicitly requested Bash composer.
    const options = { observe, nativeTurnOpen: this.nativeTurnOpen(), expectedOwnedText: bashComposer ? '!' : undefined };
    if (frame) return this.session.resolve(frame, terminal, options);
    const current = claudeStringFrame('', {
      terminalId: terminal.id, paneId: terminal.id, epoch: terminal.epoch,
      frameId: ++this.missingFrameId, capturedAt: Date.now(),
    });
    // Leave paneId unset when consulting the tracker so intermittent capture failures keep the prior
    // pane's unknown-escalation window, and use a distinct streamId so comparison interrupts cleanly.
    const missing = { ...current, paneId: undefined as unknown as string, streamId: 'missing' };
    const { reading } = this.session.resolve(missing, terminal, options);
    return { frame: current, reading };
  }

  observePushed(frame: TerminalSurfaceFrame, binding: SurfaceBinding, options: SurfaceResolveOptions = {}) {
    return this.session.observePushed(frame, binding, { nativeTurnOpen: this.nativeTurnOpen(), ...options });
  }

  get isInteracting(): boolean { return this.session.isInteracting; }

  withInteraction<T>(fn: () => Promise<T>): Promise<T> {
    return this.session.withInteraction(fn);
  }

  createWake(terminalId: string, options?: SurfaceWatchOptions) {
    return this.session.createWake(terminalId, options);
  }

  watch(
    terminalId: string,
    onFrame: (frame: TerminalSurfaceFrame, reason?: string) => void,
    options?: SurfaceWatchSubscriptionOptions,
  ): () => void {
    return this.session.watch(terminalId, onFrame, options);
  }

  reset(): void { this.session.reset(); }

  dispose(): void { this.session.dispose(); }
}
