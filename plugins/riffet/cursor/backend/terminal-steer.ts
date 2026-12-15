import { createHash } from 'node:crypto';
import {
  AppError, isAfterWriteReceipt, navigateSurface, readSurfaceNode, waitFor,
  type TerminalSurfaceFrame, type TerminalWriteReceipt,
} from '@riffet/plugin-api/kit';
import type { AgentHost, AgentRunRef, AgentSendRequest, AgentTerminalControl } from '@riffet/plugin-api/experimental/agent';
import type { NativeTurnTarget } from '@contracts';
import { ChatReader, userQuery, type ChatSnapshot } from '../native/chat-store.js';
import { CURSOR_INTERACTION_WATCH_OPTIONS } from '../native/input-delivery.js';
import { cursorLiveOpen, cursorLiveTurnIs, type CursorLive } from '../native/live.js';
import { createCursorSurfaceWake, watchCursorSurface } from '../native/screen.js';
import { cursorSteerComposerReady, cursorSteerDraftRemainder, cursorSteerGraph, cursorSteerTextReadable, cursorSteerWithdrawalGraph, isCursorSteerBuildVerified } from '../native/steer-surface.js';

const MAX_RECEIPT_SUFFIX = 512;
export const CURSOR_STEER_BOUNDARY = 'cursor-steer-v1:';
export const isCursorSteerBoundary = (boundary?: string): boolean => boundary?.startsWith(CURSOR_STEER_BOUNDARY) === true;

function readBoundary(boundary?: string) {
  if (!boundary?.startsWith(CURSOR_STEER_BOUNDARY)) return undefined;
  const match = /^(\d+):([a-f0-9]{64})(?::([\d.]+-[a-f0-9]+):(\d+))?$/.exec(boundary.slice(CURSOR_STEER_BOUNDARY.length));
  if (!match) return undefined;
  const [, count, hash, build, pid] = match;
  return { count: Number(count), hash, build, pid: pid === undefined ? undefined : Number(pid) };
}

function prefixHash(ids: readonly string[], length: number): string {
  const digest = createHash('sha256');
  for (let i = 0; i < length; i++) digest.update(ids[i]!).update('\0');
  return digest.digest('hex');
}

function baseline(reader: ChatReader, version: string, pid: number): string | undefined {
  const snapshot = reader.snapshot();
  if (!snapshot?.rootAvailable || snapshot.contextIncomplete) return undefined;
  return CURSOR_STEER_BOUNDARY + snapshot.messageIds.length + ':' + prefixHash(snapshot.messageIds, snapshot.messageIds.length) + ':' + version + ':' + pid;
}

export type CursorSteerReceipt = { run: AgentRunRef; position: number; blob: string; turn: string; fallback: boolean };

export function cursorTerminalSteerReceipt(
  reader: ChatReader, snapshot: ChatSnapshot | undefined, run: AgentRunRef, sameChain: (turn: string) => boolean,
): CursorSteerReceipt | 'empty' | 'unknown' {
  const boundary = readBoundary(run.nativeInputBoundary);
  if (!boundary || !run.renderedText || !run.nativeTurnId || !snapshot?.rootAvailable || snapshot.contextIncomplete) return 'unknown';
  const { count, hash } = boundary;
  const ids = snapshot.messageIds;
  if (!Number.isSafeInteger(count) || count < 0 || count > ids.length || ids.length - count > MAX_RECEIPT_SUFFIX
    || prefixHash(ids, count) !== hash) return 'unknown';
  let match: CursorSteerReceipt | undefined;
  for (let position = count; position < ids.length; position++) {
    const blob = ids[position]!;
    const read = reader.readMessage(blob);
    if (read.status !== 'ok') return 'unknown';
    if (read.message.role !== 'user' || userQuery(read.message)?.text !== run.renderedText) continue;
    const provider = read.message.providerOptions?.cursor;
    const turn = provider?.requestId;
    if (match || typeof turn !== 'string' || !turn) return 'unknown';
    const same = turn === run.nativeTurnId || run.previousTurnIds?.includes(turn) || sameChain(turn);
    if ((provider?.turnSteer === true) !== same) return 'unknown';
    match = { run, position, blob, turn, fallback: !same };
  }
  return match ?? 'empty';
}

type SteerRequest = AgentSendRequest & { target: NativeTurnTarget; beforeWrite?: () => void };
type SurfaceNavWatch = (listener: (frame: TerminalSurfaceFrame) => void) => () => void;

function createSteerWatch(terminals: AgentHost['terminals'], terminalId: string): SurfaceNavWatch | undefined {
  if (!terminals.watchSurface || terminals.supportsSurfaceWatch?.(terminalId) === false) return undefined;
  return listener => watchCursorSurface(terminals, terminalId, frame => listener(frame), CURSOR_INTERACTION_WATCH_OPTIONS) ?? (() => {});
}

