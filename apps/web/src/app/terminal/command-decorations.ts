import type { IDecoration, IMarker, ITheme, Terminal } from '@xterm/xterm';

type CommandState = 'prompt' | 'running' | 'completed' | 'failed';

interface PromptEntry {
  marker: IMarker;
  decoration?: IDecoration;
  element?: HTMLElement;
  state: CommandState;
  exitCode?: number;
}

const MAX_PROMPT_MARKERS = 500;

/**
 * Tracks OSC 133 shell prompt markers for Cmd+Up/Down navigation and paints unobtrusive
 * VS Code-style left-gutter status dots plus failed-command overview-ruler ticks.
 * Purely client-side decorations: never mutates the PTY or VT cell grid.
 */
export function trackCommandDecorations(
  term: Terminal,
  getPalette: () => ITheme,
  enabled: boolean,
) {
  const entries: PromptEntry[] = [];

  const applyDotStyle = (entry: PromptEntry) => {
    const el = entry.element;
    if (!el) return;
    el.dataset.state = entry.state;
    const palette = getPalette();
    const color = entry.state === 'failed'
      ? (palette.red ?? '#ef4444')
      : entry.state === 'running'
        ? (palette.blue ?? palette.cyan ?? palette.foreground ?? 'currentColor')
        : (palette.brightBlack ?? palette.foreground ?? 'currentColor');
    el.style.setProperty('--riffet-cmd-dot', color);
    if (entry.exitCode !== undefined && entry.state === 'failed') {
      el.title = `exit ${entry.exitCode}`;
    } else {
      el.removeAttribute('title');
    }
  };

  const attachDecoration = (entry: PromptEntry, withRuler: boolean) => {
    if (!enabled) return;
    entry.decoration?.dispose();
    const palette = getPalette();
    const decoration = term.registerDecoration({
      marker: entry.marker,
      anchor: 'left',
      width: 1,
      height: 1,
      ...(withRuler && entry.state === 'failed' ? {
        overviewRulerOptions: {
          color: palette.red ?? '#ef4444',
          position: 'left',
        },
      } : {}),
    });
    if (!decoration) return;
    entry.decoration = decoration;
    decoration.onRender((element) => {
      element.classList.add('riffet-terminal-cmd-gutter');
      entry.element = element;
      applyDotStyle(entry);
    });
  };

  const prune = () => {
    let write = 0;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      if (entry.marker.line >= 0) {
        entries[write++] = entry;
      } else {
        entry.decoration?.dispose();
        entry.marker.dispose();
      }
    }
    entries.length = write;
  };

  const onPromptStart = () => {
    const currentLine = term.buffer.active.baseY + term.buffer.active.cursorY;
    const last = entries[entries.length - 1];
    if (last && last.marker.line === currentLine) return;
    const marker = term.registerMarker(0);
    if (!marker) return;
    const entry: PromptEntry = { marker, state: 'prompt' };
    entries.push(entry);
    attachDecoration(entry, false);
    if (entries.length > MAX_PROMPT_MARKERS) {
      const evicted = entries.splice(0, entries.length - MAX_PROMPT_MARKERS);
      for (const item of evicted) {
        item.decoration?.dispose();
        item.marker.dispose();
      }
    }
  };

  const onCommandStart = () => {
    const last = entries[entries.length - 1];
    if (!last || last.marker.line < 0) return;
    last.state = 'running';
    applyDotStyle(last);
  };

  const onCommandEnd = (exitCode?: number) => {
    const last = entries[entries.length - 1];
    if (!last || last.marker.line < 0) return;
    last.exitCode = exitCode;
    last.state = exitCode !== undefined && exitCode !== 0 ? 'failed' : 'completed';
    if (last.state === 'failed') {
      // Re-register with an overview ruler tick so failed commands stand out in 10k scrollback.
      attachDecoration(last, true);
    } else {
      applyDotStyle(last);
    }
  };

  const jumpPrompt = (direction: -1 | 1): boolean => {
    prune();
    if (!entries.length) return false;
    const currentLine = term.buffer.active.viewportY;
    if (direction < 0) {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i]!.marker.line < currentLine) {
          term.scrollToLine(entries[i]!.marker.line);
          return true;
        }
      }
    } else {
      for (let i = 0; i < entries.length; i += 1) {
        if (entries[i]!.marker.line > currentLine) {
          term.scrollToLine(entries[i]!.marker.line);
          return true;
        }
      }
    }
    return false;
  };

  const refreshTheme = () => {
    for (const entry of entries) applyDotStyle(entry);
  };

  const reset = () => {
    for (const entry of entries) {
      entry.decoration?.dispose();
      entry.marker.dispose();
    }
    entries.length = 0;
  };

  return {
    onPromptStart,
    onCommandStart,
    onCommandEnd,
    jumpPrompt,
    refreshTheme,
    reset,
    dispose: reset,
  };
}
