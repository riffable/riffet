import { SurfaceTracker, type SurfaceObservationContext, type TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import type { TerminalInfo } from '../../../../../packages/contracts/src/index.js';
import { CLAUDE_SURFACE_PROFILE, claudeStringFrame } from '../../adapters/cli/claude-code.js';
import type { TerminalInteractionControl } from '../../terminal/service.js';
import type { NativeBackendHost } from '../types.js';

type SurfaceTerminal = Pick<TerminalInfo, 'id' | 'epoch'>;

/** Reads one pane for one Claude runtime. Fallback captures carry no cursor or stream evidence. */
export class ClaudeSurfaceReader {
  private readonly tracker = new SurfaceTracker(CLAUDE_SURFACE_PROFILE);
  private fallbackFrameId = 0;

  constructor(private readonly terminal: NativeBackendHost['terminal'], private readonly nativeTurnOpen: () => boolean) {}

  private fallbackFrame(raw: string, terminal: SurfaceTerminal): TerminalSurfaceFrame {
    return claudeStringFrame(raw, {
      terminalId: terminal.id, paneId: terminal.id, epoch: terminal.epoch,
      frameId: ++this.fallbackFrameId, capturedAt: Date.now(),
    });
  }

  async capture(terminal: SurfaceTerminal, options: { fresh?: boolean } = {}, control?: TerminalInteractionControl): Promise<TerminalSurfaceFrame | undefined> {
    const atomic = control ? control.surfaceFrame?.() : this.terminal.surfaceFrame?.(terminal.id, options);
    if (atomic) {
      const frame = await atomic;
      return frame?.terminalId === terminal.id && frame.epoch === terminal.epoch ? frame : undefined;
    }
    const fallbackOptions = { ...options, styled: true };
    const raw = await (control ? control.screen(fallbackOptions) : this.terminal.screen(terminal.id, fallbackOptions));
    return raw === undefined ? undefined : this.fallbackFrame(raw, terminal);
  }

  resolve(frame: TerminalSurfaceFrame | undefined, terminal: SurfaceTerminal, observe = false, expectedOwnedText?: string) {
    const current = frame ?? this.fallbackFrame('', terminal);
    const context: SurfaceObservationContext = { nativeTurnOpen: this.nativeTurnOpen(), expectedOwnedText, allowPlainPlaceholder: true };
    const reading = !observe ? this.tracker.readCurrent(current, context)
      : frame ? this.tracker.observe(current, context) : this.tracker.observeMissing(terminal.id, terminal.epoch, current.capturedAt);
    return { frame: current, reading };
  }

  reset(): void { this.tracker.reset(); }
}
