import path from 'node:path';
import type { CodeIndexStatus, CodeModule, CodeOutline, CodeSymbolResults, SearchResults } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import type { ServerResourcePolicy } from '../memory/resource-policy.js';
import type { DefinitionLines, DefinitionScan, IndexedReferences, NavSymbolLookup, ReferenceScan } from './code-nav.js';
import { indexExecutable, preferredIndexBackend } from './index-bin.js';
import { IndexDaemonClient, type NativeIndexStatus, type RankedPathItem, type WorkspaceChangeEvent } from './index-client.js';
import type { SearchOptions } from './search-options.js';
import type { SymbolLookup } from './symbols/indexes.js';
import type { Declaration } from './symbols/store.js';

const NATIVE_SYMBOL_FAMILIES = new Set(['jvm', 'ts', 'rust', 'python', 'go']);
const FAILED_BUILD_COOLDOWN_MS = 60_000;

interface BuildFailure {
  error: string;
  at: number;
}

function parseBuiltAt(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return new Date(value).toISOString();
  if (typeof value === 'string' && value) return value;
  return undefined;
}

function toCodeIndexStatus(
  status: NativeIndexStatus | undefined,
  building: boolean,
  failure?: BuildFailure,
): CodeIndexStatus {
  if (!status) {
    if (building) return { state: 'building', files: 0, done: 0, symbols: 0, phase: 'parsing' };
    if (failure) return { state: 'failed', files: 0, done: 0, symbols: 0, error: failure.error };
    return { state: 'idle', files: 0, done: 0, symbols: 0 };
  }
  const sym = (status as unknown as {
    symbols?: { state?: string; files?: number; done?: number; symbols?: number; builtAt?: number | string; error?: string };
  }).symbols;
  const files = typeof sym?.files === 'number' && sym.files > 0 ? sym.files : status.files;
  const symbols = typeof status.symbolCount === 'number' ? status.symbolCount : (typeof sym?.symbols === 'number' ? sym.symbols : 0);
  const builtAt = parseBuiltAt(sym?.builtAt);
  if (building) {
    return {
      state: 'building',
      files,
      done: 0,
      symbols,
      ...(builtAt ? { builtAt } : {}),
      phase: 'parsing',
    };
  }
  if (failure) {
    return {
      state: 'failed',
      files,
      done: 0,
      symbols,
      ...(builtAt ? { builtAt } : {}),
      error: failure.error,
    };
  }
  const state: CodeIndexStatus['state'] = status.symbolState === 'ready' || sym?.state === 'ready'
    ? 'ready'
    : status.symbolState === 'failed' || sym?.state === 'failed' || status.state === 'failed'
      ? 'failed'
      : 'idle';
  const done = state === 'ready' ? files : (typeof sym?.done === 'number' ? sym.done : 0);
  const error = status.error ?? sym?.error;
  return {
    state,
    files,
    done,
    symbols,
    ...(builtAt ? { builtAt } : {}),
    ...(error ? { error } : {}),
  };
}

/**
 * Seam between `WorkspaceService` and the native `riffet-index` daemon.
 * When `riffet-index` is unavailable or `RIFFET_INDEX_BACKEND=legacy` is set, every method returns
 * `undefined` so `WorkspaceService` transparently runs its legacy `FileIndex` / `ripgrep` path.
 * User-query errors (`INVALID_QUERY`) always propagate rather than falling back silently.
 */
export class WorkspaceIndexEngine {
  private client?: IndexDaemonClient;
  private readonly enabled: boolean;
  private disabledUntil = 0;
  private readonly buildingRoots = new Map<string, { promise: Promise<void>; abort: AbortController }>();
  private readonly failedRoots = new Map<string, BuildFailure>();

  constructor(private readonly options: {
    stateDir: string;
    bin?: string;
    backend?: 'native' | 'legacy';
    ephemeral?: boolean;
    policy?: ServerResourcePolicy['index'];
    watchRoots?: number;
    replayBytes?: number;
  }) {
    const backend = options.backend ?? preferredIndexBackend();
    const bin = options.bin ?? (backend === 'native' ? indexExecutable() : undefined);
    this.enabled = backend === 'native' && Boolean(bin);
    if (this.enabled && bin) {
      const idleExitMs = options.ephemeral
        ? Math.min(15_000, options.policy?.daemonIdleExitMs ?? 15_000)
        : options.policy?.daemonIdleExitMs;
      this.client = new IndexDaemonClient({
        bin,
        stateDir: options.stateDir,
        ...(idleExitMs !== undefined ? { idleExitMs } : {}),
        ...(options.policy ? {
          maxWorkspaces: options.policy.maxWorkspaces,
          maxWatches: options.policy.maxWatches,
          workspaceIdleMs: options.policy.workspaceIdleMs,
          threads: options.policy.threads,
        } : {}),
        ...(options.watchRoots !== undefined ? { watchRoots: options.watchRoots } : {}),
        ...(options.replayBytes !== undefined ? { replayBytes: options.replayBytes } : {}),
      });
    }
  }

