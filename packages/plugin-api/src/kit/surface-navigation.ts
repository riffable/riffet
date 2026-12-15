import type { TerminalSurfaceFrame, TerminalWriteReceipt } from './surface-grid.js';
import { isVerifiedCliVersion, type CliVersionRange } from './cli-version.js';
import { isAfterWriteReceipt } from './surface-actuator.js';
import { waitFor } from './wait-for.js';

export interface SurfaceNodeMatch {
  /** Labels in display order. A focus marker is evidence only when its label occurs once. */
  readonly labels?: readonly string[];
  readonly focus?: string;
  /** Stable while navigating this instance of the node, e.g. the identity of a question. */
  readonly identity?: string;
}

export interface SurfaceNavigationState<Node extends string> extends SurfaceNodeMatch {
  readonly node: Node;
}

export interface SurfaceNavigationEdge<Node extends string> {
  readonly id: string;
  readonly from: Node;
  readonly key: string;
  readonly to: readonly Node[];
  readonly kind: 'navigate' | 'commit';
  /** Verified CLI ranges for this transition, evaluated by `isVerifiedCliVersion`. */
  readonly versions: readonly CliVersionRange[];
  /** Predicts content-dependent destinations and focus. An empty list disables the edge. */
  readonly project?: (from: SurfaceNavigationState<Node>) => readonly SurfaceNavigationState<Node>[];
  /** Additional content check for the actual destination, e.g. that a stopped task has disappeared. */
  readonly confirm?: (from: SurfaceNavigationState<Node>, to: SurfaceNavigationState<Node>) => boolean;
  /** This navigation edge may be used to return to a previously verified starting point. */
  readonly rollback?: boolean;
  /** Optional text staged via bracketed paste and verified before pressing `key` (requires `options.paste`). */
  readonly stageText?: {
    readonly text: string;
    readonly verify: (frame: TerminalSurfaceFrame) => boolean;
    readonly clearKeys?: readonly string[];
  };
}

export interface SurfaceNavigationGraph<Node extends string> {
  readonly nodes: Readonly<Record<Node, (frame: TerminalSurfaceFrame) => SurfaceNodeMatch | undefined>>;
  readonly edges: readonly SurfaceNavigationEdge<Node>[];
}

export interface SurfaceNavigationTarget<Node extends string> {
  readonly node: Node;
  readonly focus?: string;
}

export interface SurfaceNavigationOptions<Node extends string> {
  readonly graph: SurfaceNavigationGraph<Node>;
  readonly version: string | undefined;
  readonly target: SurfaceNavigationTarget<Node>;
  /** A deliberate commit edge at the goal. Routes themselves only use navigation edges. */
  readonly commit?: string;
  /** Supply fresh captures and single-key writes from the caller's terminal interaction lock. */
  capture(): Promise<TerminalSurfaceFrame | undefined>;
  press(key: string, options?: { readonly expectSurfaceEpoch?: number }): Promise<void>;
  /** Optional bracketed paste writer for edges carrying `stageText`. */
  readonly paste?: (
    text: string,
    options?: { readonly requireBracketedPaste?: boolean; readonly expectSurfaceEpoch?: number },
  ) => Promise<void>;
  /** Optional receipt-returning key writer (preferred over `press` when provided). */
  readonly writeKeys?: (
    keys: string[],
    options?: { readonly expectSurfaceEpoch?: number },
  ) => Promise<TerminalWriteReceipt | undefined>;
  /** Optional receipt-returning paste writer (preferred over `paste` when provided). */
  readonly writePaste?: (
    text: string,
    submit: boolean,
    options?: { readonly requireBracketedPaste?: boolean; readonly expectSurfaceEpoch?: number },
  ) => Promise<TerminalWriteReceipt | undefined>;
  /** Optional event-driven frame watch (e.g. `watchSurface`) used to wake redraw observation immediately. */
  readonly watch?: (listener: (frame: TerminalSurfaceFrame) => void) => () => void;
  validate?(state: SurfaceNavigationState<Node>, frame: TerminalSurfaceFrame): void | Promise<void>;
  /** Apply the caller's write guard. The engine then recaptures and rechecks the exact focused label. */
  beforeCommit?(state: SurfaceNavigationState<Node>, frame: TerminalSurfaceFrame): void | Promise<void>;
  /** Check any additional commit evidence in the final capture, without yielding before the key. */
  verifyCommit?(state: SurfaceNavigationState<Node>, frame: TerminalSurfaceFrame): boolean;
  readonly rollback?: boolean;
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly quietMs?: number;
  readonly maxSteps?: number;
}