/** Returns undefined only before the fence. After it, every failure belongs to this one attempt. */
export async function submitCursorTerminalSteer(
  host: AgentHost, request: SteerRequest, text: string, storePath: string, live: CursorLive,
): Promise<{ state: 'submitted' } | undefined> {
  const session = request.context.session;
  const terminalId = session.terminalId;
  const chat = request.target.nativeSessionId;
  const version = live.read(chat)?.build;
  if (!terminalId || !request.beforeWrite || !cursorSteerTextReadable(text) || !isCursorSteerBuildVerified(version)) return undefined;
  const runs = await host.runs.find(session.id, { unfinished: true });
  const current = runs.findIndex(run => run.id === request.runId);
  if (current < 0) return undefined;
  const earlier = runs.slice(0, current);
  if (earlier.some(run => run.intent === 'steer' && !run.nativeMessageId && !run.queueReleasedAt)) return undefined;
  const terminal = await host.terminals.get(terminalId).catch(() => undefined);
  if (!terminal || terminal.state !== 'running' || terminal.ownerId) return undefined;
  const pid = await host.terminals.panePid(terminalId).catch(() => undefined);
  if (!pid || live.writerPid(chat) !== pid) return undefined;
  let fenced = false;
  let queued = false;
  let clearing = false;
  let enteringQueue = false;
  let queueWriteStarted = false;
  const beforeWrite = () => {
    request.beforeWrite!();
    const step = live.read(chat);
    if (step?.build !== version || !cursorLiveOpen(step) || !cursorLiveTurnIs(step, request.target.turnId)) {
      throw new AppError('NATIVE_STEER_TARGET_GONE', 'The Cursor request ended or changed', 409);
    }
  };
  const beforeClear = () => {
    const current = host.view.session(session.id);
    if (!current || current.archivedAt || current.terminalHold || current.terminalId !== terminalId || current.nativeSessionId !== chat
      || live.read(chat)?.build !== version || live.writerPid(chat) !== pid) {
      throw new AppError('TERMINAL_INTERACTION_STALE', 'The Cursor terminal binding changed', 409);
    }
  };
  const wake = createCursorSurfaceWake(host.terminals, terminalId, CURSOR_INTERACTION_WATCH_OPTIONS);
  const watch = createSteerWatch(host.terminals, terminalId);
  try {
    return await host.terminals.interact(terminalId, async control => {
      if (!control.surfaceFrame) return undefined;
      const capture = async () => {
        const frame = await control.surfaceFrame?.();
        return frame?.terminalId === terminalId && frame.epoch === terminal.epoch ? frame : undefined;
      };
      const frame = await capture();
      if (!frame || !cursorSteerComposerReady(frame) || text.length > 2 * (frame.cols - 12)) return undefined;
      const reader = new ChatReader(storePath);
      let boundary: string | undefined;
      try { boundary = baseline(reader, version!, pid); } finally { reader.close(); }
      if (!boundary) return undefined;
      beforeWrite();
      await host.commitDispatchFence(request.runId, {
        nativeSessionId: chat, nativeTurnId: request.target.turnId, terminal, renderedText: text, nativeInputBoundary: boundary,
        inputReleaseProofRequired: true,
      });
      fenced = true;
      let pasted = false;
      const unconfirmed = () => new AppError('NATIVE_DELIVERY_UNCONFIRMED', 'The Cursor tray submission was not confirmed', 409);
      try {
        const current = await capture();
        if (!current || !cursorSteerComposerReady(current)) throw unconfirmed();
        const pasteOpts = current.modes?.bracketedPaste === true || current.surfaceEpoch !== undefined
          ? {
              ...(current.modes?.bracketedPaste === true ? { requireBracketedPaste: true } : {}),
              ...(current.surfaceEpoch !== undefined ? { expectSurfaceEpoch: current.surfaceEpoch } : {}),
            }
          : undefined;
        const pasteReceipt = control.writePaste
          ? await (pasteOpts ? control.writePaste(text, false, pasteOpts) : control.writePaste(text, false))
          : (await (pasteOpts ? control.paste(text, false, pasteOpts) : control.paste(text, false)), undefined);
        pasted = true;
        const graph = cursorSteerGraph(version, text);
        // Wait for the PTY bytes to reach the composer, then let the edge capture it again.
        const draft = await waitFor(async () => {
          try { beforeWrite(); } catch (error) { return { error }; }
          const frame = await capture();
          if (!frame || !isAfterWriteReceipt(frame, pasteReceipt) || frame.syncActive === true) return undefined;
          return readSurfaceNode(graph, frame)?.node === 'draft' ? { frame } : undefined;
        }, { timeoutMs: 1800, intervalMs: 40, wake, maxStallAllowanceMs: 0 });
        if (!draft) throw unconfirmed();
        if ('error' in draft) throw draft.error;
        for (const step of ['queue', 'promote'] as const) {
          const writeStepKeys = async (
            keys: string[],
            keyOpts?: { readonly expectSurfaceEpoch?: number },
          ): Promise<TerminalWriteReceipt | undefined> => {
            enteringQueue = step === 'queue';
            try {
              const receipt = control.writeKeys
                ? await (keyOpts !== undefined ? control.writeKeys(keys, keyOpts) : control.writeKeys(keys))
                : (await (keyOpts !== undefined ? control.keys(keys, keyOpts) : control.keys(keys)), undefined);
              if (enteringQueue) { queueWriteStarted = true; queued = true; }
              return receipt;
            } finally { enteringQueue = false; }
          };
          const result = await navigateSurface({
            graph, version, commit: step, target: { node: step === 'queue' ? 'draft' : 'queued', focus: text }, capture,
            press: async (key, keyOpts) => { await writeStepKeys([key], keyOpts); },
            ...(control.writeKeys ? { writeKeys: writeStepKeys } : {}),
            ...(control.writePaste ? { writePaste: control.writePaste.bind(control) } : {}),
            watch,
            beforeCommit: beforeWrite,
          });
          if (result.status !== 'reached') break;
        }
        if (!queued) throw unconfirmed();
      } catch (error) {
        // An Enter which reached the terminal API might have been issued even if the API threw.
        if (pasted && !queueWriteStarted) {
          clearing = true;
          await clearCursorSteerDraft(version, text, capture, control, beforeClear, watch).catch(() => undefined);
        }
        throw error;
      }
      return { state: 'submitted' as const };
    }, { beforeWrite: () => {
      if (clearing) { beforeClear(); return; }
      beforeWrite();
      if (enteringQueue) queueWriteStarted = true;
    } });
  } catch (error) {
    if (fenced && !queued) throw error;
    if (queued) return { state: 'submitted' };
    if (error instanceof AppError && ['TERMINAL_INTERACTION_BUSY', 'TERMINAL_INTERACTION_STALE', 'TERMINAL_DETACHED', 'TERMINAL_NOT_RUNNING'].includes(error.code)) return undefined;
    throw error;
  } finally {
    if (fenced) host.transcript.wake(session.id);
  }
}

