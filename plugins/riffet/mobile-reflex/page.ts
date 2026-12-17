// The Reflex plugin's details page: the Android devices reachable from the assistant session, their
// rule approval/enable counts and engine counters, plus a stats subpage. It only reads through
// host.devices (the same session-bound bridge the tools use); it never approves or enables rules.

import type { PluginHost, PluginPage, PluginPageProvider, PluginPageSection } from '@riffet/plugin-api';
import { collectDeviceStatuses, type DeviceReflexStatus } from './status.js';

type Words = Record<keyof typeof EN, string>;

const EN = {
  devices: 'Devices',
  noDevices: 'No online Android device',
  noDevicesHint: 'Bind a phone in a conversation and allow control.',
  online: 'Online', offline: 'Offline', controlOff: 'Control off',
  rules: 'Rules',
  total: 'Total', enabled: 'Enabled', pending: 'Pending approval', active: 'Active',
  stats: 'Stats', statsDetail: 'Statistics detail',
  hits: 'Hits', clicks: 'Clicks', blocked: 'Blocked', failed: 'Failed',
  arbiter: 'Arbiter', safety: 'Safety gate', limit: 'Rate limit',
  refresh: 'Refresh', refreshDevice: 'Refresh',
  statsTitle: 'Reflex statistics',
  perRule: 'Per-rule counters',
  noStats: 'No counters yet',
  callFailed: 'Unreachable',
  updated: 'Updated',
  back: 'Back',
};

const ZH: Words = {
  devices: '设备',
  noDevices: '没有在线的 Android 设备',
  noDevicesHint: '在对话中绑定手机并开启控制。',
  online: '在线', offline: '离线', controlOff: '未开控制',
  rules: '规则',
  total: '总数', enabled: '已启用', pending: '待审批', active: '生效中',
  stats: '统计', statsDetail: '统计明细',
  hits: '命中', clicks: '点击', blocked: '拦截', failed: '失败',
  arbiter: '仲裁占用', safety: '安全门', limit: '限频',
  refresh: '刷新', refreshDevice: '刷新',
  statsTitle: 'Reflex 统计',
  perRule: '分规则计数',
  noStats: '暂无计数',
  callFailed: '不可达',
  updated: '更新于',
  back: '返回',
};

const STATS_PATH = 'stats';

