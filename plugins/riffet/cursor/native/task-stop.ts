import {
  AppError, isAfterWriteReceipt, navigateSurface, stripTerminalSequences, surfaceFrameFromString, waitFor,
  type CliVersionRange, type SurfaceNavigationEdge, type SurfaceNavigationGraph, type SurfaceNavigationState,
  type TerminalSurfaceFrame,
} from '@riffet/plugin-api/kit';
import { CURSOR_CLI_VERSIONS } from '../cli-adapter.js';
import type { CursorPort } from '../host-port.js';
import { CURSOR_INTERACTION_WATCH_OPTIONS } from './input-delivery.js';
import { captureCursorControl, createCursorSurfaceWake, cursorComposerEmpty, inspectCursorSurface, watchCursorSurface } from './screen.js';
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
const PILL_SETTLE_MS = 1_200;
const RECENT_TASK_MS = 3_000;
const NAV_POLL_MS = 40;
const SETTLE_TIMEOUT_MS = 8_000;
const TASKS_PILL_LABEL = 'tasks-pill';
const TARGET_LABEL = '__riffet_task_target__';

export type CursorTaskStopNode = 'main' | 'pill-focused' | 'pager-empty' | 'pager';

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

function adjacentRow(state: SurfaceNavigationState<CursorTaskStopNode>, delta: -1 | 1): SurfaceNavigationState<CursorTaskStopNode>[] {
  const labels = state.labels ?? [];
  const current = state.focus === undefined ? -1 : labels.indexOf(state.focus);
  const next = current + delta;
  if (current < 0 || next < 0 || next >= labels.length) return [];
  return [{ node: 'pager', labels, focus: labels[next] }];
}

/**
 * Declarative navigation graph for Cursor's task list (`main` -> `pill-focused` -> `pager` -> `kill-task`),
 * with `Escape` rollback edges back to `main`. All four nodes are pairwise mutually exclusive.
 */
export function cursorTaskStopGraph(
  target: TaskTarget,
  versions: readonly CliVersionRange[] = [CURSOR_CLI_VERSIONS],
): SurfaceNavigationGraph<CursorTaskStopNode> {
  const edges: readonly SurfaceNavigationEdge<CursorTaskStopNode>[] = [
    {
      id: 'focus-tasks',
      from: 'main',
      key: 'Down',
      to: ['pill-focused'],
      kind: 'navigate',
      versions,
      project: state => state.identity === 'has-tasks'
        ? [{ node: 'pill-focused', labels: [TASKS_PILL_LABEL], focus: TASKS_PILL_LABEL }]
        : [],
    },
    {
      id: 'open-tasks',
      from: 'pill-focused',
      key: 'Enter',
      to: ['pager', 'pager-empty'],
      kind: 'navigate',
      versions,
    },
    {
      id: 'pager-down',
      from: 'pager',
      key: 'Down',
      to: ['pager'],
      kind: 'navigate',
      versions,
      project: state => adjacentRow(state, 1),
    },
    {
      id: 'pager-up',
      from: 'pager',
      key: 'Up',
      to: ['pager'],
      kind: 'navigate',
      versions,
      project: state => adjacentRow(state, -1),
    },
    {
      id: 'kill-task',
      from: 'pager',
      key: 'k',
      to: ['pager', 'pager-empty'],
      kind: 'commit',
      versions,
      confirm: (before, after) => after.node === 'pager-empty' || Number(after.identity) < Number(before.identity),
    },
    {
      id: 'close-pager',
      from: 'pager',
      key: 'Escape',
      to: ['main'],
      kind: 'navigate',
      versions,
      rollback: true,
    },
    {
      id: 'close-empty-pager',
      from: 'pager-empty',
      key: 'Escape',
      to: ['main'],
      kind: 'navigate',
      versions,
      rollback: true,
    },
  ];
  return {
    nodes: {
      main(frame) {
        const screen = frame.grid.plainText();
        if (parsePager(screen)) return undefined;
        const all = lines(screen);
        if (all.some(line => PILL_FOCUSED.test(line))) return undefined;
        const surface = inspectCursorSurface(frame);
        const { state: parsed, controls, reading } = surface;
        if (!parsed.footer || parsed.phase === 'attention' || parsed.subview || controls.followUps || controls.exitArmed
          || !cursorComposerEmpty(surface)) return undefined;
        const footer = reading.zones.footer;
        const hasTasks = Boolean(footer && all.slice(footer.top, footer.bottom).some(line => PILL.test(line)));
        return hasTasks ? { identity: 'has-tasks' } : {};
      },
      'pill-focused'(frame) {
        const screen = frame.grid.plainText();
        if (parsePager(screen)) return undefined;
        return lines(screen).some(line => PILL_FOCUSED.test(line))
          ? { labels: [TASKS_PILL_LABEL], focus: TASKS_PILL_LABEL }
          : undefined;
      },
      'pager-empty'(frame) {
        const pager = parsePager(frame.grid.plainText());
        return pager && pager.rows.length === 0 ? { identity: '0' } : undefined;
      },
      pager(frame) {
        const pager = parsePager(frame.grid.plainText());
        if (!pager || pager.rows.length === 0) return undefined;
        const targetIndex = rowOf(pager.rows, target);
        const seen = new Map<string, number>();
        const labels = pager.rows.map((row, index) => {
          if (index === targetIndex) return TARGET_LABEL;
          const base = `item:${row.section ?? ''}:${row.title}`;
          const count = seen.get(base) ?? 0;
          seen.set(base, count + 1);
          return `${base}#${count}`;
        });
        const selected = pager.rows.findIndex(row => row.selected);
        return {
          labels,
          ...(selected >= 0 ? { focus: labels[selected] } : {}),
          identity: String(pager.count),
        };
      },
    },
    edges,
  };
}