interface Position<Node extends string> {
  readonly step: number;
  readonly state?: SurfaceNavigationState<Node>;
  readonly frame?: TerminalSurfaceFrame;
}

type StopReason = 'frame_unavailable' | 'unknown_node' | 'binding_changed' | 'position_changed' | 'label_missing'
  | 'label_ambiguous' | 'validation_failed' | 'unexpected_destination' | 'redraw_timeout' | 'write_failed' | 'step_limit';

export type SurfaceNavigationResult<Node extends string> =
  | (Position<Node> & { status: 'reached'; state: SurfaceNavigationState<Node>; frame: TerminalSurfaceFrame })
  | (Position<Node> & { status: 'terminal_required'; reason: 'no_verified_path' | 'commit_guard_missing'; rolledBack?: boolean })
  | (Position<Node> & { status: 'stopped' | 'unconfirmed'; reason: StopReason; edge?: string; error?: unknown; rolledBack?: boolean });

export function verifiedSurfaceEdges<Node extends string>(graph: SurfaceNavigationGraph<Node>, version: string | undefined): readonly SurfaceNavigationEdge<Node>[] {
  return version === undefined ? [] : graph.edges.filter(edge => edge.versions.some(range => isVerifiedCliVersion(range, version)));
}

export function readSurfaceNode<Node extends string>(graph: SurfaceNavigationGraph<Node>, frame: TerminalSurfaceFrame): SurfaceNavigationState<Node> | undefined {
  if (frame.paneDead || frame.paneInMode || frame.passwordInput || frame.truncated || frame.grid.truncated
    || frame.cols !== frame.grid.cols || frame.rows !== frame.grid.rows) return undefined;
  let found: SurfaceNavigationState<Node> | undefined;
  for (const node of Object.keys(graph.nodes) as Node[]) {
    const match = graph.nodes[node](frame);
    if (!match) continue;
    if (found) return undefined;
    found = { ...match, node };
  }
  return found;
}

function labelCount(state: SurfaceNodeMatch, label: string): number {
  return state.labels?.filter(value => value === label).length ?? 0;
}

function atTarget<Node extends string>(state: SurfaceNavigationState<Node>, target: SurfaceNavigationTarget<Node>): boolean {
  return state.node === target.node && (target.focus === undefined || state.focus === target.focus && labelCount(state, target.focus) === 1);
}

function destinations<Node extends string>(state: SurfaceNavigationState<Node>, edge: SurfaceNavigationEdge<Node>): readonly SurfaceNavigationState<Node>[] {
  return edge.project?.(state).filter(next => edge.to.includes(next.node)) ?? edge.to.map(node => ({ node }));
}

function signature<Node extends string>(state: SurfaceNavigationState<Node> | undefined): string | undefined {
  return state && JSON.stringify([state.node, state.focus, state.labels, state.identity]);
}

function firstEdge<Node extends string>(start: SurfaceNavigationState<Node>, target: SurfaceNavigationTarget<Node>,
  edges: readonly SurfaceNavigationEdge<Node>[], maxSteps: number): SurfaceNavigationEdge<Node> | undefined {
  const queue: { state: SurfaceNavigationState<Node>; first?: SurfaceNavigationEdge<Node>; depth: number }[] = [{ state: start, depth: 0 }];
  const seen = new Set([signature(start)]);
  for (const { state, first, depth } of queue) {
    if (atTarget(state, target)) return first;
    if (depth >= maxSteps) continue;
    for (const edge of edges) {
      if (edge.from !== state.node) continue;
      for (const next of destinations(state, edge)) {
        const key = signature(next);
        if (seen.has(key)) continue;
        seen.add(key);
        queue.push({ state: next, first: first ?? edge, depth: depth + 1 });
      }
    }
  }
  return undefined;
}

