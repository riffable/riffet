import { createHash } from 'node:crypto';
import { PLUGIN_API_VERSION } from '@riffet/plugin-api';
import { AGENT_PROTOCOL_VERSION } from '@riffet/plugin-api/experimental/agent';
import { PLUGIN_MARKET_BUDGET as budget, type PluginUpdatesResponse } from '@riffet/contracts';
import { atomicWritePrivateFile, readPrivateSettingsFile } from '../settings/private-file.js';
import { listMarket, parseMarketRecord, type InstalledPackages, type MarketOptions, type MarketSource } from '../plugins-host/market.js';
import { satisfies } from '../plugins-host/semver.js';

type Options = MarketOptions & { installed: InstalledPackages };
type Snapshot = { attemptedAt: number; versions: Record<string, string> };

// A fixed index can change address without changing id. Do not persist the URL (it may include a query).
const keyOf = (source: MarketSource) => createHash('sha256')
  .update(JSON.stringify([source.id, source.url, PLUGIN_API_VERSION, AGENT_PROTOCOL_VERSION])).digest('hex');

function read(file: string): Record<string, Snapshot> {
  try {
    const data = JSON.parse(readPrivateSettingsFile(file, budget.updateCheckBytes) ?? '{}');
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* A broken cache must not prevent checking again. */ }
  return {};
}

function pinnedSources({ installed, sources }: Options) {
  const pinned = new Set([...installed.values()].map(item => parseMarketRecord(item.source)?.sourceId));
  return new Map(sources.filter(source => source.enabled && pinned.has(source.id)).map(source => [source.id, keyOf(source)]));
}

/** One owner per serving application. The archive, grants and full market index never come from this cache. */
export class PluginUpdateChecks {
  readonly name = 'plugin-updates';
  private saved?: Record<string, Snapshot>;
  private pending?: Promise<PluginUpdatesResponse>;
  private readonly lifetime = new AbortController();
  private serial = 0;
  // A slower listing can finish after a newer refresh. Removing a source detaches all its pending reads.
  private readonly revisions = new Map<string, { applied: number }>();

  constructor(private readonly file: string, private readonly current: () => Options) {}

  stats() { return { count: this.revisions.size, limitBytes: budget.updateCheckBytes }; }
  trim(): void { this.saved = undefined; }
  close(): void { this.lifetime.abort(); this.revisions.clear(); this.trim(); }

  /** Share the whole attempt, including sources still waiting for a free download slot. */
  check(): Promise<PluginUpdatesResponse> {
    return this.pending ??= this.list('automatic')
      .then(({ updates }) => ({ updates }))
      .finally(() => { this.pending = undefined; });
  }

  async list(mode: 'browse' | 'refresh' | 'automatic', locale?: string) {
    const options = this.current();
    const keys = pinnedSources(options);
    const live = new Set(keys.values());
    const saved = this.saved ??= read(this.file);
    let changed = false;
    for (const key of Object.keys(saved)) {
      if (!live.has(key)) { delete saved[key]; changed = true; }
    }
    for (const key of this.revisions.keys()) if (!live.has(key)) this.revisions.delete(key);

    const serial = ++this.serial;
    const due = new Map<string, { applied: number }>();
    for (const [id, key] of keys) {
      const age = Date.now() - (saved[key]?.attemptedAt ?? NaN);
      if (mode === 'automatic' && age >= 0 && age < budget.updateCheckMs) continue;
      const revision = this.revisions.get(key) ?? { applied: 0 };
      this.revisions.set(key, revision);
      due.set(id, revision);
    }

    const automatic = mode === 'automatic';
    const result = automatic && !due.size ? { sources: [], plugins: [] }
      : await listMarket({ ...options, ...(locale ? { locale } : {}), signal: this.lifetime.signal, fresh: mode !== 'browse' }, {
        current: this.current, ...(automatic ? { only: new Set(due.keys()) } : {}),
      });
    const current = this.current();
    const active = pinnedSources(current);
    const latest = this.saved ??= read(this.file);
    for (const source of result.sources) {
      const key = active.get(source.id);
      const revision = due.get(source.id);
      if (!key || !revision || this.revisions.get(key) !== revision || revision.applied >= serial) continue;
      revision.applied = serial;
      const versions = source.error ? latest[key]?.versions ?? {} : Object.fromEntries(
        result.plugins.filter(item => item.sourceId === source.id && item.installed?.sameSource && item.compatible)
          .map(item => [item.id, item.version]),
      );
      latest[key] = { attemptedAt: Date.now(), versions };
      changed = true;
    }
    if (changed && !this.lifetime.signal.aborted) {
      const data = JSON.stringify(latest);
      try {
        if (Buffer.byteLength(data) <= budget.updateCheckBytes) atomicWritePrivateFile(this.file, data);
        else this.trim();
      } catch { /* In-memory results remain usable on a read-only volume. */ }
    }

    const updates: PluginUpdatesResponse['updates'] = [];
    for (const [id, installed] of current.installed) {
      const sourceId = parseMarketRecord(installed.source)?.sourceId;
      const key = sourceId && active.get(sourceId);
      const version = key && latest[key]?.versions?.[id];
      if (sourceId && typeof version === 'string' && satisfies(version, `>${installed.version}`)) {
        updates.push({ id, sourceId, installedVersion: installed.version, version });
      }
    }
    return { ...result, updates };
  }
}