  get active(): boolean {
    return this.enabled && Boolean(this.client) && Date.now() >= this.disabledUntil;
  }

  /** True when native daemon watching is configured (unaffected by transient RPC cooldowns). */
  isNativeWatchingEnabled(): boolean {
    return this.enabled && Boolean(this.client);
  }

  private handleFailure(error: unknown): undefined {
    if (error instanceof AppError && error.code === 'INVALID_QUERY') throw error;
    if (error instanceof Error && error.message === 'aborted') throw error;
    // Brief cooldown after a daemon failure so bursty requests fall back cleanly without spawn storms.
    this.disabledUntil = Date.now() + 5_000;
    return undefined;
  }

  async findPaths(root: string, query: string, limit: number, offset: number, within = ''): Promise<RankedPathItem[] | undefined> {
    if (!this.active || !this.client) return undefined;
    try { return await this.client.findPaths(root, query, limit, offset, within); }
    catch (error) { return this.handleFailure(error); }
  }

  async search(root: string, within: string, query: string, limit: number, offset: number, signal?: AbortSignal, options: SearchOptions = {}): Promise<SearchResults | undefined> {
    if (!this.active || !this.client) return undefined;
    if (signal?.aborted) return { hits: [], more: false };
    try {
      const result = await this.client.search(root, within, query, limit, offset, signal, options);
      return { hits: result.hits, more: result.more, ...(result.incomplete ? { incomplete: result.incomplete } : {}) };
    } catch (error) {
      if (signal?.aborted && error instanceof Error && error.message === 'aborted') {
        return { hits: [], more: false };
      }
      return this.handleFailure(error);
    }
  }

  async modules(root: string, projectName: string): Promise<CodeModule[] | undefined> {
    if (!this.active || !this.client) return undefined;
    try { return await this.client.modules(root, projectName); }
    catch (error) { return this.handleFailure(error); }
  }

  async resolveSuffix(root: string, suffix: string): Promise<string | undefined | null> {
    if (!this.active || !this.client) return null;
    try { return await this.client.resolveSuffix(root, suffix); }
    catch (error) { this.handleFailure(error); return null; }
  }

  async prepareHistoryWatch(): Promise<boolean> {
    if (!this.active || !this.client) return false;
    try { return (await this.client.rpc({ op: 'hello' })).ok === true; }
    catch (error) { this.handleFailure(error); return false; }
  }

  async ensureIndex(root: string, options?: { trigram?: boolean; symbols?: boolean; watch?: boolean; signal?: AbortSignal }): Promise<NativeIndexStatus | undefined> {
    if (!this.active || !this.client) return undefined;
    try { return await this.client.ensureIndex(root, options); }
    catch (error) { return this.handleFailure(error); }
  }

  async rebuildIndex(root: string, options?: { trigram?: boolean; symbols?: boolean; signal?: AbortSignal }): Promise<NativeIndexStatus | undefined> {
    if (!this.active || !this.client) return undefined;
    try { return await this.client.rebuildIndex(root, options); }
    catch (error) { return this.handleFailure(error); }
  }

  async indexStatus(root: string): Promise<NativeIndexStatus | undefined> {
    if (!this.active || !this.client) return undefined;
    try { return await this.client.indexStatus(root); }
    catch (error) { return this.handleFailure(error); }
  }

  async outlineText(path: string, text: string): Promise<CodeOutline | undefined> {
    if (!this.active || !this.client) return undefined;
    try {
      const response = await this.client.rpc({ op: 'outline_text', path, text }, { timeoutMs: 10_000 });
      if (response.path === path && Array.isArray(response.items)) return { path, items: response.items };
    } catch { /* older Index, unsupported language, or over budget */ }
    return undefined;
  }

  async outline(root: string, relPath: string): Promise<CodeOutline | undefined> {
    if (!this.active || !this.client) return undefined;
    try { return await this.client.outline(root, relPath); }
    catch (error) { return this.handleFailure(error); }
  }

