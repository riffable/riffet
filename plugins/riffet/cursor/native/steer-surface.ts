import { navigateSurface, readSurface, type SurfaceNavigationGraph, type SurfaceNodeMatch, type TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import { CURSOR_SURFACE_PROFILE, cursorComposerEmpty, inspectCursorSurface, type CursorSurface } from './screen.js';

// The regular send path also accepts an unstyled placeholder. An automation commit needs
// Cursor's placeholder styling, in case a human typed the same words into the draft.
const STEER_PROFILE = { ...CURSOR_SURFACE_PROFILE, unstyledPlaceholder: undefined };
const VERIFIED_CURSOR_STEER_BUILDS = ['2026.12.02-5c6ebdc'] as const;

type Node = 'draft' | 'shortDraft' | 'queued' | 'promoting' | 'empty';
type Step = 'queue' | 'promote' | 'clear-draft';

export function isCursorSteerBuildVerified(version: string | undefined): boolean {
  return VERIFIED_CURSOR_STEER_BUILDS.some(build => build === version);
}

function steerVersions(version: string | undefined) {
  return VERIFIED_CURSOR_STEER_BUILDS.filter(build => build === version)
    .map(build => ({ minimum: build, testedThrough: build }));
}

function composer(frame: TerminalSurfaceFrame) {
  if (!frame.grid.styleAvailable) return undefined;
  const surface = inspectCursorSurface(frame, undefined, false, true);
  if (surface.reading.keyboard !== 'main_composer' || surface.reading.zones.overlay
    || !surface.state.footer || surface.state.error || surface.controls.exitArmed || surface.feedback || surface.login) return undefined;
  return surface;
}

function emptyComposer(frame: TerminalSurfaceFrame, surface: CursorSurface): boolean {
  return cursorComposerEmpty(surface) && (surface.reading.draft === 'empty'
    || readSurface(frame, STEER_PROFILE, { nativeTurnOpen: true }).draft === 'placeholder');
}

/** The pre-paste check. Turn identity and a stop in progress belong to the caller's session guard. */
export function cursorSteerComposerReady(frame: TerminalSurfaceFrame): boolean {
  const surface = composer(frame);
  return !!surface && surface.state.phase === 'busy' && emptyComposer(frame, surface) && surface.followUpTray.kind === 'absent';
}

export function cursorTerminalSteerIdle(frame: TerminalSurfaceFrame): boolean {
  const surface = composer(frame);
  return !!surface && surface.state.phase === 'idle' && emptyComposer(frame, surface) && surface.followUpTray.kind === 'absent';
}

/** Repeated, leading and trailing spaces are not recoverable from display padding. */
export function cursorSteerTextReadable(text: string): boolean {
  return Boolean(text && text === text.trim() && !/[\p{Cc}\p{Cf}]|[^\S ]| {2}/u.test(text) && !/\[20[01]~/.test(text));
}

function matchesLines(lines: readonly string[], text: string): boolean {
  if (!cursorSteerTextReadable(text)) return false;
  let remaining = text;
  for (const line of lines) {
    if (!line || !remaining.startsWith(line)) return false;
    remaining = remaining.slice(line.length);
    if (remaining.startsWith(' ')) remaining = remaining.slice(1);
  }
  return remaining === '';
}

/** Escape withdraws a single unpromoted item. Cursor keeps promoted items even with the same cancel hint. */
export function cursorSteerWithdrawalGraph(version: string | undefined, text: string): SurfaceNavigationGraph<'staged' | 'empty'> {
  return {
    nodes: {
      staged(frame) {
        const surface = composer(frame);
        if (!surface || surface.state.phase !== 'idle' || !emptyComposer(frame, surface)) return undefined;
        const tray = surface.followUpTray;
        if (tray.kind !== 'present' || tray.action !== 'steer' || tray.hiddenLines
          || tray.focusedIndex !== undefined || tray.items.length !== 1) return undefined;
        const [item] = tray.items;
        if (item?.completeness !== 'complete' || item.steering || !matchesLines(item.lines, text)) return undefined;
        return { labels: [text], focus: text, identity: text };
      },
      empty: frame => cursorTerminalSteerIdle(frame) ? {} : undefined,
    },
    edges: [{ id: 'withdraw', from: 'staged', to: ['empty'], key: 'Escape', kind: 'commit', versions: steerVersions(version) }],
  };
}

function draftLines(frame: TerminalSurfaceFrame, allowIdle: boolean): string[] | undefined {
  const surface = composer(frame);
  if (!surface || (surface.state.phase !== 'busy' && !(allowIdle && surface.state.phase === 'idle'))
    || surface.followUpTray.kind !== 'absent') return;
  const { draft, draftText, zones } = surface.reading;
  if ((draft !== 'foreignDraft' && draft !== 'ownedDraft') || !draftText || !zones.composer
    || /\[(?:Pasted text|Image) #\d+\b/i.test(draftText)) return;
  const indent = ' '.repeat(zones.composer.input.left);
  return draftText.split('\n').map((line, index) => index === 0 ? line : line.startsWith(indent) ? line.slice(indent.length) : '');
}

/** A two-row draft loses its last row on the first Ctrl+U. Keep only the exact displayed prefix. */
export function cursorSteerDraftRemainder(frame: TerminalSurfaceFrame, text: string): string | undefined {
  const lines = draftLines(frame, true);
  if (!lines || lines.length > 2 || !matchesLines(lines, text)) return;
  return lines.length === 2 ? lines[0] : '';
}

/** Match the full build locally. The shared precedence comparison intentionally ignores commit suffixes. */
export function cursorSteerGraph(version: string | undefined, text: string, cleanup?: { remainder: string }): SurfaceNavigationGraph<Node> {
  const versions = steerVersions(version);
  const matched: SurfaceNodeMatch = { labels: [text], focus: text, identity: text };
  const matchTray = (frame: TerminalSurfaceFrame, promoting: boolean): SurfaceNodeMatch | undefined => {
    const surface = composer(frame);
    if (!surface || !emptyComposer(frame, surface)) return undefined;
    const tray = surface.followUpTray;
    if (tray.kind !== 'present' || tray.hiddenLines || tray.focusedIndex !== undefined || tray.items.length !== 1) return undefined;
    const [item] = tray.items;
    if (!item || item.completeness !== 'complete' || !matchesLines(item.lines, text)) return undefined;
    if (promoting) return item.steering && (tray.action === 'steering' || tray.action === 'interrupt') ? matched : undefined;
    return !item.steering && tray.action === 'steer' ? matched : undefined;
  };
  return {
    nodes: {
      draft: frame => {
        const lines = draftLines(frame, cleanup !== undefined);
        return lines && matchesLines(lines, text) ? matched : undefined;
      },
      shortDraft: frame => cleanup?.remainder && cursorSteerDraftRemainder(frame, cleanup.remainder) === '' ? {} : undefined,
      queued: frame => matchTray(frame, false),
      promoting: frame => matchTray(frame, true),
      empty(frame) {
        const surface = composer(frame);
        return surface && emptyComposer(frame, surface) && surface.followUpTray.kind === 'absent' ? {} : undefined;
      },
    },
    edges: [
      { id: 'queue', from: 'draft', to: ['queued'], key: 'Enter', kind: 'commit', versions },
      { id: 'promote', from: 'queued', to: ['promoting', 'empty'], key: 'Enter', kind: 'commit', versions },
      ...(cleanup ? [{ id: 'clear-draft', from: 'draft' as const,
        to: cleanup.remainder ? ['shortDraft', 'empty'] as const : ['empty'] as const,
        key: 'C-u', kind: 'commit' as const, versions }] : []),
    ],
  };
}

/** Replay one commit with the real engine and an in-memory key sink. No terminal or Run is reachable. */
export async function dryRunCursorSteer(step: Step, version: string | undefined, text: string, frames: readonly TerminalSurfaceFrame[]) {
  const keys: string[] = [];
  let index = 0;
  // For queue, the first sample is taken before paste. Subsequent samples begin with the staged draft.
  if (step === 'queue') {
    const beforePaste = frames[index++];
    if (!isCursorSteerBuildVerified(version) || !beforePaste || !cursorSteerComposerReady(beforePaste)) {
      return { keys, result: { status: 'stopped', reason: 'validation_failed' } as const };
    }
  }
  const remainder = step === 'clear-draft' && frames[0] ? cursorSteerDraftRemainder(frames[0], text) : undefined;
  if (step === 'clear-draft' && remainder === undefined) return { keys, result: { status: 'stopped', reason: 'validation_failed' } as const };
  const result = await navigateSurface({
    graph: cursorSteerGraph(version, text, remainder === undefined ? undefined : { remainder }), version,
    target: { node: step === 'promote' ? 'queued' : 'draft', focus: text },
    commit: step, capture: async () => frames[index++], press: async key => { keys.push(key); },
    beforeCommit: async () => {}, intervalMs: 1, timeoutMs: 120,
  });
  return { keys, result };
}
