import { randomUUID } from 'node:crypto';
import { DEVICE_BUDGET, VIRTUAL_SCREEN_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { AppError } from '../errors.js';
import type { Store } from '../store.js';
import { previewImageMimeType } from '../workspace/index.js';
import type { StoredDeviceCall } from './devices.js';
import { recentObservation, SCREEN_PLUGIN, type RecentObservation } from './screen-frames.js';

export interface DecisionScope {
  granted(): boolean;
  regions?: Record<string, number[]>;
  onHandoff?(): void;
}

export function isScreenHandoff(code: string): boolean {
  return ['DEVICE_HANDOFF_REQUIRED', 'DEVICE_STOPPED', 'DEVICE_DENIED', 'DEVICE_NOT_ALLOWED'].includes(code);
}

export interface DecisionWatch {
  stop(): void;
  changed?: { afterMs: number; region?: string; image?: Buffer };
  failure?: { code: string; message?: string };
}

export function watching(args: Record<string, unknown>) {
  return args.pluginId === SCREEN_PLUGIN && args.op === 'watch_frame' &&
    (args.args as { decisionWatch?: unknown } | undefined)?.decisionWatch === true;
}

// A background picture belongs only to this live decision. Never save it to the workspace.
export function attachChange(call: StoredDeviceCall, input: unknown) {
  const encoded = (input as { dataBase64?: unknown } | null)?.dataBase64;
  const invalid = () => new AppError('INVALID_ATTACHMENT', 'Expected one screen image');
  if (call.changeImage || typeof encoded !== 'string' || encoded.length > Math.ceil(DEVICE_BUDGET.photoMaxBytes / 3) * 4) throw invalid();
  const data = Buffer.from(encoded, 'base64');
  const mimeType = previewImageMimeType(data);
  if (!mimeType || data.toString('base64') !== encoded) throw invalid();
  const fileId = randomUUID();
  call.fileIds = [fileId];
  call.changeImage = data;
  return { fileId, name: 'change', mimeType, size: data.length };
}

export function activeDecision(store: Store, sessionId: string, scope: DecisionScope) {
  const run = store.listActiveRuns(sessionId)[0];
  if (!run) return;
  return () => {
    try {
      return store.listActiveRuns(sessionId).some(r => r.id === run.id) &&
        !store.getSession(sessionId).archivedAt && scope.granted();
    } catch { return false; }
  };
}

// A change in a different area interrupts a wait, but never proves its condition.
export function observedWait(args: Record<string, unknown>, region?: number[]) {
  const request = args.args as Record<string, unknown> | undefined;
  const rois = request?.rois;
  if (args.op !== 'wait_visual' || !Array.isArray(rois)) return;
  // The automatic observer only checked the default difference threshold.
  if (request?.lumaCondition !== undefined || request?.minChangeRatio !== undefined || request?.stableAfterChangeMs !== undefined) return;
  const full = [0, 0, 999, 999];
  const matchedRoi = rois.findIndex(box => Array.isArray(box) && box.length === full.length &&
    (full.every((v, i) => box[i] === v) || region?.every((v, i) => box[i] === v)));
  if (matchedRoi >= 0) return { changed: true, matchedRoi };
}

// One observer per control stream. Only the picture returned to the model can authorize input.
// Successive observations never advance that pointer, even if the screen changes back.
export function startWatch(
  store: Store, frame: RecentObservation, scope: DecisionScope, active: () => boolean,
  send: (args: Record<string, unknown>, timeoutMs: number, signal: AbortSignal) => Promise<StoredDeviceCall>,
  release: () => void,
): DecisionWatch {
  const controller = new AbortController();
  const { signal } = controller;
  const watch: DecisionWatch = { stop() {
    if (signal.aborted) return;
    offLists();
    offRun();
    release();
    controller.abort();
  } };
  const check = () => { if (!active()) watch.stop(); };
  const offLists = store.onListsChanged(check);
  const offRun = store.onRunChanged(run => { if (run.sessionId === frame.sessionId) check(); });
  const areas = Object.entries(scope.regions ?? {});
  const rois = areas.length ? areas.map(([, area]) => area) : undefined;
  async function monitor() {
    let source = frame;
    while (!signal.aborted && active()) {
      const timeoutMs = Math.floor(DEVICE_BUDGET.screenStepTimeoutMs - (performance.now() - frame.at));
      if (timeoutMs <= 0) break;
      const args = { decisionWatch: true, frameId: source.frameId, timeoutMs, ...(rois && { rois }) };
      const call = await send(args, timeoutMs + VIRTUAL_SCREEN_BUDGET.statusTimeoutMs, signal);
      const outcome = call.receipt?.outcome;
      if (!outcome?.ok) {
        // An accepted handoff ends this delegation even if the stream closed just
        // after the answer. Calls cancelled before the answer have no receipt.
        if (outcome && isScreenHandoff(outcome.code)) {
          watch.failure = { code: outcome.code, message: outcome.message };
          scope.onHandoff?.();
        }
        break;
      }
      if (signal.aborted) return;
      const result = outcome.result;
      if (result.changed !== true) break;
      const next = recentObservation(undefined, frame.sessionId, call.args, result);
      const same = next && next.viewport === frame.viewport;
      watch.changed ??= {
        afterMs: Math.round(performance.now() - frame.at),
        region: typeof result.matchedRoi === 'number' ? areas[result.matchedRoi]?.[0] : undefined,
        image: same && call.fileIds?.[0] === result.fileId ? call.changeImage : undefined,
      };
      if (!same || next.frameId === source.frameId || !result.samples) break;
      source = next;
    }
    if (!watch.changed && !watch.failure) watch.stop();
  }
  void monitor().catch(() => watch.stop());
  return watch;
}