  async symbolSearch(root: string, query: string, options: { types: boolean; limit: number }): Promise<CodeSymbolResults | undefined> {
    if (!this.active || !this.client) return undefined;
    const key = path.resolve(root);
    try {
      const result = await this.client.symbolSearch(root, query, options);
      // If the daemon already has a ready symbol index, serve its matches even
      // while a background ensure/rebuild (e.g. trigram-only) is still in flight.
      if (result.index.state === 'ready') {
        return { items: result.items, index: result.index };
      }
      const building = this.buildingRoots.has(key);
      const failure = this.failedRoots.get(key);
      const statusLike = {
        state: result.index.state,
        symbolState: result.index.state,
        files: result.index.files,
        indexedFiles: result.index.files,
        trigramBytes: 0,
        deltaFiles: 0,
        symbolCount: result.index.symbols,
        ...(result.index.error ? { error: result.index.error } : {}),
        symbols: result.index,
      } as unknown as NativeIndexStatus;
      const index = toCodeIndexStatus(statusLike, building, failure);
      if (index.state !== 'ready') {
        return { items: [], index };
      }
      return { items: result.items, index };
    } catch (error) {
      if (error instanceof Error && /timed out/i.test(error.message)) {
        return {
          items: [],
          index: { state: 'failed', files: 0, done: 0, symbols: 0, error: error.message },
        };
      }
      return this.handleFailure(error);
    }
  }

  async declarations(root: string, name: string): Promise<Declaration[] | undefined> {
    if (!this.active || !this.client) return undefined;
    try {
      const res = await this.client.declarations(root, name);
      return res.ready ? res.items : undefined;
    } catch (error) {
      return this.handleFailure(error);
    }
  }

  async resources(root: string, type: string, name: string): Promise<Array<{ path: string; line: number }> | undefined> {
    if (!this.active || !this.client) return undefined;
    try {
      const res = await this.client.resources(root, type, name);
      return res.ready ? res.items : undefined;
    } catch (error) {
      return this.handleFailure(error);
    }
  }

  async wordFiles(root: string, word: string, within: string, scan?: ReferenceScan): Promise<IndexedReferences> {
    if (!this.active || !this.client) return undefined;
    try {
      return await this.client.wordFiles(root, word, within, scan);
    } catch (error) {
      if (scan?.signal?.aborted) return { locations: [], complete: false };
      return this.handleFailure(error);
    }
  }

  /**
   * Composite `NavSymbolLookup` for `CodeNav`: prefers native `riffet-index` multi-language
   * symbols/resources and universal trigram `wordFiles` when built, falling back to the legacy
   * JVM-only SQLite `SymbolIndexes` exclusively for JVM files.
   */
  createSymbolLookup(fallback: SymbolLookup): NavSymbolLookup {
    const engine = this;
    let nativeAnsweredChanged = false;
    return {
      get allLanguageWordFiles(): boolean {
        return engine.enabled;
      },
      supportsFamily(family: string): boolean {
        return engine.active ? NATIVE_SYMBOL_FAMILIES.has(family) : family === 'jvm';
      },
      async definitionLines(root: string, scan: DefinitionScan): Promise<DefinitionLines | undefined> {
        if (!engine.active || !engine.client || scan.signal?.aborted) return undefined;
        try { return await engine.client.definitionLines(root, scan); }
        catch (error) {
          if (scan.signal?.aborted || (error instanceof AppError && error.code === 'UNKNOWN_OP')) return undefined;
          return engine.handleFailure(error);
        }
      },
      async declarations(root: string, name: string, family?: string): Promise<Declaration[] | undefined> {
        const native = await engine.declarations(root, name);
        if (native !== undefined) return native;
        if (nativeAnsweredChanged || (family && family !== 'jvm')) return undefined;
        return fallback.declarations(root, name);
      },
      async wordFiles(root: string, word: string, within: string, family?: string, scan?: ReferenceScan): Promise<IndexedReferences> {
        const native = await engine.wordFiles(root, word, within, scan);
        if (native !== undefined) return native;
        // Legacy fallback only covers JVM (`.kt`, `.kts`, `.java`); never return JVM postings for non-JVM files.
        if (family !== 'jvm') return undefined;
        const changed = await fallback.changedSince(root);
        if (!changed) return undefined;
        const legacy = await fallback.wordFiles(root, word, within);
        if (!legacy) return undefined;
        const normWithin = within.replace(/\/+$/, '');
        const scopedChanged = normWithin
          ? changed.filter(item => item === normWithin || item.startsWith(`${normWithin}/`))
          : changed;
        return [...new Set([...legacy, ...scopedChanged])];
      },
      async changedSince(root: string, family?: string): Promise<string[] | undefined> {
        nativeAnsweredChanged = false;
        if (engine.active) {
          const status = await engine.indexStatus(root);
          if (status?.symbolState === 'ready') {
            // When the OS watcher is degraded on a large non-git directory, freshness cannot be
            // cheaply verified on read; refuse to return [] so code-nav falls back to scanning.
            if (!status.watchDegraded || Boolean(status.gitCommonDir) || status.files <= 5_000) {
              nativeAnsweredChanged = true;
              return [];
            }
            return family && family !== 'jvm' ? undefined : fallback.changedSince(root);
          }
        }
        if (family && family !== 'jvm') return undefined;
        return fallback.changedSince(root);
      },
      async resources(root: string, type: string, name: string): Promise<Array<{ path: string; line: number }> | undefined> {
        const native = await engine.resources(root, type, name);
        if (native !== undefined) return native;
        if (nativeAnsweredChanged) return undefined;
        return fallback.resources(root, type, name);
      },
    };
  }