function fmtTime(atMs: number, t: Words): string {
  const date = new Date(atMs);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${t.updated} ${hh}:${mm}:${ss}`;
}

function deviceBadges(status: DeviceReflexStatus, t: Words): string[] {
  const badges: string[] = [];
  badges.push(status.online ? t.online : t.offline);
  if (!status.allowControl && status.online) badges.push(t.controlOff);
  return badges.slice(0, 3);
}

function deviceRow(status: DeviceReflexStatus, t: Words): PluginPageSection['items'][number] {
  if (status.errorCode) {
    return {
      kind: 'row', id: `device:${status.deviceId}`, label: status.name,
      value: t.callFailed, tone: 'danger', badges: deviceBadges(status, t),
      detail: status.errorCode,
      buttons: [{ action: 'refresh-device', item: status.deviceId, label: t.refreshDevice }],
    };
  }
  const value = `${t.active} ${status.counts.active} · ${t.pending} ${status.counts.pendingApproval}`;
  return {
    kind: 'row', id: `device:${status.deviceId}`, label: status.name,
    value,
    tone: status.counts.pendingApproval > 0 ? 'warning' : 'ok',
    badges: deviceBadges(status, t),
    detail: status.stats ? `${t.hits} ${status.stats.hits} · ${fmtTime(status.observedAtMs, t)}` : fmtTime(status.observedAtMs, t),
    buttons: [{ action: 'refresh-device', item: status.deviceId, label: t.refreshDevice }],
  };
}

function totalsSection(statuses: DeviceReflexStatus[], t: Words): PluginPageSection {
  const totals = statuses.reduce((acc, s) => ({
    total: acc.total + s.counts.total,
    enabled: acc.enabled + s.counts.enabled,
    pending: acc.pending + s.counts.pendingApproval,
    active: acc.active + s.counts.active,
  }), { total: 0, enabled: 0, pending: 0, active: 0 });
  return {
    id: 'rule-totals', title: t.rules,
    items: [
      { kind: 'row', id: 'total-rules', label: t.total, value: String(totals.total) },
      { kind: 'row', id: 'enabled-rules', label: t.enabled, value: String(totals.enabled) },
      { kind: 'row', id: 'pending-rules', label: t.pending, value: String(totals.pending), tone: totals.pending > 0 ? 'warning' : 'neutral' },
      { kind: 'row', id: 'active-rules', label: t.active, value: String(totals.active), tone: 'ok' },
    ],
  };
}

function statsSection(statuses: DeviceReflexStatus[], t: Words): PluginPageSection {
  const agg = statuses.reduce((acc, s) => {
    const st = s.stats;
    if (!st) return acc;
    acc.hits += st.hits; acc.clicks += st.clicks; acc.blocked += st.blocked;
    acc.arbiter += st.arbiterBlocked; acc.safety += st.safetyBlocked; acc.limit += st.limitBlocked; acc.failed += st.failed;
    return acc;
  }, { hits: 0, clicks: 0, blocked: 0, arbiter: 0, safety: 0, limit: 0, failed: 0 });
  const hasStats = statuses.some(s => s.stats);
  return {
    id: 'stats-summary', title: t.stats,
    items: [
      { kind: 'row', id: 'stat-hits', label: t.hits, value: String(agg.hits) },
      { kind: 'row', id: 'stat-clicks', label: t.clicks, value: String(agg.clicks) },
      { kind: 'row', id: 'stat-blocked', label: t.blocked, value: String(agg.blocked), tone: agg.blocked > 0 ? 'warning' : 'neutral' },
      { kind: 'row', id: 'stat-failed', label: t.failed, value: String(agg.failed), tone: agg.failed > 0 ? 'danger' : 'neutral' },
      { kind: 'link', id: 'stats-detail', label: t.statsDetail, page: STATS_PATH, ...(hasStats ? {} : { detail: t.noStats }) },
    ],
  };
}

function statsSubpage(statuses: DeviceReflexStatus[], t: Words): PluginPage {
  const sections: PluginPageSection[] = [];
  for (const status of statuses) {
    const st = status.stats;
    const items: PluginPageSection['items'] = [
      { kind: 'row', id: `${status.deviceId}:hits`, label: t.hits, value: String(st?.hits ?? 0) },
      { kind: 'row', id: `${status.deviceId}:clicks`, label: t.clicks, value: String(st?.clicks ?? 0) },
      { kind: 'row', id: `${status.deviceId}:blocked`, label: t.blocked, value: String(st?.blocked ?? 0) },
      { kind: 'row', id: `${status.deviceId}:arbiter`, label: t.arbiter, value: String(st?.arbiterBlocked ?? 0) },
      { kind: 'row', id: `${status.deviceId}:safety`, label: t.safety, value: String(st?.safetyBlocked ?? 0) },
      { kind: 'row', id: `${status.deviceId}:limit`, label: t.limit, value: String(st?.limitBlocked ?? 0) },
      { kind: 'row', id: `${status.deviceId}:failed`, label: t.failed, value: String(st?.failed ?? 0) },
    ];
    const perRule = st ? Object.entries(st.perRule)
      .map(([id, c]) => ({ id, hits: c.hits ?? 0, blocked: (c.blockedArbiter ?? 0) + (c.blockedSafety ?? 0) + (c.blockedLimit ?? 0), failed: c.failed ?? 0 }))
      .sort((a, b) => (b.hits + b.blocked + b.failed) - (a.hits + a.blocked + a.failed))
      .slice(0, 10) : [];
    for (const rule of perRule) {
      const name = status.rules.find(r => r.id === rule.id)?.name ?? rule.id;
      items.push({
        kind: 'row', id: `${status.deviceId}:rule:${rule.id}`, label: name.slice(0, 120),
        value: `${t.hits} ${rule.hits}`, detail: `${t.blocked} ${rule.blocked} · ${t.failed} ${rule.failed}`,
      });
    }
    if (!perRule.length) items.push({ kind: 'row', id: `${status.deviceId}:no-rules`, label: t.noStats });
    sections.push({ id: `device-stats:${status.deviceId}`, title: status.name, items });
  }
  if (!sections.length) sections.push({ id: 'empty-stats', items: [{ kind: 'row', id: 'empty', label: t.noDevices }] });
  return { title: t.statsTitle, sections };
}

export function reflexPage(host: PluginHost): PluginPageProvider {
  let inFlight: Promise<DeviceReflexStatus[]> | undefined;
  // A short TTL keeps opening the page cheap; the refresh action bypasses it by clearing the cache.
  let freshAt = 0;
  let last: DeviceReflexStatus[] = [];

  const load = (force: boolean): Promise<DeviceReflexStatus[]> => {
    const now = Date.now();
    if (!force && inFlight) return inFlight;
    if (!force && last.length && now - freshAt < 4_000) return Promise.resolve(last);
    inFlight = collectDeviceStatuses(host).then(statuses => {
      last = statuses;
      freshAt = Date.now();
      return statuses;
    }).finally(() => { inFlight = undefined; });
    return inFlight;
  };

  return {
    async read({ locale, path }): Promise<PluginPage> {
      const t = locale.toLowerCase().startsWith('zh') ? ZH : EN;
      const statuses = await load(false).catch(() => last);
      if (path === STATS_PATH) return statsSubpage(statuses, t);

      const deviceItems: PluginPageSection['items'] = statuses.length
        ? statuses.map(status => deviceRow(status, t))
        : [{ kind: 'row', id: 'no-devices', label: t.noDevices, detail: t.noDevicesHint, tone: 'neutral' }];

      return {
        sections: [
          {
            id: 'devices', title: t.devices,
            items: [
              ...deviceItems,
              { kind: 'buttons', buttons: [{ action: 'refresh', label: t.refresh }] },
            ],
          },
          totalsSection(statuses, t),
          statsSection(statuses, t),
        ],
        refreshMs: 10_000,
      };
    },

    async run(_context, action, item) {
      if (action === 'refresh') { await load(true); return; }
      if (action === 'refresh-device' && typeof item === 'string') {
        // Re-probe everything; the per-device call is cheap and the cache is keyed by device.
        await load(true);
        return;
      }
      throw host.error('UNKNOWN_ACTION', `Unknown action ${action}`, 404);
    },
  };
}