function assertKillableTarget(pager: Pager | undefined, target: TaskTarget): Pager {
  if (!pager) throw new AppError('ACTIVITY_STOP_FAILED', 'The CLI task list closed before stopping this task', 502);
  const place = rowOf(pager.rows, target);
  const selected = pager.rows.findIndex(row => row.selected);
  const row = place !== undefined && place === selected ? pager.rows[place] : undefined;
  if (!row || !listedAs(row.title, target.titles) || !pager.canKill) {
    throw new AppError(
      pager.canKill ? 'ACTIVITY_ENDED' : 'ACTIVITY_NOT_STOPPABLE',
      pager.canKill ? 'The CLI no longer lists this task' : 'The CLI cannot stop this task',
      409,
    );
  }
  return pager;
}

async function waitForPager<T>(
  capture: () => Promise<TerminalSurfaceFrame | undefined>,
  initial: TerminalSurfaceFrame,
  wake: ((notify: () => void) => () => void) | undefined,
  predicate: (pager: Pager, frame: TerminalSurfaceFrame) => T | undefined,
  timeoutMs: number,
): Promise<{ value?: T; frame?: TerminalSurfaceFrame; screen?: string }> {
  let latest: TerminalSurfaceFrame | undefined;
  let error: unknown;
  type WaitOutcome = { stop: true } | { value: T; frame: TerminalSurfaceFrame };
  const found = await waitFor<WaitOutcome>(async () => {
    try {
      const frame = await capture();
      if (!frame || frame.paneInMode || frame.paneDead || frame.truncated || frame.grid.truncated || frame.alternateScreen
        || !sameFrameBinding(initial, frame)) {
        error = new AppError('CLI_BUSY', 'The CLI screen could not be verified', 409);
        return { stop: true };
      }
      latest = frame;
      const pager = parsePager(frame.grid.plainText());
      const value = pager && predicate(pager, frame);
      return value !== undefined ? { value, frame } : false;
    } catch (caught) {
      error = caught;
      return { stop: true };
    }
  }, { timeoutMs, intervalMs: NAV_POLL_MS, wake });
  if (error) throw error;
  if (found && 'value' in found) return { value: found.value, frame: found.frame, screen: found.frame.grid.plainText() };
  return { frame: latest, screen: latest?.grid.plainText() };
}

