import { AppError, type TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import type { CursorPort } from '../host-port.js';
import { captureCursorControl, cursorComposerEmpty, inspectCursorSurface } from './screen.js';
import { strictInputHandle } from './strict-input-handle.js';

/**
 * A background shell or subagent as the conversation knows it. The task list names a shell by its description or
 * command and a subagent by the first line of its prompt, so a task carries every title it may be listed under.
 */
export interface TaskTarget {
  kind: 'shell' | 'agent';
  titles: readonly string[];
  startedAt?: string;
  /** Every live task of this kind, the target included. */
  peers: ReadonlyArray<{ titles: readonly string[]; startedAt?: string }>;
}

/**
 * The CLI ends a background task from its task list, and nowhere else (v2026.12.02; its `cancel_subagent_action`
 * and `ForceBackgroundShellArgs` messages are not wired to any key: the latter moves a foreground shell to the
 * background). With the prompt bar empty, the footer shows `N tasks`:
 *
 *     1 task                          ← Down focuses it
 *     1 task · Enter to view jobs     ← Enter opens the list
 *
 *     ────────────────────────────────
 *      Tasks (2 tasks)
 *
 *       Shells                         ← headers only when both kinds are listed
 *      → build server  12s             ← the selected row carries the clock
 *        watch tests
 *       Subagents
 *        review the diff
 *
 *      ↑/↓ to navigate • Enter to view • k to kill • Esc to close   ← with one row, no navigate hint
 *
 * `k` aborts the selected one through the CLI's own registry, so the CLI stays the writer of its state: the job's
 * log gets its exit block, the subagent's store closes, and the CLI starts the completion turn it starts for any
 * background task that ends.
 */
const PILL = /^\s*(\d+) tasks?\b/;
const PILL_FOCUSED = /^\s*\d+ tasks? · Enter to view jobs\b/;
const PAGER_TITLE = /^\s*Tasks \((\d+) tasks?\)\s*$/;
const PAGER_END = /^\s*(?:\S.*• )?Esc to close\s*$/;
const PAGER_HEADER = /^[\s─-]*(Shells|Subagents)[\s─-]*$/;
const ELAPSED = /\s{2,}(?:\d+d )?(?:\d+h )?(?:\d+m )?\d+s$/;

const STEP_TIMEOUT_MS = 3_000;
const POLL_MS = 100;
const SETTLE_TIMEOUT_MS = 8_000;

interface PagerRow { title: string; selected: boolean; section?: 'shell' | 'agent' }
interface Pager { count: number; rows: PagerRow[]; canKill: boolean }

const lines = (screen: string) => screen.split('\n').map(line => line.replace(/\s+$/, ''));

/** The task list on `screen`, or undefined while it is not showing. */
export function parsePager(screen: string): Pager | undefined {
  const all = lines(screen);
  const top = all.findLastIndex(line => PAGER_TITLE.test(line));
  if (top < 0) return undefined;
  const count = Number(PAGER_TITLE.exec(all[top]!)![1]);
  const end = all.findIndex((line, index) => index > top && PAGER_END.test(line));
  if (end < 0) return undefined;
  const rows: PagerRow[] = [];
  let section: PagerRow['section'];
  for (const line of all.slice(top + 1, end)) {
    if (!line.trim() || /^\s*No active tasks$/.test(line)) continue;
    const header = PAGER_HEADER.exec(line);
    if (header) { section = header[1] === 'Shells' ? 'shell' : 'agent'; continue; }
    // A list longer than the pane shows `↑ N more` / `↓ N more` rows at its ends.
    if (/^\s*[↑↓]\s*\d+ more\b/.test(line)) continue;
    const selected = /^\s*→\s/.test(line);
    const title = line.replace(/^\s*(?:→\s)?\s*/, '').replace(ELAPSED, '').trim();
    if (title) rows.push({ title, selected, ...(section ? { section } : {}) });
  }
  return { count, rows, canKill: /\bk to kill\b/.test(all[end]!) };
}

const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Whether the row is listed under one of `titles`: the CLI cuts a long title with `…`. */
function listedAs(row: string, titles: readonly string[]): boolean {
  const shown = flat(row);
  if (!shown) return false;
  const cut = shown.endsWith('…') ? shown.slice(0, -1).trimEnd() : undefined;
  return titles.some(title => {
    const full = flat(title);
    return full === shown || (cut !== undefined && cut.length > 0 && full.startsWith(cut));
  });
}

/** Which row of the list is `target`: the one listed under its title, and among several, the one at its place by start. */
export function rowOf(rows: readonly PagerRow[], target: TaskTarget): number | undefined {
  const kind = rows.some(row => row.section) ? target.kind : undefined;
  const same = rows.flatMap((row, index) => listedAs(row.title, target.titles) && (!kind || row.section === kind) ? [index] : []);
  if (same.length <= 1) return same[0];
  const peers = target.peers.filter(peer => peer.titles.some(title => target.titles.some(own => flat(own) === flat(title))))
    .sort((a, b) => (Date.parse(a.startedAt ?? '') || 0) - (Date.parse(b.startedAt ?? '') || 0));
  const place = peers.findIndex(peer => peer.startedAt === target.startedAt);
  return place >= 0 && peers.length === same.length ? same[place] : undefined;
}

function sameFrameBinding(before: TerminalSurfaceFrame, after: TerminalSurfaceFrame): boolean {
  return after.terminalId === before.terminalId && after.paneId === before.paneId && after.epoch === before.epoch
    && after.streamId === before.streamId && after.alternateScreen === before.alternateScreen
    && after.cols === before.cols && after.rows === before.rows;
}

async function until<T>(
  capture: () => ReturnType<typeof captureCursorControl>,
  read: (screen: string, frame: TerminalSurfaceFrame) => T | undefined,
  timeoutMs: number,
  binding?: TerminalSurfaceFrame,
  afterFrameId?: number,
): Promise<{ value?: T; screen?: string; frame?: TerminalSurfaceFrame }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const frame = await capture();
    if (!frame || frame.paneInMode || frame.paneDead || frame.truncated || frame.grid.truncated || frame.alternateScreen
      || (binding && !sameFrameBinding(binding, frame))) {
      throw new AppError('CLI_BUSY', 'The CLI screen could not be verified', 409);
    }
    if (afterFrameId !== undefined && frame.frameId <= afterFrameId) {
      if (Date.now() >= deadline) return { frame, screen: frame.grid.plainText() };
      await new Promise<void>(resolve => setTimeout(resolve, POLL_MS));
      continue;
    }
    const screen = frame.grid.plainText();
    const value = read(screen, frame);
    if (value !== undefined) return { value, screen, frame };
    if (Date.now() >= deadline) return { screen, frame };
    await new Promise<void>(resolve => setTimeout(resolve, POLL_MS));
  }
}

