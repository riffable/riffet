// Reflex status aggregation shared by the agent tools and the plugin details page.
//
// Tool calls already observe rules/stats for a device; those observations land in a short-lived
// process cache so the page can show something even when opened without the assistant's main session.
// The page additionally probes the devices bound to the assistant main session, so its numbers are live.

import type { PluginHost } from '@riffet/plugin-api';
import { invokeReflex } from './bridge.js';

export interface RuleSummary {
  id: string;
  name: string;
  category: string;
  enabled: boolean;
  approvedByOwner: boolean;
}

export interface ReflexStatsSummary {
  hits: number;
  clicks: number;
  blocked: number;
  arbiterBlocked: number;
  safetyBlocked: number;
  limitBlocked: number;
  failed: number;
  perRule: Record<string, { hits?: number; blockedArbiter?: number; blockedSafety?: number; blockedLimit?: number; failed?: number }>;
}

export interface DeviceReflexStatus {
  deviceId: string;
  name: string;
  online: boolean;
  allowControl: boolean;
  rules: RuleSummary[];
  counts: { total: number; enabled: number; pendingApproval: number; active: number };
  stats?: ReflexStatsSummary;
  observedAtMs: number;
  /** Set when a live probe could not complete; the page shows the code instead of stale numbers. */
  errorCode?: string;
  errorMessage?: string;
  /** True when the data came from a recent tool-call observation rather than a fresh probe. */
  fromCache?: boolean;
}

const CACHE_TTL_MS = 5_000;

interface CachedObservation {
  at: number;
  rules?: RuleSummary[];
  stats?: ReflexStatsSummary;
}

// perf-rules: allow 按 deviceId 缓存观测结果，TTL 5s，刷新时 clearStatusCache() 清空，设备数受配对数约束
const cache = new Map<string, CachedObservation>();

/** Record a successful rules.list result (called from the tool group). */
export function observeRules(deviceId: string, result: Record<string, unknown>, now: number = Date.now()): void {
  const rules = extractRules(result);
  if (!rules) return;
  const entry = cache.get(deviceId) ?? { at: now };
  entry.rules = rules;
  entry.at = now;
  cache.set(deviceId, entry);
}

/** Record a successful stats result (called from the tool group). */
export function observeStats(deviceId: string, result: Record<string, unknown>, now: number = Date.now()): void {
  const stats = extractStats(result);
  if (!stats) return;
  const entry = cache.get(deviceId) ?? { at: now };
  entry.stats = stats;
  entry.at = now;
  cache.set(deviceId, entry);
}

export function cachedObservation(deviceId: string, now: number = Date.now()): DeviceReflexStatus | undefined {
  const entry = cache.get(deviceId);
  if (!entry || now - entry.at > CACHE_TTL_MS) return undefined;
  return statusFromObservation(deviceId, deviceId, true, entry, now);
}

/** Drop cached observations (the page's refresh action calls this). */
export function clearStatusCache(): void {
  cache.clear();
}

export function summarizeRules(rules: RuleSummary[]): DeviceReflexStatus['counts'] {
  let enabled = 0;
  let pendingApproval = 0;
  let active = 0;
  for (const rule of rules) {
    if (rule.enabled) enabled++;
    if (!rule.approvedByOwner) pendingApproval++;
    if (rule.enabled && rule.approvedByOwner) active++;
  }
  return { total: rules.length, enabled, pendingApproval, active };
}

function statusFromObservation(
  deviceId: string,
  name: string,
  online: boolean,
  obs: CachedObservation,
  now: number,
  extra?: { allowControl?: boolean; errorCode?: string; errorMessage?: string; fromCache?: boolean },
): DeviceReflexStatus {
  const rules = obs.rules ?? [];
  return {
    deviceId,
    name,
    online,
    allowControl: extra?.allowControl ?? true,
    rules,
    counts: summarizeRules(rules),
    ...(obs.stats ? { stats: obs.stats } : {}),
    observedAtMs: obs.at || now,
    ...(extra?.errorCode ? { errorCode: extra.errorCode, errorMessage: extra.errorMessage } : {}),
    ...(extra?.fromCache ? { fromCache: true } : {}),
  };
}

export function extractRules(result: Record<string, unknown>): RuleSummary[] | undefined {
  const raw = result.rules;
  if (!Array.isArray(raw)) return undefined;
  const rules: RuleSummary[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rule = item as Record<string, unknown>;
    if (typeof rule.id !== 'string') continue;
    rules.push({
      id: rule.id,
      name: typeof rule.name === 'string' ? rule.name : rule.id,
      category: typeof rule.category === 'string' ? rule.category : 'custom',
      enabled: rule.enabled === true,
      approvedByOwner: rule.approvedByOwner === true,
    });
  }
  return rules;
}