function sameBinding(before: TerminalSurfaceFrame, after: TerminalSurfaceFrame, checkSize = true): boolean {
  return after.terminalId === before.terminalId && after.paneId === before.paneId && after.epoch === before.epoch && after.streamId === before.streamId
    && after.alternateScreen === before.alternateScreen && (!checkSize || after.cols === before.cols && after.rows === before.rows);
}

async function sendNavigationKey<Node extends string>(
  options: SurfaceNavigationOptions<Node>,
  key: string,
  frame: TerminalSurfaceFrame,
): Promise<TerminalWriteReceipt | undefined> {
  if (options.writeKeys) {
    return options.writeKeys([key], {
      ...(frame.surfaceEpoch !== undefined ? { expectSurfaceEpoch: frame.surfaceEpoch } : {}),
    });
  }
  const keyOpts = frame.surfaceEpoch !== undefined ? { expectSurfaceEpoch: frame.surfaceEpoch } : undefined;
  await (keyOpts ? options.press(key, keyOpts) : options.press(key));
  return undefined;
}

async function sendNavigationPaste<Node extends string>(
  options: SurfaceNavigationOptions<Node>,
  text: string,
  frame: TerminalSurfaceFrame,
): Promise<TerminalWriteReceipt | undefined> {
  if (options.writePaste) {
    return options.writePaste(text, false, {
      requireBracketedPaste: frame.modes?.bracketedPaste === true,
      ...(frame.surfaceEpoch !== undefined ? { expectSurfaceEpoch: frame.surfaceEpoch } : {}),
    });
  }
  const pasteOpts = frame.modes?.bracketedPaste === true || frame.surfaceEpoch !== undefined
    ? {
        ...(frame.modes?.bracketedPaste === true ? { requireBracketedPaste: true } : {}),
        ...(frame.surfaceEpoch !== undefined ? { expectSurfaceEpoch: frame.surfaceEpoch } : {}),
      }
    : undefined;
  await (pasteOpts ? options.paste!(text, pasteOpts) : options.paste!(text));
  return undefined;
}

async function observeRedraw<Node extends string>(
  options: SurfaceNavigationOptions<Node>,
  before: TerminalSurfaceFrame,
  state: SurfaceNavigationState<Node>,
  committing: boolean,
  receipt?: TerminalWriteReceipt,
) {
  let latest: { frame: TerminalSurfaceFrame; state?: SurfaceNavigationState<Node> } | undefined;
  let previousSignature: string | undefined;
  const wake = options.watch ? (notify: () => void) => options.watch!(() => notify()) : undefined;
  const redraw = await waitFor(async () => {
    const frame = await options.capture();
    if (!frame || frame.frameId <= (latest?.frame ?? before).frameId) return;
    // String captures infer their size from the rendered text. Closing a dialog can
    // change it. Commit confirmation can verify the new view without another key.
    const detachedCommit = committing && before.coverage === 'detached' && frame.coverage === 'detached';
    if (!sameBinding(before, frame, !detachedCommit)) return { frame, changedBinding: true };
    if (!isAfterWriteReceipt(frame, receipt)) return undefined;
    const match = readSurfaceNode(options.graph, frame);
    const recognized = signature(match);
    const recognitionChanged = recognized !== signature(state);
    const observed = recognized ?? frame.grid.plainText();
    const stableRecognition = latest?.frame.coverage === frame.coverage && observed === previousSignature;
    latest = { frame, state: match };
    previousSignature = observed;
    if (frame.syncActive === true) return undefined;
    const epochAdvanced = Boolean(
      receipt?.surfaceEpoch !== undefined
      && frame.surfaceEpoch !== undefined
      && frame.surfaceEpoch > receipt.surfaceEpoch,
    );
    const baselineRevision = receipt?.outputRevision !== undefined
      ? Math.max(before.outputRevision ?? -1, receipt.outputRevision)
      : before.outputRevision;
    const revisionsAvailable = frame.coverage === 'continuous' && frame.outputRevision !== undefined && baselineRevision !== undefined;
    const settledRevision = revisionsAvailable
      && (frame.outputRevision! > baselineRevision! || epochAdvanced)
      && (frame.quietMs ?? 0) >= (options.quietMs ?? 80);
    if (settledRevision || (recognitionChanged && stableRecognition && (match || !revisionsAvailable))) return latest;
    return undefined;
  }, { timeoutMs: options.timeoutMs ?? 1800, intervalMs: options.intervalMs ?? 40, wake, maxStallAllowanceMs: 0 });
  return { redraw, latest };
}

