import { runProcess } from '@riffet/plugin-api/kit';

export * from '../../../../../packages/plugin-api/src/kit/cli-check.js';

/** Version and help probes accept only complete output from a successful CLI. */
export async function runCliProbe(command: string, args: string[], options: {
  timeoutMs: number; maxBuffer: number; cwd?: string; env?: NodeJS.ProcessEnv;
}): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr, stdoutData, stderrData, code, spawnErrorCode, timedOut, truncated } = await runProcess(command, args, {
    cwd: options.cwd ?? process.cwd(), env: options.env, timeoutMs: options.timeoutMs, maxOutputBytes: 2 * options.maxBuffer,
  });
  if (spawnErrorCode) throw Object.assign(new Error(`Could not start ${command}`), { code: spawnErrorCode });
  if (timedOut) throw new Error(`${command} probe timed out`);
  if (truncated || Math.max(stdoutData.length, stderrData.length) > options.maxBuffer) throw new Error(`${command} probe output exceeded its limit`);
  if (code !== 0) throw new Error(`${command} probe failed`);
  return { stdout, stderr };
}