export function extractStats(result: Record<string, unknown>): ReflexStatsSummary | undefined {
  const num = (key: string): number => (typeof result[key] === 'number' && Number.isFinite(result[key]) ? result[key] as number : 0);
  const perRuleRaw = result.perRule;
  const perRule: ReflexStatsSummary['perRule'] = {};
  if (perRuleRaw && typeof perRuleRaw === 'object' && !Array.isArray(perRuleRaw)) {
    for (const [id, value] of Object.entries(perRuleRaw as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const v = value as Record<string, unknown>;
      const pick = (key: string) => (typeof v[key] === 'number' ? v[key] as number : undefined);
      perRule[id] = {
        ...(pick('hits') !== undefined ? { hits: pick('hits') } : {}),
        ...(pick('blockedArbiter') !== undefined ? { blockedArbiter: pick('blockedArbiter') } : {}),
        ...(pick('blockedSafety') !== undefined ? { blockedSafety: pick('blockedSafety') } : {}),
        ...(pick('blockedLimit') !== undefined ? { blockedLimit: pick('blockedLimit') } : {}),
        ...(pick('failed') !== undefined ? { failed: pick('failed') } : {}),
      };
    }
  }
  const hits = num('hits') || num('totalHits');
  const clicks = num('clicks') || num('totalActions');
  return {
    hits,
    clicks,
    blocked: num('blocked'),
    arbiterBlocked: num('arbiterBlocked') || num('blockedArbiter'),
    safetyBlocked: num('safetyBlocked') || num('blockedSafety'),
    limitBlocked: num('blockedLimit'),
    failed: num('failed'),
    perRule,
  };
}

/**
 * Probe every Android device bound to the assistant main session. Each device gets its own
 * short-budget calls so one unreachable phone cannot block the page. Returns statuses plus
 * cache-only devices observed through tool calls in other sessions.
 */
export async function collectDeviceStatuses(host: PluginHost, options: { signal?: AbortSignal; now?: number } = {}): Promise<DeviceReflexStatus[]> {
  const now = options.now ?? Date.now();
  const statuses = new Map<string, DeviceReflexStatus>();
  let sessionId: string | undefined;
  try { sessionId = host.sessions?.assistantMainSessionId?.(); } catch { sessionId = undefined; }
  let devices: ReturnType<NonNullable<PluginHost['devices']>['listForSession']> = [];
  if (sessionId && host.devices) {
    try { devices = host.devices.listForSession(sessionId); } catch { devices = []; }
  }
  const androidDevices = devices.filter(device => device.platform === 'android');

  await Promise.all(androidDevices.map(async device => {
    const base = { sessionId: sessionId!, signal: options.signal ?? new AbortController().signal, timeoutSeconds: 8 };
    const [rulesCall, statsCall] = await Promise.all([
      invokeReflex(host, 'rules.list', {}, base),
      invokeReflex(host, 'stats', {}, base),
    ]);
    if (!rulesCall.ok) {
      statuses.set(device.id, {
        deviceId: device.id,
        name: device.name,
        online: device.online,
        allowControl: device.allowControl === true,
        rules: [],
        counts: { total: 0, enabled: 0, pendingApproval: 0, active: 0 },
        observedAtMs: now,
        errorCode: rulesCall.code ?? 'DEVICE_ERROR',
        errorMessage: rulesCall.message,
      });
      return;
    }
    const rules = extractRules(rulesCall.result ?? {}) ?? [];
    const stats = statsCall.ok ? extractStats(statsCall.result ?? {}) : undefined;
    observeRules(device.id, rulesCall.result ?? {}, now);
    if (stats) observeStats(device.id, statsCall.result ?? {}, now);
    statuses.set(device.id, statusFromObservation(device.id, device.name, device.online, { at: now, rules, stats }, now, {
      allowControl: device.allowControl === true,
    }));
  }));

  // Fold in devices the agent has used in other sessions but the main session does not bind.
  for (const [deviceId, entry] of cache) {
    if (statuses.has(deviceId)) continue;
    if (now - entry.at > CACHE_TTL_MS) continue;
    statuses.set(deviceId, statusFromObservation(deviceId, deviceId, false, entry, now, { fromCache: true }));
  }
  return [...statuses.values()];
}
