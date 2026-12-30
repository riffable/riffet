import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * Narrow, zero-UX-friction execution boundary for remote commands & shells (docs/RIFFET-SSH-V2.md Track 4).
 *
 * Design invariant: NEVER break normal user developer workflows (`git`, `ssh`, `docker`, `xcodebuild`,
 * language toolchains, proxies, or user `$HOME` access). Only strip Riffet's own internal control-plane
 * credentials from child environments and audit/protect `<stateDir>` secret files.
 */

/** Environment variable names or prefixes carrying Riffet's internal control credentials that must not leak into remote child shells. */
const STRIPPED_EXACT_ENV = new Set([
  'RIFFET_ACCESS_TOKEN',
  'RIFFET_AUTH_TOKEN',
  'RIFFET_COOKIE_SECRET',
  'RIFFET_LINK_SECRET',
  'RIFFET_LINK_PSK',
  'RIFFET_MCP_TOKEN',
  'RIFFET_SESSION_TOKEN',
  'RIFFET_INTERNAL_TOKEN',
]);

const STRIPPED_PREFIXES = [
  'RIFFET_SECRET_',
  'RIFFET_PRIVATE_',
  'RIFFET_TOKEN_',
] as const;

/** Sensitive secret files inside `<stateDir>` that must stay mode 0600 and never be exposed over links. */
export const PROTECTED_STATE_SECRET_FILES = [
  'access-token',
  'cookie-secret',
  'sessions.json',
  'link-key.pem',
  'server-tls-key.pem',
  'gate-key.json',
  'gate-server.json',
  'auth.json',
  'devices.json',
  'links.json',
  'security-audit.jsonl',
] as const;

/**
 * Returns a clean child environment for remote exec/shell processes:
 * - Preserves all user developer variables (`PATH`, `HOME`, `SSH_AUTH_SOCK`, `DOCKER_HOST`, `DEVELOPER_DIR`, proxies, etc.).
 * - Strips internal Riffet secret/token environment variables so a remote command cannot read them via `env`.
 */
export function sanitizeRemoteEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides?: Record<string, string>,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (isStrippedEnvKey(key)) continue;
    result[key] = value;
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (isStrippedEnvKey(key)) continue;
      result[key] = value;
    }
  }
  if (!result.TERM) result.TERM = 'xterm-256color';
  return result;
}

export function isStrippedEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (STRIPPED_EXACT_ENV.has(upper)) return true;
  return STRIPPED_PREFIXES.some(prefix => upper.startsWith(prefix));
}

export interface SecretFileAudit {
  file: string;
  path: string;
  exists: boolean;
  modeOk: boolean;
  modeOctal?: string;
}

/** Checks that Riffet's own secret files in `<stateDir>` exist with owner-only permissions (no group/other bits). */
export function auditStateDirSecrets(stateDir: string): SecretFileAudit[] {
  const root = resolve(stateDir);
  return PROTECTED_STATE_SECRET_FILES.map(file => {
    const fullPath = join(root, file);
    let stat;
    try {
      stat = lstatSync(fullPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { file, path: fullPath, exists: false, modeOk: true };
      }
      return { file, path: fullPath, exists: true, modeOk: false };
    }
    if (process.platform === 'win32') {
      return { file, path: fullPath, exists: true, modeOk: !stat.isSymbolicLink() };
    }
    const mode = stat.mode & 0o777;
    // Reject symlinks (including dangling symlinks) and any group/world read/write/exec bits (0o077).
    const modeOk = !stat.isSymbolicLink() && (mode & 0o077) === 0;
    return { file, path: fullPath, exists: true, modeOk, modeOctal: mode.toString(8).padStart(4, '0') };
  });
}

export interface SandboxCapabilities {
  platform: NodeJS.Platform;
  landlockSupported: boolean;
  stateDirIsolatedByMode: boolean;
  weakSecretFiles: string[];
}

/**
 * Probes host sandbox & state-dir protection readiness without imposing any breaking restrictions.
 * Linux Landlock support is detected via `/sys/kernel/security/lsm` when readable.
 */
export function detectSandboxCapabilities(stateDir: string): SandboxCapabilities {
  const audits = auditStateDirSecrets(stateDir);
  const weakSecretFiles = audits.filter(entry => entry.exists && !entry.modeOk).map(entry => entry.file);
  let stateDirIsolatedByMode = true;
  if (process.platform !== 'win32' && existsSync(stateDir)) {
    try {
      const dirMode = statSync(stateDir).mode & 0o777;
      stateDirIsolatedByMode = (dirMode & 0o077) === 0;
    } catch {
      stateDirIsolatedByMode = false;
    }
  }
  let landlockSupported = false;
  if (process.platform === 'linux') {
    try {
      const lsm = readFileSync('/sys/kernel/security/lsm', 'utf8');
      landlockSupported = lsm.split(',').map(s => s.trim()).includes('landlock');
    } catch {
      landlockSupported = false;
    }
  }
  return {
    platform: process.platform,
    landlockSupported,
    stateDirIsolatedByMode,
    weakSecretFiles,
  };
}