/**
 * Ends one background task through the CLI's task list, with the pane to itself. Refuses (nothing typed) while a
 * browser controls the terminal, a dialog or a draft is up, or the footer has no task count; navigates one key at a
 * time with fresh atomic frames and never presses `k` before the selected row is verified as the target.
 */
export async function stopTask(port: CursorPort, sessionId: string, terminalId: string, target: TaskTarget): Promise<void> {
  await port.terminals.interact(terminalId, async raw => {
    const control = strictInputHandle(raw);
    const info = await port.terminals.get(terminalId);
    const capture = () => captureCursorControl(control, info);
    const frame = await capture();
    if (info.ownerId) throw new AppError('CLI_BUSY', 'The terminal is controlled in the browser; release control to stop a background task', 409);
    if (!frame) throw new AppError('CLI_BUSY', 'The CLI screen could not be read', 409);
    const surface = inspectCursorSurface(frame);
    const { state: parsed, controls, reading } = surface;
    if (!parsed.footer || parsed.phase === 'attention' || parsed.subview || controls.followUps || controls.exitArmed || await port.dialogs.current(sessionId)) {
      throw new AppError('CLI_BUSY', 'The CLI cannot take this now; try again shortly', 409);
    }
    if (!cursorComposerEmpty(surface)) throw new AppError('CLI_BUSY', 'The CLI input holds a draft; clear it to stop a background task', 409);
    const footer = reading.zones.footer;
    const screen = frame.grid.plainText();
    if (!footer || !lines(screen).slice(footer.top, footer.bottom).some(line => PILL.test(line))) throw new AppError('ACTIVITY_ENDED', 'The CLI lists no running background task', 409);
    let listOpen = false;
    try {
      await control.keys(['Down']);
      const focused = await until(capture, shown => lines(shown).some(line => PILL_FOCUSED.test(line)) || undefined, STEP_TIMEOUT_MS, frame, frame.frameId);
      if (focused.value === undefined) {
        throw new AppError('ACTIVITY_STOP_FAILED', 'The CLI did not open its task list', 502);
      }
      await control.keys(['Enter']);
      listOpen = true;
      // The list opens empty and fills on its next poll (every 500 ms); an empty list only counts once that has passed.
      const opened = await until(capture, shown => { const next = parsePager(shown); return next?.rows.length ? next : undefined; }, STEP_TIMEOUT_MS, frame, focused.frame?.frameId);
      if (!opened.value || !opened.frame) {
        throw opened.screen && parsePager(opened.screen) ? new AppError('ACTIVITY_ENDED', 'The CLI lists no running background task', 409) : new AppError('ACTIVITY_STOP_FAILED', 'The CLI did not open its task list', 502);
      }
      let pager = opened.value;
      let currentFrame = opened.frame;
      // Closed-loop single-key navigation: re-read the frame and recompute the target row after every arrow key so
      // a task exiting mid-navigation can never shift the selection onto the wrong row before `k`.
      const maxMoves = Math.max(pager.rows.length * 2, 16);
      for (let step = 0; step <= maxMoves; step++) {
        const place = rowOf(pager.rows, target);
        if (place === undefined) throw new AppError('ACTIVITY_ENDED', 'The CLI no longer lists this task', 409);
        const selected = pager.rows.findIndex(row => row.selected);
        if (selected < 0) throw new AppError('ACTIVITY_STOP_FAILED', 'The CLI task list shows no selection', 502);
        if (place === selected) break;
        if (step === maxMoves) throw new AppError('ACTIVITY_STOP_FAILED', 'The CLI task list did not select this task', 502);
        const key = place > selected ? 'Down' : 'Up';
        const previousTitle = pager.rows[selected]?.title;
        await control.keys([key]);
        const moved = await until(capture, shown => {
          const next = parsePager(shown);
          if (!next) return undefined;
          const nextSelected = next.rows.findIndex(row => row.selected);
          if (nextSelected < 0) return undefined;
          return nextSelected !== selected || next.rows[nextSelected]?.title !== previousTitle || next.count !== pager.count ? next : undefined;
        }, STEP_TIMEOUT_MS, frame, currentFrame.frameId);
        if (!moved.value || !moved.frame) throw new AppError('ACTIVITY_STOP_FAILED', 'The CLI task list did not select this task', 502);
        pager = moved.value;
        currentFrame = moved.frame;
      }
      // Recapture once right before committing `k` to verify the focused row still uniquely matches the target.
      const finalCheck = await until(capture, shown => parsePager(shown), STEP_TIMEOUT_MS, frame);
      if (!finalCheck.value || !finalCheck.frame) throw new AppError('ACTIVITY_STOP_FAILED', 'The CLI task list closed before stopping this task', 502);
      pager = finalCheck.value;
      currentFrame = finalCheck.frame;
      const finalPlace = rowOf(pager.rows, target);
      const finalSelected = pager.rows.findIndex(row => row.selected);
      const row = finalPlace !== undefined && finalPlace === finalSelected ? pager.rows[finalPlace] : undefined;
      if (!row || !listedAs(row.title, target.titles) || !pager.canKill) {
        throw new AppError(pager.canKill ? 'ACTIVITY_ENDED' : 'ACTIVITY_NOT_STOPPABLE', pager.canKill ? 'The CLI no longer lists this task' : 'The CLI cannot stop this task', 409);
      }
      const before = pager.count;
      await control.keys(['k']);
      const gone = await until(capture, shown => {
        const next = parsePager(shown);
        return next && next.count < before ? true : undefined;
      }, SETTLE_TIMEOUT_MS, frame, currentFrame.frameId);
      if (!gone.value) throw new AppError('ACTIVITY_STOP_FAILED', 'The CLI did not end this task', 502);
    } finally {
      if (listOpen) {
        const current = await until(capture, shown => Boolean(parsePager(shown)), 0, frame).catch(() => undefined);
        if (current?.value) {
          await control.keys(['Escape']).catch(() => undefined);
          await until(capture, shown => parsePager(shown) ? undefined : true, STEP_TIMEOUT_MS, frame).catch(() => undefined);
        }
      }
    }
  });
}
