import { redactSensitiveText, stripTerminalSequences } from '@riffet/plugin-api/kit';

/** What a Grok Build pane shows (docs/GROK.md §2 "TUI"), read from its plain text. */
export interface GrokScreen {
  /** The framed composer and its footer are both on screen. Narrow panes omit the shortcuts hint. */
  ready: boolean;
  /** The text after the prompt glyph of the composer; undefined without a composer. */
  draft?: string;
  /** `Ctrl+c:cancel` in the footer or a spinner line ending in `[stop]`. */
  busy: boolean;
  /** An approval card (`┃  ›`). */
  approval: boolean;
  /** `▾ Queued`: Grok holds a message of its own. */
  queued: boolean;
  /** The folder trust dialog, which `--trust` should have skipped. */
  trust: boolean;
}

const COMPOSER = /^\s*│\s*❯(.*?)│?\s*$/;
const TRUST = 'Do you trust the contents of this directory?';

export function readGrokScreen(raw: string | undefined): GrokScreen {
  const lines = stripTerminalSequences(raw ?? '').split('\n');
  let draft: string | undefined;
  let footer = false;
  let busy = false;
  let approval = false;
  let queued = false;
  for (const line of lines) {
    const composer = COMPOSER.exec(line);
    if (composer) draft = composer[1]!.trim();
    if (line.includes('Ctrl+x:shortcuts') || /\bEnter:send\b/.test(line)) footer = true;
    if (line.includes('Ctrl+c:cancel') || /\[stop\]\s*$/.test(line)) busy = true;
    if (/^\s*┃\s+›/.test(line)) approval = true;
    if (line.includes('▾ Queued')) queued = true;
  }
  return { ready: draft !== undefined && footer, ...(draft !== undefined ? { draft } : {}), busy, approval, queued, trust: lines.some(line => line.includes(TRUST)) };
}

/** Composer at rest: ready, nothing typed, nothing running or waiting. */
export const idleScreen = (screen: GrokScreen) => screen.ready && screen.draft === '' && !screen.busy && !screen.approval && !screen.queued;

export const grokReady = (raw: string) => readGrokScreen(raw).ready;

const ERROR_LINE = /^(?:Cannot\b|Unable to\b|Failed\b|\w*Error:|error:|Unauthorized\b|Not authenticated\b|Invalid API key\b)/i;

/** Why Grok did not come up, from its output; undefined while it just has not drawn yet. */
export function grokStartupError(raw: string): string | undefined {
  const screen = readGrokScreen(raw);
  if (screen.ready) return undefined;
  if (screen.trust) return 'Grok Build is asking to trust this folder';
  const line = stripTerminalSequences(raw).split('\n').map(entry => entry.trim()).find(entry => ERROR_LINE.test(entry));
  return line ? `Grok Build failed to start: ${redactSensitiveText(line).slice(0, 300)}` : undefined;
}