async function stageEdgeText<Node extends string>(
  options: SurfaceNavigationOptions<Node>,
  before: TerminalSurfaceFrame,
  stage: NonNullable<SurfaceNavigationEdge<Node>['stageText']>,
): Promise<{ status: 'ok'; frame: TerminalSurfaceFrame } | { status: 'binding_changed' | 'redraw_timeout' | 'write_failed'; frame?: TerminalSurfaceFrame; error?: unknown }> {
  let pasteReceipt: TerminalWriteReceipt | undefined;
  try {
    if (stage.clearKeys) {
      for (const key of stage.clearKeys) await sendNavigationKey(options, key, before);
    }
    pasteReceipt = await sendNavigationPaste(options, stage.text, before);
  } catch (error) {
    return { status: 'write_failed', frame: before, error };
  }
  const wake = options.watch ? (notify: () => void) => options.watch!(() => notify()) : undefined;
  let latest: TerminalSurfaceFrame = before;
  const verified = await waitFor<{ frame: TerminalSurfaceFrame; changedBinding?: true }>(async () => {
    const frame = await options.capture();
    if (!frame || frame.frameId <= latest.frameId) return undefined;
    if (!sameBinding(before, frame)) return { frame, changedBinding: true };
    if (!isAfterWriteReceipt(frame, pasteReceipt)) return undefined;
    latest = frame;
    if (frame.syncActive === true) return undefined;
    return stage.verify(frame) ? { frame } : undefined;
  }, { timeoutMs: options.timeoutMs ?? 1800, intervalMs: options.intervalMs ?? 40, wake, maxStallAllowanceMs: 0 });
  if (!verified) return { status: 'redraw_timeout', frame: latest };
  if (verified.changedBinding) return { status: 'binding_changed', frame: verified.frame };
  return { status: 'ok', frame: verified.frame };
}