/**
 * Ends one background task through the CLI's task list, with the pane to itself. Refuses (nothing typed) while a
 * browser controls the terminal, a dialog or a draft is up, or the footer has no task count; navigates one key at a
 * time with fresh atomic frames and never presses `k` before the selected row is verified as the target.
 */
export async function stopTask(
  port: CursorPort,
  sessionId: string,
  terminalId: string,
  target: TaskTarget,
  version?: string,
): Promise<void> {
  await port.terminals.interact(terminalId, async raw => {
    const control = strictInputHandle(raw);
    const info = await port.terminals.get(terminalId);
    let fallbackFrameId = 0;
    let syntheticViewport: { cols: number; rows: number } | undefined;
    const captureRaw = async (): Promise<TerminalSurfaceFrame | undefined> => {
      if (control.surfaceFrame) return captureCursorControl(control, info, port.terminals);
      const text = await control.screen({ styled: true });
      if (text === undefined) return undefined;
      const rawLines = text.split(/\r?\n/);
      const styled = /\x1b\[[0-9;:]*m/.test(text);
      const lineCols = Math.max(4, stripTerminalSequences(text).split(/\r?\n/)
        .reduce((max, line) => Math.max(max, /^[\x00-\x7f]*$/.test(line) ? line.length : line.length * 2), 0));
      syntheticViewport ??= { cols: Math.max(240, lineCols), rows: Math.max(40, rawLines.length) };
      const padded = rawLines.length < syntheticViewport.rows
        ? `${text}${'\n'.repeat(syntheticViewport.rows - rawLines.length)}`
        : text;
      return surfaceFrameFromString(padded, {
        terminalId: info.id,
        epoch: info.epoch,
        frameId: ++fallbackFrameId,
        capturedAt: Date.now(),
        styleAvailable: styled,
        cols: lineCols > syntheticViewport.cols ? lineCols : syntheticViewport.cols,
        rows: rawLines.length > syntheticViewport.rows ? rawLines.length : syntheticViewport.rows,
      });
    };
    const initial = await captureRaw();
    if (info.ownerId) throw new AppError('CLI_BUSY', 'The terminal is controlled in the browser; release control to stop a background task', 409);
    if (!initial) throw new AppError('CLI_BUSY', 'The CLI screen could not be read', 409);
    if (initial.paneInMode || initial.paneDead || initial.truncated || initial.grid.truncated || initial.alternateScreen) {
      throw new AppError('CLI_BUSY', 'The CLI screen could not be verified', 409);
    }
    const surface = inspectCursorSurface(initial);
    const { state: parsed, controls, reading } = surface;
    if (!parsed.footer || parsed.phase === 'attention' || parsed.subview || controls.followUps || controls.exitArmed || await port.dialogs.current(sessionId)) {
      throw new AppError('CLI_BUSY', 'The CLI cannot take this now; try again shortly', 409);
    }
    if (!cursorComposerEmpty(surface)) throw new AppError('CLI_BUSY', 'The CLI input holds a draft; clear it to stop a background task', 409);
    const wake = createCursorSurfaceWake(port.terminals, terminalId, CURSOR_INTERACTION_WATCH_OPTIONS);
    const pillCount = (frame: TerminalSurfaceFrame): number => {
      const checked = inspectCursorSurface(frame);
      const zone = checked.reading.zones.footer;
      if (!zone) return 0;
      for (const line of lines(frame.grid.plainText()).slice(zone.top, zone.bottom)) {
        const match = PILL.exec(line);
        if (match) return Number(match[1]);
      }
      return 0;
    };
    const startedMs = target.startedAt ? Date.parse(target.startedAt) : Number.NaN;
    const freshlyStarted = Number.isFinite(startedMs) && Date.now() - startedMs < RECENT_TASK_MS;
    const minPill = Math.max(1, target.peers.length);
    let readyFrame = initial;
    if (pillCount(readyFrame) < minPill && freshlyStarted) {
      // The CLI's footer task pill refreshes on a 500 ms timer; a stop right after launch can beat the first paint.
      await waitFor(async () => {
        const next = await captureRaw();
        if (!next || !sameFrameBinding(initial, next)) return false;
        readyFrame = next;
        return pillCount(next) >= minPill;
      }, { timeoutMs: PILL_SETTLE_MS, intervalMs: NAV_POLL_MS, wake }).catch(() => undefined);
    }
    if (pillCount(readyFrame) < 1) {
      throw new AppError('ACTIVITY_ENDED', 'The CLI lists no running background task', 409);
    }

    const effectiveVersion = version;
    const graph = cursorTaskStopGraph(target);
    const watch = port.terminals.watchSurface && port.terminals.supportsSurfaceWatch?.(terminalId) !== false
      ? (listener: (frame: TerminalSurfaceFrame) => void) =>
          watchCursorSurface(port.terminals, terminalId, frame => listener(frame), CURSOR_INTERACTION_WATCH_OPTIONS) ?? (() => {})
      : undefined;

    let captureError: unknown;
    const guardedCapture = async (): Promise<TerminalSurfaceFrame | undefined> => {
      try {
        return await captureRaw();
      } catch (error) {
        captureError = error;
        throw error;
      }
    };
    const validate = (_state: SurfaceNavigationState<CursorTaskStopNode>, frame: TerminalSurfaceFrame) => {
      if (!sameFrameBinding(initial, frame)) throw new AppError('CLI_BUSY', 'The CLI screen could not be verified', 409);
    };

    let listOpen = false;
    const press = async (key: string, keyOpts?: { readonly expectSurfaceEpoch?: number }) => {
      if (key === 'Enter') listOpen = true;
      await (keyOpts !== undefined ? control.keys([key], keyOpts) : control.keys([key]));
    };
    const writeKeys = control.writeKeys
      ? async (keys: string[], keyOpts?: { readonly expectSurfaceEpoch?: number }) => {
          if (keys.includes('Enter')) listOpen = true;
          return keyOpts !== undefined ? control.writeKeys!(keys, keyOpts) : control.writeKeys!(keys);
        }
      : undefined;

    try {
      const openResult = await navigateSurface({
        graph,
        version: effectiveVersion,
        target: { node: 'pager' },
        capture: guardedCapture,
        press,
        ...(writeKeys ? { writeKeys } : {}),
        watch,
        validate,
        rollback: false,
        timeoutMs: STEP_TIMEOUT_MS,
        intervalMs: NAV_POLL_MS,
        maxSteps: 4,
      });
      if (captureError) throw captureError;
      let openedPager: Pager;
      if (openResult.status === 'reached') {
        const pager = parsePager(openResult.frame.grid.plainText());
        if (!pager || !pager.rows.length) throw new AppError('ACTIVITY_STOP_FAILED', 'The CLI did not open its task list', 502);
        openedPager = pager;
      } else if (openResult.state?.node === 'pager-empty') {
        // The list opens empty and fills on its next poll (every 500 ms); an empty list only counts once that has passed.
        const filled = await waitForPager(captureRaw, initial, wake, next => next.rows.length ? next : undefined, STEP_TIMEOUT_MS);
        if (!filled.value) {
          throw filled.screen && parsePager(filled.screen)
            ? new AppError('ACTIVITY_ENDED', 'The CLI lists no running background task', 409)
            : new AppError('ACTIVITY_STOP_FAILED', 'The CLI did not open its task list', 502);
        }
        openedPager = filled.value;
      } else {
        if (openResult.reason === 'validation_failed' && openResult.error instanceof AppError) throw openResult.error;
        if (openResult.reason === 'binding_changed' || openResult.reason === 'frame_unavailable') {
          throw new AppError('CLI_BUSY', 'The CLI screen could not be verified', 409);
        }
        if (openResult.status === 'terminal_required' && openResult.step === 0) {
          throw new AppError('ACTIVITY_NOT_STOPPABLE', 'This Cursor CLI version is not verified for stopping background tasks', 409);
        }
        throw new AppError('ACTIVITY_STOP_FAILED', 'The CLI did not open its task list', 502);
      }

      let killCountBefore: number | undefined;
      const killResult = await navigateSurface({
        graph,
        version: effectiveVersion,
        target: { node: 'pager', focus: TARGET_LABEL },
        commit: 'kill-task',
        capture: guardedCapture,
        press,
        ...(writeKeys ? { writeKeys } : {}),
        watch,
        validate,
        rollback: false,
        timeoutMs: SETTLE_TIMEOUT_MS,
        intervalMs: NAV_POLL_MS,
        maxSteps: Math.max(openedPager.rows.length * 2 + 2, 16),
        beforeCommit: (_state, frame) => {
          killCountBefore = assertKillableTarget(parsePager(frame.grid.plainText()), target).count;
        },
        verifyCommit: (_state, frame) => {
          killCountBefore = assertKillableTarget(parsePager(frame.grid.plainText()), target).count;
          return true;
        },
      });
      if (captureError) throw captureError;
      if (killResult.status !== 'reached') {
        if (killResult.reason === 'validation_failed' && killResult.error instanceof AppError) throw killResult.error;
        if (killResult.reason === 'binding_changed' || killResult.reason === 'frame_unavailable') {
          throw new AppError('CLI_BUSY', 'The CLI screen could not be verified', 409);
        }
        if (killResult.status === 'unconfirmed' && killResult.edge === 'kill-task'
          && killResult.reason === 'unexpected_destination' && killCountBefore !== undefined) {
          // On continuous frames a 1 s elapsed-time tick on the selected row can settle outputRevision before the
          // killed task disappears; wait out the settle window without pressing `k` a second time.
          const settled = await waitForPager(captureRaw, initial, wake, next => next.count < killCountBefore! ? true : undefined, SETTLE_TIMEOUT_MS);
          if (settled.value) return;
          throw new AppError('ACTIVITY_STOP_FAILED', 'The CLI did not end this task', 502);
        }
        if (killResult.reason === 'label_missing' || killResult.state?.node === 'pager-empty') {
          throw new AppError('ACTIVITY_ENDED', 'The CLI no longer lists this task', 409);
        }
        if ('edge' in killResult && killResult.edge === 'kill-task') {
          throw new AppError('ACTIVITY_STOP_FAILED', 'The CLI did not end this task', 502);
        }
        if (killResult.state?.node === 'pager' && killResult.state.focus === undefined) {
          throw new AppError('ACTIVITY_STOP_FAILED', 'The CLI task list shows no selection', 502);
        }
        throw new AppError('ACTIVITY_STOP_FAILED', 'The CLI task list did not select this task', 502);
      }
    } finally {
      if (listOpen) {
        const current = await captureRaw().catch(() => undefined);
        if (current && parsePager(current.grid.plainText())) {
          const closed = await navigateSurface({
            graph,
            version: effectiveVersion,
            target: { node: 'main' },
            capture: captureRaw,
            press: (key, keyOpts) => (keyOpts !== undefined ? control.keys([key], keyOpts) : control.keys([key])),
            ...(control.writeKeys ? { writeKeys: control.writeKeys.bind(control) } : {}),
            watch,
            rollback: false,
            timeoutMs: STEP_TIMEOUT_MS,
            intervalMs: NAV_POLL_MS,
            maxSteps: 2,
          }).catch(() => undefined);
          if (closed?.status !== 'reached') {
            const still = await captureRaw().catch(() => undefined);
            if (still && parsePager(still.grid.plainText())) {
              const escOpts = still.surfaceEpoch !== undefined ? { expectSurfaceEpoch: still.surfaceEpoch } : undefined;
              const escReceipt = control.writeKeys
                ? await (escOpts ? control.writeKeys(['Escape'], escOpts) : control.writeKeys(['Escape'])).catch(() => undefined)
                : (await (escOpts ? control.keys(['Escape'], escOpts) : control.keys(['Escape'])).catch(() => undefined), undefined);
              await waitFor(async () => {
                const after = await captureRaw().catch(() => undefined);
                if (!after || !isAfterWriteReceipt(after, escReceipt)) return false;
                return !parsePager(after.grid.plainText()) ? true : false;
              }, { timeoutMs: STEP_TIMEOUT_MS, intervalMs: NAV_POLL_MS, wake }).catch(() => undefined);
            }
          }
        }
      }
    }
  });
}
