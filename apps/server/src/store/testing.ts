import type { NativeDeliveryState, NativeRunDetails, Run } from '../../../../packages/contracts/src/index.js';
import type { Store } from '../store.js';
import { withLifecycle } from './run-lifecycle.js';

/**
 * Test support. Puts a run in a state as if dispatch had brought it there, without walking the lifecycle's edges one
 * by one (`run-lifecycle.ts#illegalEdge` refuses the jump). Takes what `Store.transitionNativeRun` takes and announces
 * the run the same way.
 */
export function seedNativeRun(store: Store, id: string, expectedDelivery: NativeDeliveryState[], nativePatch: Partial<NativeRunDetails>, runPatch: Partial<Run> = {}): Run | undefined {
  const current = store.getRun(id);
  if (!current.native || !expectedDelivery.includes(current.native.delivery)) return undefined;
  const seeded: Run = { ...current, ...runPatch, ...('error' in runPatch && !('errorRef' in runPatch) ? { errorRef: undefined } : {}), native: withLifecycle({ ...current.native, ...nativePatch }, undefined) };
  store.db.prepare('UPDATE runs SET json=? WHERE id=?').run(JSON.stringify(seeded), id);
  return store.transitionNativeRun(id, [seeded.native!.delivery], {});
}

/** Test support. `Store.updateRun` for a native run whose state the test declares outright (a turn that has ended). */
export function seedRun(store: Store, id: string, patch: Partial<Run>): Run {
  const current = store.getRun(id);
  const seeded: Run = { ...current, ...patch, ...('error' in patch && !('errorRef' in patch) ? { errorRef: undefined } : {}) };
  if (seeded.native) seeded.native = withLifecycle(seeded.native, undefined);
  store.db.prepare('UPDATE runs SET json=? WHERE id=?').run(JSON.stringify(seeded), id);
  return seeded.native ? store.transitionNativeRun(id, [seeded.native.delivery], {})! : store.updateRun(id, {});
}