  async codeIndexStatus(root: string): Promise<CodeIndexStatus | undefined> {
    if (!this.active || !this.client) return undefined;
    const key = path.resolve(root);
    try {
      const status = await this.client.indexStatus(root);
      return toCodeIndexStatus(status, this.buildingRoots.has(key), this.failedRoots.get(key));
    } catch (error) {
      return this.handleFailure(error);
    }
  }

  async watchCodeIndex(root: string, watching: boolean): Promise<CodeIndexStatus | undefined> {
    const key = path.resolve(root);
    if (!watching) {
      const activeBuild = this.buildingRoots.get(key);
      if (activeBuild) {
        activeBuild.abort.abort();
        this.buildingRoots.delete(key);
      }
      if (!this.enabled || !this.client) return undefined;
      return toCodeIndexStatus(undefined, false, this.failedRoots.get(key));
    }
    if (!this.active || !this.client) return undefined;
    try {
      const current = await this.client.indexStatus(root);
      const alreadyReady = current.state === 'ready' && current.symbolState === 'ready';
      if (alreadyReady) {
        this.failedRoots.delete(key);
        return toCodeIndexStatus(current, this.buildingRoots.has(key));
      }
      const existingFailure = this.failedRoots.get(key);
      if (existingFailure) {
        if (Date.now() - existingFailure.at < FAILED_BUILD_COOLDOWN_MS) {
          return toCodeIndexStatus(current, false, existingFailure);
        }
        this.failedRoots.delete(key);
      }
      if (!this.buildingRoots.has(key)) {
        const abort = new AbortController();
        const entry = { promise: Promise.resolve(), abort };
        const promise = this.client.ensureIndex(root, { trigram: true, symbols: true, watch: true, signal: abort.signal })
          .then(
            () => { this.failedRoots.delete(key); },
            (error: unknown) => {
              if (abort.signal.aborted) return;
              const message = error instanceof Error ? error.message : String(error);
              this.failedRoots.set(key, { error: message, at: Date.now() });
            },
          )
          .finally(() => {
            if (this.buildingRoots.get(key) === entry) this.buildingRoots.delete(key);
          });
        entry.promise = promise;
        this.buildingRoots.set(key, entry);
      }
      return toCodeIndexStatus(current, this.buildingRoots.has(key), this.failedRoots.get(key));
    } catch (error) {
      return this.handleFailure(error);
    }
  }

  async rebuildCodeIndex(root: string): Promise<CodeIndexStatus | undefined> {
    if (!this.active || !this.client) return undefined;
    const key = path.resolve(root);
    this.failedRoots.delete(key);
    try {
      if (!this.buildingRoots.has(key)) {
        const abort = new AbortController();
        const entry = { promise: Promise.resolve(), abort };
        const promise = this.client.rebuildIndex(root, { trigram: true, symbols: true, signal: abort.signal })
          .then(
            () => { this.failedRoots.delete(key); },
            (error: unknown) => {
              if (abort.signal.aborted) return;
              const message = error instanceof Error ? error.message : String(error);
              this.failedRoots.set(key, { error: message, at: Date.now() });
            },
          )
          .finally(() => {
            if (this.buildingRoots.get(key) === entry) this.buildingRoots.delete(key);
          });
        entry.promise = promise;
        this.buildingRoots.set(key, entry);
      }
      const current = await this.client.indexStatus(root).catch(() => undefined);
      return toCodeIndexStatus(current, true);
    } catch (error) {
      return this.handleFailure(error);
    }
  }

  subscribeChanges(root: string, listener: (event: WorkspaceChangeEvent) => void): () => void {
    if (!this.enabled || !this.client) return () => undefined;
    return this.client.subscribeChanges(root, listener);
  }

  notifyDirty(root: string, relativePaths: readonly string[]): void {
    if (!this.active || !this.client || !relativePaths.length) return;
    void this.client.notifyDirty(root, relativePaths);
  }

  cacheStats(): { entries: number; bytes: number } {
    return this.client?.cachedStats() ?? { entries: 0, bytes: 0 };
  }

  trim(reason: 'idle' | 'pressure'): void {
    if (!this.client) return;
    void this.client.trim(reason);
  }

  close(stopDaemon = false): Promise<void> {
    for (const entry of this.buildingRoots.values()) entry.abort.abort();
    this.buildingRoots.clear();
    return this.client ? this.client.close(stopDaemon) : Promise.resolve();
  }
}