export async function withdrawCursorTerminalSteer(
  host: AgentHost, run: AgentRunRef, terminalId: string, live: CursorLive, beforeWrite: () => void,
  noReceipt: () => Promise<boolean>,
): Promise<boolean> {
  const saved = readBoundary(run.nativeInputBoundary);
  const version = saved?.build;
  const text = run.renderedText;
  const chat = run.nativeSessionId;
  if (!saved?.pid || !text || !chat || !isCursorSteerBuildVerified(version)) return false;
  try {
    const terminal = await host.terminals.get(terminalId);
    if (terminal.state !== 'running' || terminal.ownerId || await host.terminals.panePid(terminalId) !== saved.pid) return false;
    const check = () => {
      beforeWrite();
      const step = live.read(chat);
      const stoppedStep = run.nativeTurnId && step && cursorLiveTurnIs(step, run.nativeTurnId) && step.sealed;
      if (step && (step.build !== version || cursorLiveOpen(step) && !stoppedStep)) {
        throw new AppError('NATIVE_RECOVERY_UNSAFE', 'The Cursor input changed before withdrawal', 409);
      }
    };
    const watch = createSteerWatch(host.terminals, terminalId);
    return await host.terminals.interact(terminalId, async control => {
      const result = await navigateSurface({
        graph: cursorSteerWithdrawalGraph(version, text), version, commit: 'withdraw', target: { node: 'staged', focus: text },
        capture: async () => {
          const frame = await control.surfaceFrame?.();
          return frame?.terminalId === terminalId && frame.epoch === terminal.epoch ? frame : undefined;
        },
        press: (key, keyOpts) => (keyOpts !== undefined ? control.keys([key], keyOpts) : control.keys([key])),
        ...(control.writeKeys ? { writeKeys: control.writeKeys.bind(control) } : {}),
        ...(control.writePaste ? { writePaste: control.writePaste.bind(control) } : {}),
        watch,
        beforeCommit: async () => {
          check();
          if (!await noReceipt()) throw new AppError('NATIVE_RECOVERY_UNSAFE', 'A receipt may already exist for the staged input', 409);
        },
      });
      return result.status === 'reached';
    }, { beforeWrite: check });
  } catch { return false; }
  finally { host.transcript.wake(run.sessionId); }
}

async function clearCursorSteerDraft(
  version: string | undefined,
  text: string,
  capture: () => Promise<TerminalSurfaceFrame | undefined>,
  control: AgentTerminalControl,
  beforeCommit: () => void,
  watch?: SurfaceNavWatch,
): Promise<void> {
  const frame = await capture();
  const remainder = frame && cursorSteerDraftRemainder(frame, text);
  if (remainder === undefined) return;
  const clear = (draft: string, rest: string) => navigateSurface({
    graph: cursorSteerGraph(version, draft, { remainder: rest }), version, commit: 'clear-draft',
    target: { node: 'draft', focus: draft }, capture,
    press: (key, keyOpts) => (keyOpts !== undefined ? control.keys([key], keyOpts) : control.keys([key])),
    ...(control.writeKeys ? { writeKeys: control.writeKeys.bind(control) } : {}),
    ...(control.writePaste ? { writePaste: control.writePaste.bind(control) } : {}),
    watch,
    beforeCommit,
  });
  const result = await clear(text, remainder);
  if (remainder && result.status === 'reached' && result.state.node === 'shortDraft') await clear(remainder, '');
}