/** Execute a shortest verified route, reading and checking the terminal around every single key. */
export async function navigateSurface<Node extends string>(options: SurfaceNavigationOptions<Node>): Promise<SurfaceNavigationResult<Node>> {
  const { graph, target } = options;
  const edges = verifiedSurfaceEdges(graph, options.version);
  const routes = edges.filter(edge => edge.kind === 'navigate');
  const commit = edges.find(edge => edge.kind === 'commit' && edge.from === target.node && edge.id === options.commit);
  const maxSteps = options.maxSteps ?? 32;
  let position: Position<Node> = { step: 0 };
  let start: SurfaceNavigationState<Node> | undefined;
  let allowRollback = false;
  const capture = async () => {
    try { return await options.capture(); }
    catch { return undefined; }
  };
  const stop = async (failure: SurfaceNavigationResult<Node>): Promise<SurfaceNavigationResult<Node>> => {
    if (!options.rollback || !allowRollback || !position.state || !position.frame || !start || atTarget(position.state, start)
      || failure.status === 'reached' || failure.status === 'unconfirmed') return failure;
    const last = position;
    let first = true;
    const result = await navigateSurface({ ...options, target: start, commit: undefined, rollback: false,
      graph: { ...graph, edges: routes.filter(edge => edge.rollback) },
      async capture() {
        const frame = await capture();
        if (!frame || !sameBinding(last.frame!, frame)) return undefined;
        if (first && (frame.frameId <= last.frame!.frameId || signature(readSurfaceNode(graph, frame)) !== signature(last.state))) return undefined;
        first = false;
        return frame;
      },
    });
    return { ...failure, rolledBack: result.status === 'reached', frame: result.frame ?? failure.frame, state: result.state ?? failure.state };
  };
  const acquire = async (): Promise<StopReason | undefined> => {
    const frame = await capture();
    if (!frame) return 'frame_unavailable';
    const previous = position;
    const state = readSurfaceNode(graph, frame);
    position = { ...position, state, frame };
    if (previous.frame && (!sameBinding(previous.frame, frame) || frame.frameId <= previous.frame.frameId)) return 'binding_changed';
    if (!state) return 'unknown_node';
    if (previous.state && signature(previous.state) !== signature(state)) return 'position_changed';
    return undefined;
  };
  for (let step = 0; step <= maxSteps; step++) {
    position = { ...position, step };
    const error = await acquire();
    if (error) return { ...position, status: 'stopped', reason: error };
    const { state, frame } = position as Required<Position<Node>>;
    start ??= state;
    if (options.commit && !commit) return { ...position, status: 'terminal_required', reason: 'no_verified_path' };
    if (commit && (!options.beforeCommit || target.focus === undefined)) return { ...position, status: 'terminal_required', reason: 'commit_guard_missing' };
    try { await options.validate?.(state, frame); }
    catch (error) { return { ...position, status: 'stopped', reason: 'validation_failed', error }; }
    if (state.node === target.node && target.focus !== undefined) {
      const count = labelCount(state, target.focus);
      if (count !== 1) return stop({ ...position, status: 'stopped', reason: count ? 'label_ambiguous' : 'label_missing' });
    }
    const arrived = atTarget(state, target);
    if (arrived && !commit) return { ...position, state, frame, status: 'reached' };
    if (step === maxSteps) return stop({ ...position, status: 'stopped', reason: 'step_limit' });
    const edge = arrived ? commit : firstEdge(state, target, routes, maxSteps - step);
    if (!edge) return stop({ ...position, status: 'terminal_required', reason: 'no_verified_path' });
    const next = destinations(state, edge);
    if (!next.length) return stop({ ...position, status: 'terminal_required', reason: 'no_verified_path' });
    const committing = edge.kind === 'commit';
    if (committing) {
      try {
        await options.beforeCommit!(state, frame);
        await options.validate?.(state, frame);
      }
      catch (error) { return { ...position, status: 'stopped', reason: 'validation_failed', edge: edge.id, error }; }
      const changed = await acquire();
      if (changed) return { ...position, status: 'stopped', reason: changed, edge: edge.id };
      try {
        if (options.verifyCommit && options.verifyCommit(position.state!, position.frame!) !== true) {
          return { ...position, status: 'stopped', reason: 'validation_failed', edge: edge.id };
        }
      }
      catch (error) { return { ...position, status: 'stopped', reason: 'validation_failed', edge: edge.id, error }; }
    }
    allowRollback = false;
    let source = position.frame!;
    if (edge.stageText) {
      if (!options.writePaste && !options.paste) return stop({ ...position, status: 'terminal_required', reason: 'no_verified_path' });
      const staged = await stageEdgeText(options, source, edge.stageText);
      if (staged.status !== 'ok') {
        position = { ...position, frame: staged.frame ?? source };
        return {
          ...position,
          status: committing ? 'unconfirmed' : 'stopped',
          reason: staged.status,
          edge: edge.id,
          ...(staged.error !== undefined ? { error: staged.error } : {}),
        };
      }
      source = staged.frame;
    }
    let keyReceipt: TerminalWriteReceipt | undefined;
    try { keyReceipt = await sendNavigationKey(options, edge.key, source); }
    catch (error) { return { ...position, status: committing ? 'unconfirmed' : 'stopped', reason: 'write_failed', edge: edge.id, error }; }
    const { redraw, latest } = await observeRedraw(options, source, state, committing, keyReceipt);
    position = { step, frame: redraw?.frame ?? latest?.frame ?? source,
      state: redraw ? ('state' in redraw ? redraw.state : undefined) : latest?.state };
    const status = committing ? 'unconfirmed' : 'stopped';
    if (!redraw) return { ...position, status, reason: 'redraw_timeout', edge: edge.id };
    if ('changedBinding' in redraw) return { ...position, status, reason: 'binding_changed', edge: edge.id };
    if (!redraw.state) return { ...position, status, reason: 'unknown_node', edge: edge.id };
    const observed = redraw.state;
    if ((committing && signature(state) === signature(observed))
      || !next.some(next => next.node === observed.node && (next.focus === undefined || atTarget(observed, next))
      && (next.identity === undefined || next.identity === observed.identity)) || edge.confirm?.(state, observed) === false) {
      return { ...position, status, reason: 'unexpected_destination', edge: edge.id };
    }
    if (committing) return { ...position, status: 'reached', state: observed, frame: redraw.frame };
    allowRollback = !atTarget(observed, start);
  }
  return { ...position, status: 'stopped', reason: 'step_limit' };
}
