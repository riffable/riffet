import { CHANGES_BUDGET, SERVER_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { exec } from '../exec.js';

/** One request per process. No history database, daemon or persistent workspace registration. */
export async function runChangesCommand<T>(bin: string, operation: 'command-snapshot' | 'command-diff' | 'checkpoint-files',
  request: { root: string; folder: string; [key: string]: unknown }, timeout: number, env?: NodeJS.ProcessEnv): Promise<T> {
  const { stdout } = await exec(bin, [operation], {
    input: JSON.stringify({ maxFiles: CHANGES_BUDGET.maxFiles, totalBytes: CHANGES_BUDGET.captureBytes,
      fileBytes: CHANGES_BUDGET.fileBytes, ...request }),
    timeout, env, maxBuffer: SERVER_BUDGET.observedPatchBufferBytes,
  });
  return JSON.parse(stdout) as T;
}
