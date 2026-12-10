import { afterEach, expect } from 'vitest';
import { lifecycleViolations } from '../apps/server/src/store/run-lifecycle.js';

// A run transition its lifecycle does not allow fails the test that made it, also when the write was refused inside a
// handler that swallows errors (`apps/server/src/store/runs.ts#transitionNativeRun`).
const seen: string[] = [];
lifecycleViolations.report = message => { seen.push(message); };
afterEach(() => {
  expect(seen.splice(0), 'run transitions the lifecycle does not allow').toEqual([]);
});
