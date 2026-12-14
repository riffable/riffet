import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import os from 'node:os';
import { promisify } from 'node:util';
import { LINK_BUDGET, type RemoteCapabilityId, type RemoteServerInfo } from '../../../../packages/contracts/src/index.js';

/**
 * Target-side environment discovery for `GET /api/remote/info` (docs/REMOTE-EXEC.md §4): OS facts,
 * shell paths, disk free space and a TTL-cached probe of common developer toolchains. Every probe
 * is best-effort: a missing or slow tool is simply absent from `toolchains` and never fails the call.
 */

const execFileAsync = promisify(execFile);

/** Upper bound for one `--version` probe; a hung installer must not hold up `remote_list`. */
const TOOL_PROBE_TIMEOUT_MS = 3_000;
/** Version strings are one short first line; cap it so a verbose banner cannot grow the cache. */
const VERSION_MAX_CHARS = 120;
const GIB = 1024 ** 3;

const TOOL_PROBES: readonly { id: string; args: readonly string[] }[] = [
  { id: 'git', args: ['--version'] },
  { id: 'node', args: ['--version'] },
  { id: 'pnpm', args: ['--version'] },
  { id: 'python3', args: ['--version'] },
  { id: 'cargo', args: ['--version'] },
  { id: 'go', args: ['version'] },
  { id: 'java', args: ['-version'] },
  { id: 'xcodebuild', args: ['-version'] },
  { id: 'xcodegen', args: ['--version'] },
  { id: 'xcrun', args: ['--version'] },
  { id: 'pod', args: ['--version'] },
  { id: 'docker', args: ['--version'] },
  { id: 'ffmpeg', args: ['-version'] },
];

/** Shells this host can run; the default deliberately prefers bash over zsh (REMOTE-EXEC.md §5). */
export function detectShells(): { default: string; available: string[] } {
  if (process.platform === 'win32') {
    const cmd = process.env.COMSPEC?.trim() || 'cmd.exe';
    return { default: cmd, available: [cmd] };
  }
  const candidates = ['/bin/bash', '/bin/zsh', '/bin/sh'];
  const available = candidates.filter(path => existsSync(path));
  // Match RemoteJobManager's spawn default: bash when present, otherwise the POSIX sh, never zsh.
  const defaultShell = existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
  return { default: defaultShell, available };
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return value === null || value === undefined ? '' : String(value);
}

function conciseVersion(stdout: unknown, stderr: unknown): string | undefined {
  // java -version writes to stderr; tools differ, so inspect both and take the first non-empty line.
  const line = `${asText(stdout)}\n${asText(stderr)}`.split(/\r?\n/).map(item => item.trim()).find(Boolean);
  if (!line) return undefined;
  return line.length > VERSION_MAX_CHARS ? `${line.slice(0, VERSION_MAX_CHARS)}…` : line;
}

async function probeToolchain(tool: string, args: readonly string[]): Promise<[string, string] | undefined> {
  try {
    const { stdout, stderr } = await execFileAsync(tool, [...args], {
      timeout: TOOL_PROBE_TIMEOUT_MS,
      windowsHide: true,
      // Version probes never need the ambient environment beyond PATH/HOME.
      env: process.env,
    });
    const version = conciseVersion(stdout, stderr);
    return version ? [tool, version] : undefined;
  } catch {
    // ENOENT, timeout or a non-zero version exit: the tool is not usable for discovery.
    return undefined;
  }
}

async function freeDiskGiB(path: string): Promise<number | undefined> {
  try {
    const stats = await statfs(path);
    const blockSize = Number(stats.bsize);
    const freeBlocks = Number(stats.bavail);
    if (!Number.isFinite(blockSize) || !Number.isFinite(freeBlocks) || blockSize <= 0 || freeBlocks <= 0) return undefined;
    return Math.round((freeBlocks * blockSize) / GIB * 10) / 10;
  } catch {
    return undefined;
  }
}

export interface RemoteInfoOptions {
  /** Replace cached toolchain probes even inside the TTL window. */
  refresh?: boolean;
  /** Live active-job count supplied by the wiring layer (`RemoteJobManager#activeCount`). */
  activeJobs?: number;
  /** Per-call capability override; falls back to the constructor/default set. */
  capabilities?: RemoteCapabilityId[];
  /** Advertise `pty-jobs-v1` in addition to the resolved capability set. */
  pty?: boolean;
}

export interface RemoteInfoServiceOptions {
  capabilities?: RemoteCapabilityId[];
  /** When true, include `pty-jobs-v1` in the default capability set. */
  pty?: boolean;
}

const BASE_CAPABILITIES: RemoteCapabilityId[] = ['exec-jobs-v1', 'file-transfer-v1', 'dir-sync-v1'];

export class RemoteInfoService {
  private readonly defaultCapabilities: RemoteCapabilityId[];
  private toolchains: Record<string, string> | undefined;
  private probedAt = 0;
  private inflight: Promise<Record<string, string>> | undefined;

  constructor(options: RemoteInfoServiceOptions = {}) {
    const capabilities = options.capabilities && options.capabilities.length
      ? [...options.capabilities]
      : [...BASE_CAPABILITIES];
    if (options.pty && !capabilities.includes('pty-jobs-v1')) capabilities.push('pty-jobs-v1');
    this.defaultCapabilities = capabilities;
  }

  /** Discovers and returns the target environment description. */
  async getInfo(options: RemoteInfoOptions = {}): Promise<RemoteServerInfo> {
    const toolchains = options.refresh ? await this.probeAll() : await this.cachedToolchains();
    const homeDir = os.homedir();
    const tmpDir = os.tmpdir();
    // statfs the home directory first; on a locked-down host fall back to the temp directory.
    const diskFreeGiB = (await freeDiskGiB(homeDir)) ?? (await freeDiskGiB(tmpDir));
    const shells = detectShells();
    const capabilities = options.capabilities && options.capabilities.length
      ? [...options.capabilities]
      : [...this.defaultCapabilities];
    if (options.pty && !capabilities.includes('pty-jobs-v1')) capabilities.push('pty-jobs-v1');

    return {
      platform: {
        os: process.platform,
        arch: process.arch,
        release: os.release(),
        cpus: os.cpus().length,
        memoryGiB: Math.round((os.totalmem() / GIB) * 10) / 10,
      },
      shell: shells,
      homeDir,
      tmpDir,
      ...(diskFreeGiB !== undefined ? { diskFreeGiB } : {}),
      capabilities,
      toolchains: { ...toolchains },
      activeJobs: Math.max(0, Math.trunc(options.activeJobs ?? 0)),
    };
  }

  private async cachedToolchains(): Promise<Record<string, string>> {
    const fresh = this.toolchains !== undefined && Date.now() - this.probedAt < LINK_BUDGET.infoCacheTtlMs;
    if (fresh) return this.toolchains as Record<string, string>;
    if (this.inflight) return this.inflight;
    this.inflight = this.probeAll().then(map => {
      this.toolchains = map;
      this.probedAt = Date.now();
      this.inflight = undefined;
      return map;
    }).catch(error => {
      this.inflight = undefined;
      throw error;
    });
    return this.inflight;
  }

  private async probeAll(): Promise<Record<string, string>> {
    const results = await Promise.all(TOOL_PROBES.map(probe => probeToolchain(probe.id, probe.args)));
    const toolchains: Record<string, string> = {};
    for (const result of results) {
      if (result) toolchains[result[0]] = result[1];
    }
    // A forced refresh still updates the TTL cache.
    this.toolchains = toolchains;
    this.probedAt = Date.now();
    return toolchains;
  }
}
