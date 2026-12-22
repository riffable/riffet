import type { IDisposable, Terminal } from '@xterm/xterm';
import type { WebglAddon } from '@xterm/addon-webgl';
import { TERMINAL_ACK_CHARS } from '@contracts';

// SwiftShader can advertise WebGL2 even with failIfMajorPerformanceCaveat. Its
// software canvas stalls large grids on scroll. Probe once and release the context.
let accelerated: boolean | undefined;
function hasAcceleratedWebgl(): boolean {
  if (accelerated !== undefined) return accelerated;
  const gl = document.createElement('canvas').getContext('webgl2', { failIfMajorPerformanceCaveat: true });
  if (!gl) { accelerated = false; return false; }
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  accelerated = !info || !String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)).includes('SwiftShader');
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  return accelerated;
}

export const canUseWebgl = () => !/CriOS|FxiOS|Android|Mobile/.test(navigator.userAgent)
  && !window.matchMedia('(pointer: coarse)').matches
  && typeof WebGL2RenderingContext !== 'undefined' && hasAcceleratedWebgl();

export function disposeWebgl(addon: WebglAddon): void {
  try { addon.dispose(); } catch { /* xterm may already have disposed a lost renderer */ }
}

/**
 * xterm's DOM renderer clears its rows on RIS, then paints in a later frame. Keep just
 * the visible rows until the replacement is painted. WebGL retains its previous canvas.
 * A subscription owns at most one copy, including across overlapping resize snapshots.
 */
export function trackTerminalPaint(onReady: () => void) {
  let first = true;
  let reveal: IDisposable | undefined;
  let previous: HTMLElement | undefined;
  let original: HTMLElement | undefined;
  const dispose = () => {
    reveal?.dispose();
    reveal = undefined;
    if (original) original.style.visibility = '';
    original = undefined;
    previous?.remove();
    previous = undefined;
  };
  return {
    queueHistory(term: Terminal, data: string): string {
      reveal?.dispose();
      reveal = undefined;
      if (!first && !previous) {
        const rows = term.element?.querySelector<HTMLElement>('.xterm-rows');
        if (rows) {
          previous = rows.cloneNode(true) as HTMLElement;
          previous.classList.add('absolute', 'inset-0');
          rows.after(previous);
          original = rows;
          rows.style.visibility = 'hidden';
        }
      }
      // xterm can yield between writes, never inside one. Keep the last block with
      // the caller so scroll restoration and the ack run after the whole seed.
      if (!first && !previous) return data;
      let from = 0;
      while (data.length - from > TERMINAL_ACK_CHARS) {
        term.write(data.slice(from, from + TERMINAL_ACK_CHARS));
        from += TERMINAL_ACK_CHARS;
      }
      return data.slice(from);
    },
    complete(term: Terminal) {
      if ((!first && !previous) || reveal) return;
      reveal = term.onRender(() => {
        dispose();
        if (first) onReady();
        first = false;
      });
      term.refresh(0, term.rows - 1);
    },
    dispose,
  };
}
