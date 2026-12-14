import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { BuildInfo } from '@contracts';

declare const __RIFFET_BUILD_RECORD__: { build: BuildInfo; sourceRoot: string };

function sourceBuildRecord(): { build: BuildInfo; sourceRoot?: string } {
  try {
    // tsx development only. A built program always uses its frozen embedded identity.
    const script = fileURLToPath(new URL('../../../scripts/build-info.mjs', import.meta.url));
    return JSON.parse(execFileSync(process.execPath, [script, '--stdout'], { encoding: 'utf8', timeout: 20_000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch {
    return { build: { version: 'unknown', buildNumber: 0, tag: null, commit: null, dirty: true } };
  }
}

const record = typeof __RIFFET_BUILD_RECORD__ === 'undefined' ? sourceBuildRecord() : __RIFFET_BUILD_RECORD__;
export const SERVER_BUILD: BuildInfo = Object.freeze({ ...record.build });
export const SERVER_VERSION = SERVER_BUILD.version;
/** Private local association. Never include in public health/check responses. Empty in public builds. */
export const SOURCE_ROOT: string | undefined = record.sourceRoot || undefined;

export type ServerManager = 'cli' | 'launchd' | 'app' | 'watchdog';

/** Who keeps this process running, as the launcher that started it reported (`RIFFET_MANAGED_BY`). */
export function serverManager(env: NodeJS.ProcessEnv = process.env): ServerManager | undefined {
  const value = env.RIFFET_MANAGED_BY;
  return value === 'cli' || value === 'launchd' || value === 'app' || value === 'watchdog' ? value : undefined;
}

/**
 * Read once at startup and removed from the environment, so the terminals and agents this server
 * spawns (and any server started from one of them) do not inherit a launcher that is not theirs.
 */
export const LAUNCHED_BY: ServerManager | undefined = serverManager();
delete process.env.RIFFET_MANAGED_BY;

/** PID of the lightweight `--supervise` watchdog process, when started by one; removed from env so children never inherit it. */
export const SUPERVISOR_PID: number | undefined = (() => {
  const raw = Number(process.env.RIFFET_SUPERVISOR_PID);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : undefined;
})();
delete process.env.RIFFET_SUPERVISOR_PID;

/** Whether the server runs on the macOS App's bundled Node runtime (`RIFFET_BUNDLED_NODE=1`). */
export const BUNDLED_NODE = process.env.RIFFET_BUNDLED_NODE === '1';

/**
 * Path to the private `riffet-mux` binary bundled inside the macOS App or distribution package
 * (`RIFFET_BUNDLED_MUX`), read once and removed from the environment so user terminals and agents
 * never inherit the host override.
 */
export const BUNDLED_MUX: string | undefined = process.env.RIFFET_BUNDLED_MUX?.trim() || undefined;
delete process.env.RIFFET_BUNDLED_MUX;

/**
 * Path to the private `riffet-index` binary bundled inside the macOS App or distribution package
 * (`RIFFET_BUNDLED_INDEX`), read once and removed from the environment so child processes never inherit it.
 */
export const BUNDLED_INDEX: string | undefined = process.env.RIFFET_BUNDLED_INDEX?.trim() || undefined;
delete process.env.RIFFET_BUNDLED_INDEX;
