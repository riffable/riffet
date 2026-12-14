import { basename } from 'node:path';
import { AppError } from '../../errors.js';
import type { ExternalHolder, ExternalSessionEntry, ExternalSessionScan, NativeBackendHost, NativeBackendProfileConfig } from '../types.js';
import type { CodexAppServerClient } from '../shared/codex-app-server.js';
import { EXTERNAL_CACHE_MS, holderOf, listExternalThreads, scanProcesses } from './external.js';
import { executableOf } from './config.js';
import type { CodexFlavor } from './flavors.js';
import type { Project } from '../../../../../packages/contracts/src/index.js';

interface ExternalSessionsContext {
  readonly flavor: CodexFlavor;
  withManagementTransport<T>(project: Project | undefined, profile: NativeBackendProfileConfig, action: (transport: CodexAppServerClient) => Promise<T>): Promise<T>;
  /** The addresses of the app-servers this adapter's own runtimes are connected to. */
  ownAddresses(): Iterable<string>;
}

/**
 * Listing the CLI threads that Riffet did not start, and telling who holds one. It owns the cache of
 * thread lists; it does not own sessions, and importing a thread is the core's job.
 */
export class CodexExternalSessions {
  /** Recent `list` results: a scan starts a management app-server. */
  private readonly scans = new Map<string, { at: number; entries: ExternalSessionEntry[] }>();

  constructor(private readonly ctx: ExternalSessionsContext) {}

  async list(host: NativeBackendHost, profile: NativeBackendProfileConfig, options: ExternalSessionScan): Promise<ExternalSessionEntry[]> {
    const key = `${profile.id}:${options.includeNonInteractive}:${options.limit}`;
    let cached = this.scans.get(key);
    if (!cached || Date.now() - cached.at > EXTERNAL_CACHE_MS) {
      const entries = await this.ctx.withManagementTransport(undefined, profile, async transport => {
        // A slow start or page must not outlive the caller.
        const aborted = new Promise<never>((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
        aborted.catch(() => undefined);
        return await Promise.race([
          listExternalThreads(params => transport.request<unknown>('thread/list', params, 30_000), options),
          aborted,
        ]);
      });
      cached = { at: Date.now(), entries };
      this.scans.set(key, cached);
    }
    const { executables, own } = this.targets(profile);
    const { rows } = await scanProcesses(executables, new Set(cached.entries.map(entry => entry.nativeSessionId)));
    return cached.entries.map(entry => {
      const live = holderOf(rows, entry.nativeSessionId, executables, own);
      return live ? { ...entry, live } : entry;
    });
  }

  async holder(_host: NativeBackendHost, profile: NativeBackendProfileConfig, threadId: string): Promise<ExternalHolder | undefined> {
    const { executables, own } = this.targets(profile);
    const { rows, complete } = await scanProcesses(executables, new Set([threadId]));
    const holder = holderOf(rows, threadId, executables, own);
    if (!holder && !complete) throw new AppError('PROCESS_UNVERIFIED', 'Could not verify the external CLI process', 409);
    return holder;
  }

  private targets(profile: NativeBackendProfileConfig) {
    const executables = new Set([this.ctx.flavor.command, basename(executableOf(profile, this.ctx.flavor))]);
    return { executables, own: new Set(this.ctx.ownAddresses()) };
  }
}
