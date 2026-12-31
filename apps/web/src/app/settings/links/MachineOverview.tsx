import { useEffect, useMemo, useState } from 'react';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  LINK_BUDGET,
  type LinkAuditEntry,
  type LinkInboundLevel,
  type LinkInfo,
  type LinkSelfInfo,
  type RemoteServerInfo,
  type ServerHealthSummary,
  type ServerPlatform,
} from '@contracts';
import {
  IconActivity,
  IconChevronRight,
  IconEllipsis,
  IconExternalLink,
  IconGauge,
  IconHardDrive,
  IconHistory,
  IconMemoryStick,
  IconMessageCirclePlus,
  IconPencilLine,
  IconRefreshCw,
  IconShieldCheck,
  IconTerminal,
  IconUnlink,
  IconZap,
} from '@/components/icons';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { Badge, Input, Select, Spinner, StatusDot, Switch } from '@/components/ui/controls';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { hostInfo } from '@/lib/platform';
import { formatCount, formatDuration, formatPercent } from '@/lib/stats-format';
import { cn, formatBytes, formatClock, timeAgo } from '@/lib/utils';
import { openLinkedPage } from '../../openLinkedPage';
import { formatServerPlatform } from '../../useServerLabel';
import { formatCpu, formatLoad, formatUptime, MonitorFact, MonitorMeter, MonitorTile, type MonitorTone } from '../MonitorTiles';
import { SettingsGroup, SettingsRow } from '../SettingsLayout';

export interface MachineTelemetryState {
  summary?: ServerHealthSummary;
  remote?: RemoteServerInfo;
  loading: boolean;
  /** The peer is running an older Riffet version without `GET /api/system/summary`. */
  summaryUnsupported: boolean;
  /** The peer is running an older Riffet version without `GET /api/remote/info`. */
  remoteUnsupported: boolean;
  error: string;
}

const INBOUND_RANK: Record<LinkInboundLevel, number> = { off: 0, read: 1, chat: 2, full: 3 };
const TOOLCHAIN_PRIORITY = ['node', 'git', 'pnpm', 'python3', 'docker', 'go', 'cargo', 'xcodebuild', 'java', 'ffmpeg'] as const;

export function resolveLevel(level: LinkInboundLevel | undefined, flag: boolean): LinkInboundLevel {
  return level ?? (flag ? 'full' : 'off');
}

export function transportLabel(transport: LinkInfo['transport']): string {
  if (transport === 'ssh') return 'SSH';
  if (transport === 'gate') return 'Gate';
  return i18n._(msg`直连`);
}

export function rttToneClass(rttMs: number | undefined): string {
  if (rttMs === undefined) return 'text-fg-4';
  if (rttMs >= 200) return 'text-warning';
  return 'text-fg-3';
}

export function osBadgeLabel(platform?: ServerPlatform): string | undefined {
  if (!platform) return undefined;
  if (platform.os === 'darwin') return 'macOS';
  if (platform.os === 'linux') return 'Linux';
  if (platform.os === 'win32') return 'Windows';
  return platform.os;
}

function formatGiB(gib: number): { value: string; unit: 'GB' | 'TB' } {
  if (gib >= 1024) {
    const tb = gib / 1024;
    return { value: tb >= 100 ? String(Math.round(tb)) : tb.toFixed(1), unit: 'TB' };
  }
  return { value: gib >= 100 ? String(Math.round(gib)) : gib.toFixed(1), unit: 'GB' };
}

function formatGiBText(gib: number): string {
  const { value, unit } = formatGiB(gib);
  return `${value} ${unit}`;
}

export function MachineOverview({
  target,
  telemetry,
  busy,
  onRefreshTelemetry,
  onSaveSelfName,
  onInboundLevel,
  onWebLogin,
  onEdit,
  onAudit,
  onRemove,
  onOpenServiceStatus,
  onNewSession,
  onOpenTerminal,
}: {
  target: { kind: 'self'; self: LinkSelfInfo } | { kind: 'peer'; link: LinkInfo };
  telemetry: MachineTelemetryState;
  busy: boolean;
  onRefreshTelemetry: () => void;
  onSaveSelfName: (name: string) => void;
  onInboundLevel: (level: LinkInboundLevel) => void;
  onWebLogin: (enabled: boolean) => void;
  onEdit: () => void;
  onAudit: () => void;
  onRemove: () => void;
  onOpenServiceStatus?: () => void;
  onNewSession?: (serverId: string) => void;
  onOpenTerminal?: (serverId: string) => void;
}) {
  const isSelf = target.kind === 'self';
  const link = target.kind === 'peer' ? target.link : undefined;
  const self = target.kind === 'self' ? target.self : undefined;

  const platform = isSelf ? self?.platform : link?.platform;
  const platformText = formatServerPlatform(platform);
  const removed = link?.state === 'removed';
  const online = isSelf || link?.state === 'online';
  const outboundLevel: LinkInboundLevel = isSelf ? 'full' : resolveLevel(link?.outboundLevel, Boolean(link?.outbound));
  const inboundLevel: LinkInboundLevel = isSelf ? 'full' : resolveLevel(link?.inboundLevel, Boolean(link?.inbound));
  const canRead = isSelf || (online && INBOUND_RANK[outboundLevel] >= INBOUND_RANK.read);
  const canChat = isSelf || (online && INBOUND_RANK[outboundLevel] >= INBOUND_RANK.chat);
  const canExec = isSelf || (online && INBOUND_RANK[outboundLevel] >= INBOUND_RANK.full);

  const relay = link && hostInfo().local ? link.localWebUrl : undefined;
  const webUrl = relay || link?.webUrl;
  const openPeer = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (!link || !relay || event.shiftKey || event.altKey) return;
    event.preventDefault();
    void openLinkedPage(link);
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <MachineHeader
        target={target}
        platformText={platformText}
        busy={busy}
        canRead={canRead}
        canChat={canChat}
        canExec={canExec}
        updatedAt={telemetry.summary?.generatedAt}
        refreshing={telemetry.loading}
        onRefreshTelemetry={onRefreshTelemetry}
        onSaveSelfName={onSaveSelfName}
        onEdit={onEdit}
        onAudit={onAudit}
        onRemove={onRemove}
        onOpenServiceStatus={onOpenServiceStatus}
        onNewSession={onNewSession}
        onOpenTerminal={onOpenTerminal}
      />

      {link && removed && (
        <Notice tone="danger">
          <Trans>{link.name} 已断开与本机的互联，不再自动重连。可在右上角菜单中移除此记录。</Trans>
        </Notice>
      )}

      {link && !removed && !online && (
        <Notice tone={link.state === 'connecting' ? 'accent' : 'warning'}>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span>
              {link.state === 'connecting'
                ? <Trans>正在建立加密隧道…</Trans>
                : link.lastError
                  ? <Trans>离线：{link.lastError}</Trans>
                  : <Trans>服务器当前离线，等待重连</Trans>}
            </span>
            {link.lastConnectedAt && (
              <span className="text-xs text-fg-3">
                <Trans>上次在线 {timeAgo(link.lastConnectedAt)}</Trans>
              </span>
            )}
          </div>
        </Notice>
      )}

      {link && !removed && online && !canRead && (
        <Notice tone="neutral">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span><Trans>{link.name} 尚未允许本机访问，开启后可查看实时状态与发起会话。</Trans></span>
            {webUrl && (
              <Button size="sm" variant="secondary" asChild>
                <a href={webUrl} onClick={openPeer} target="_blank" rel="noreferrer">
                  <Trans>前往开启</Trans>
                </a>
              </Button>
            )}
          </div>
        </Notice>
      )}

      {canRead && (
        <TelemetryBand
          peerVersion={link?.version}
          telemetry={telemetry}
          onRefresh={onRefreshTelemetry}
        />
      )}

      <div className={cn('grid grid-cols-1 items-stretch gap-3.5', link && '@2xl:grid-cols-2')}>
        {link && (
          <ConnectionCard
            link={link}
            relay={relay}
            webUrl={webUrl}
            onOpenPeer={openPeer}
          />
        )}
        <EnvironmentCard
          platform={platform}
          version={link?.version ?? telemetry.summary?.process.version}
          summary={telemetry.summary}
          remote={telemetry.remote}
          canRead={canRead}
          loading={telemetry.loading}
        />
      </div>

      {link && !removed && (
        <PermissionsCard
          link={link}
          inboundLevel={inboundLevel}
          outboundLevel={outboundLevel}
          busy={busy}
          webUrl={webUrl}
          onOpenPeer={openPeer}
          onInboundLevel={onInboundLevel}
          onWebLogin={onWebLogin}
        />
      )}

      {link && !removed && (
        <DetailsDrawer link={link} onOpenAllAudit={onAudit} />
      )}
    </div>
  );
}

/** Single-axis header: machine name + quiet inline status left, one secondary button + quiet icon actions right. */
function MachineHeader({
  target,
  platformText,
  busy,
  canRead,
  canChat,
  canExec,
  updatedAt,
  refreshing,
  onRefreshTelemetry,
  onSaveSelfName,
  onEdit,
  onAudit,
  onRemove,
  onOpenServiceStatus,
  onNewSession,
  onOpenTerminal,
}: {
  target: { kind: 'self'; self: LinkSelfInfo } | { kind: 'peer'; link: LinkInfo };
  platformText: string;
  busy: boolean;
  canRead: boolean;
  canChat: boolean;
  canExec: boolean;
  updatedAt?: string;
  refreshing: boolean;
  onRefreshTelemetry: () => void;
  onSaveSelfName: (name: string) => void;
  onEdit: () => void;
  onAudit: () => void;
  onRemove: () => void;
  onOpenServiceStatus?: () => void;
  onNewSession?: (serverId: string) => void;
  onOpenTerminal?: (serverId: string) => void;
}) {
  const { t } = useLingui();
  const isSelf = target.kind === 'self';
  const self = target.kind === 'self' ? target.self : undefined;
  const link = target.kind === 'peer' ? target.link : undefined;
  const [editingName, setEditingName] = useState(false);
  const [draft, setDraft] = useState(self?.name ?? '');

  useEffect(() => {
    setEditingName(false);
    setDraft(self?.name ?? '');
  }, [self?.serverId, self?.name]);

  const submitName = () => {
    if (!self) return;
    setEditingName(false);
    const trimmed = draft.trim();
    if (trimmed === self.name) return;
    onSaveSelfName(trimmed);
  };

  const serverId = isSelf ? '' : link!.serverId;
  const removed = link?.state === 'removed';
  const stateTone = isSelf || link?.state === 'online'
    ? 'success'
    : link?.state === 'connecting'
      ? 'warning'
      : removed
        ? 'danger'
        : 'idle';
  const stateText = isSelf
    ? t`本机在线`
    : link!.state === 'online'
      ? t`在线 · ${transportLabel(link!.transport)}`
      : link!.state === 'connecting'
        ? t`连接中`
        : removed
          ? t`已断开`
          : t`离线`;
  const rttText = link?.state === 'online' && link.rttMs !== undefined ? `${link.rttMs}ms` : undefined;
  const subtitle = isSelf
    ? platformText
    : [link?.alias, link?.note].filter(Boolean).join(' · ');

  const primaryAction = isSelf
    ? (onOpenServiceStatus ? { kind: 'service' as const, label: t`服务管理`, onClick: onOpenServiceStatus } : undefined)
    : (!removed && onOpenTerminal && canExec
      ? { kind: 'terminal' as const, label: t`打开终端`, onClick: () => onOpenTerminal(serverId) }
      : !removed && onNewSession && canChat
        ? { kind: 'session' as const, label: t`新建会话`, onClick: () => onNewSession(serverId) }
        : undefined);

  const hasOverflowMenu = isSelf
    ? Boolean(onNewSession || onOpenTerminal || self)
    : true;

  const refreshLabel = updatedAt ? t`刷新 · 更新于 ${formatClock(updatedAt)}` : t`刷新状态`;

  return (
    <header className="flex flex-col gap-0.5 px-0.5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          {isSelf && editingName ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Input
                value={draft}
                maxLength={LINK_BUDGET.nameChars}
                placeholder={self?.defaultName}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') submitName();
                  if (event.key === 'Escape') { setDraft(self?.name ?? ''); setEditingName(false); }
                }}
                className="h-7 w-48"
                autoFocus
              />
              <Button size="sm" variant="secondary" busy={busy} onClick={submitName}><Trans>保存</Trans></Button>
              <Button size="sm" variant="quiet" onClick={() => { setDraft(self?.name ?? ''); setEditingName(false); }}><Trans>取消</Trans></Button>
            </div>
          ) : (
            <>
              <h3 className="min-w-0 truncate text-base font-semibold leading-7 text-fg">
                {isSelf ? self?.name : link?.name}
              </h3>
              <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-fg-3">
                <StatusDot tone={stateTone} pulse={link?.state === 'connecting'} />
                <span>{stateText}</span>
                {rttText && <span className={cn('font-mono tabular-nums', rttToneClass(link?.rttMs))}>{rttText}</span>}
              </span>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {primaryAction && (
            <Button size="sm" variant="secondary" onClick={primaryAction.onClick}>
              {primaryAction.label}
            </Button>
          )}
          {canRead && (
            <Tip label={refreshLabel}>
              <Button size="icon-sm" variant="quiet" busy={refreshing} aria-label={refreshLabel} onClick={onRefreshTelemetry}>
                <IconRefreshCw />
              </Button>
            </Tip>
          )}
          {hasOverflowMenu && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="icon-sm" variant="quiet" disabled={busy} aria-label={t`更多操作`}>
                  <IconEllipsis />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {isSelf && (
                  <>
                    <DropdownMenuItem onSelect={() => setEditingName(true)}><IconPencilLine /><Trans>修改本机名称</Trans></DropdownMenuItem>
                    {onNewSession && <DropdownMenuItem onSelect={() => onNewSession('')}><IconMessageCirclePlus /><Trans>新建会话</Trans></DropdownMenuItem>}
                    {onOpenTerminal && <DropdownMenuItem onSelect={() => onOpenTerminal('')}><IconTerminal /><Trans>打开终端</Trans></DropdownMenuItem>}
                  </>
                )}
                {link && !removed && (
                  <>
                    {onNewSession && canChat && primaryAction?.kind !== 'session' && (
                      <DropdownMenuItem onSelect={() => onNewSession(serverId)}><IconMessageCirclePlus /><Trans>新建会话</Trans></DropdownMenuItem>
                    )}
                    <DropdownMenuItem onSelect={onEdit}><IconPencilLine /><Trans>编辑</Trans></DropdownMenuItem>
                    <DropdownMenuItem onSelect={onAudit}><IconHistory /><Trans>操作记录</Trans></DropdownMenuItem>
                    <DropdownMenuSeparator />
                  </>
                )}
                {link && (
                  <DropdownMenuItem variant="danger" onSelect={onRemove}>
                    <IconUnlink />{removed ? <Trans>移除</Trans> : <Trans>断开</Trans>}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>

      {subtitle && (
        <p className="truncate text-xs text-fg-3">{subtitle}</p>
      )}
    </header>
  );
}

const kpiGridClass = 'grid grid-cols-1 gap-3 @sm:grid-cols-2 @5xl:grid-cols-4';

function TelemetryBand({
  peerVersion,
  telemetry,
  onRefresh,
}: {
  peerVersion?: string;
  telemetry: MachineTelemetryState;
  onRefresh: () => void;
}) {
  const { t } = useLingui();
  const { summary, remote, loading, summaryUnsupported, remoteUnsupported, error } = telemetry;

  if (loading && !summary && !remote) {
    return (
      <div className={kpiGridClass} aria-busy aria-label={t`正在读取机器状态`}>
        {Array.from({ length: 4 }, (_, index) => <Skeleton key={index} className="h-28 rounded-card" />)}
      </div>
    );
  }

  if (!summary && !remote) {
    if (summaryUnsupported && remoteUnsupported) {
      return (
        <div className="group-card flex items-center gap-2 rounded-card bg-elevated px-4 py-2.5 text-xs text-fg-3">
          <StatusDot tone="idle" />
          <span className="min-w-0 truncate">
            {peerVersion
              ? <Trans>Riffet {peerVersion} 暂不支持远端状态，升级后显示</Trans>
              : <Trans>对方版本较旧，升级后可查看实时状态</Trans>}
          </span>
        </div>
      );
    }
    if (!error) return null;
    return (
      <Notice tone="warning">
        <div className="flex items-center justify-between gap-2">
          <span className="truncate"><Trans>读取机器状态失败：{error}</Trans></span>
          <Button size="sm" variant="quiet" onClick={onRefresh}><Trans>重试</Trans></Button>
        </div>
      </Notice>
    );
  }

  const host = summary?.host;
  const proc = summary?.process;
  const loop = summary?.eventLoop;
  const series = summary?.series ?? [];
  const loadShare = host && host.cpuCount > 0 ? host.loadAvg[0] / host.cpuCount : 0;
  const loadTone: MonitorTone = summary?.pressure?.cpu === 'critical' || loadShare >= 1
    ? 'danger'
    : summary?.pressure?.cpu === 'warning' || loadShare >= 0.7
      ? 'warning'
      : 'accent';
  const usedMem = host ? Math.max(0, host.totalMemBytes - host.freeMemBytes) : 0;
  const memShare = host && host.totalMemBytes > 0 ? usedMem / host.totalMemBytes : 0;
  const memTone: MonitorTone = summary?.pressure?.memory === 'critical' || memShare >= 0.92
    ? 'danger'
    : summary?.pressure?.memory === 'warning' || memShare >= 0.8
      ? 'warning'
      : 'accent';
  const lagTone: MonitorTone = !loop
    ? 'accent'
    : loop.recentLagMs >= 200
      ? 'danger'
      : loop.recentLagMs >= 50
        ? 'warning'
        : 'accent';
  const terminalShare = summary && summary.terminals.total > 0
    ? summary.terminals.live / summary.terminals.total
    : 0;

  return (
    <div className="flex flex-col gap-2.5">
      {(error || (!summary && summaryUnsupported)) && (
        <div className="flex items-center gap-2 px-0.5 text-xs text-fg-3">
          {error ? (
            <>
              <StatusDot tone="warning" />
              <span className="min-w-0 truncate text-danger"><Trans>读取机器状态失败：{error}</Trans></span>
            </>
          ) : (
            <span className="text-fg-4">
              {peerVersion
                ? <Trans>Riffet {peerVersion} · 升级后可查看实时负载与趋势</Trans>
                : <Trans>对方版本较旧 · 升级后可查看实时负载与趋势</Trans>}
            </span>
          )}
        </div>
      )}

      {summary ? (
        <div className={kpiGridClass}>
          <MonitorTile
            icon={<IconGauge />}
            label={t`系统负载`}
            value={host!.loadAvg[0]}
            format={formatLoad}
            unit={t`/ ${host!.cpuCount} 核`}
            tone={loadTone}
            spark={series.map((sample) => sample.load1)}
            badge={summary.pressure?.cpu && summary.pressure.cpu !== 'normal' ? (
              <Badge tone={summary.pressure.cpu === 'critical' ? 'danger' : 'warning'}><Trans>高负载</Trans></Badge>
            ) : undefined}
            footer={
              <MonitorMeter
                value={proc!.cpuPercent / 100}
                tone={proc!.cpuPercent >= 80 ? 'warning' : 'accent'}
                label={t`Riffet CPU ${formatCpu(proc!.cpuPercent)} · 5m ${formatLoad(host!.loadAvg[1])}`}
              />
            }
          />
          <MonitorTile
            icon={<IconMemoryStick />}
            label={t`主机内存`}
            value={usedMem}
            format={(value) => formatBytes(Math.round(value))}
            tone={memTone}
            spark={series.map((sample) => sample.rssBytes)}
            badge={summary.pressure?.memory && summary.pressure.memory !== 'normal' ? (
              <Badge tone={summary.pressure.memory === 'critical' ? 'danger' : 'warning'}><Trans>紧张</Trans></Badge>
            ) : undefined}
            footer={
              <MonitorMeter
                value={memShare}
                tone={memTone}
                label={t`总计 ${formatBytes(host!.totalMemBytes)} · Riffet ${formatBytes(proc!.rssBytes)}`}
              />
            }
          />
          <MonitorTile
            icon={<IconZap />}
            label={t`事件循环`}
            value={loop!.recentLagMs}
            format={formatDuration}
            tone={lagTone}
            spark={series.map((sample) => sample.loopLagMs)}
            badge={loop!.stalls > 0 ? (
              <Badge tone="warning"><Trans>卡顿 {formatCount(loop!.stalls)}</Trans></Badge>
            ) : undefined}
            footer={
              <MonitorMeter
                value={loop!.utilization}
                tone={loop!.utilization >= 0.8 ? 'warning' : 'accent'}
                label={t`利用率 ${formatPercent(loop!.utilization)} · p99 ${formatDuration(loop!.p99Ms)}`}
              />
            }
          />
          <MonitorTile
            icon={<IconActivity />}
            label={t`活跃工作量`}
            value={summary.sessions.running}
            format={formatCount}
            unit={t`运行中`}
            tone="accent"
            badge={summary.sessions.waiting > 0 ? (
              <Badge tone="warning"><Trans>等待 {formatCount(summary.sessions.waiting)}</Trans></Badge>
            ) : undefined}
            footer={
              <MonitorMeter
                value={terminalShare}
                tone="accent"
                label={remote && remote.activeJobs > 0
                  ? t`终端 ${formatCount(summary.terminals.live)} 存活 · 远程作业 ${formatCount(remote.activeJobs)}`
                  : t`共 ${formatCount(summary.sessions.total)} 会话 · 终端 ${formatCount(summary.terminals.live)} 存活`}
              />
            }
          />
        </div>
      ) : remote && (
        <div className="grid grid-cols-1 gap-3 @sm:grid-cols-3">
          <MonitorTile
            icon={<IconGauge />}
            label={t`计算规格`}
            value={remote.platform.cpus}
            format={formatCount}
            unit={t`核`}
            footer={<p className="truncate text-2xs tabular-nums text-fg-3"><Trans>内存 {formatGiBText(remote.platform.memoryGiB)}</Trans></p>}
          />
          {remote.diskFreeGiB !== undefined && (() => {
            const disk = formatGiB(remote.diskFreeGiB);
            return (
              <MonitorTile
                icon={<IconHardDrive />}
                label={t`磁盘可用`}
                value={Number(disk.value)}
                format={(value) => disk.unit === 'TB' ? value.toFixed(1) : `${value >= 100 ? Math.round(value) : value.toFixed(1)}`}
                unit={disk.unit}
                tone={remote.diskFreeGiB < 5 ? 'warning' : 'accent'}
                footer={<p className="truncate font-mono text-2xs text-fg-3">{remote.homeDir}</p>}
              />
            );
          })()}
          <MonitorTile
            icon={<IconActivity />}
            label={t`远程作业`}
            value={remote.activeJobs}
            format={formatCount}
            unit={t`进行中`}
            footer={<p className="truncate font-mono text-2xs text-fg-3">{remote.shell.default}</p>}
          />
        </div>
      )}
    </div>
  );
}

/** Single place for opening the peer's web app, copying its address and checking the verification code. */
function ConnectionCard({
  link,
  relay,
  webUrl,
  onOpenPeer,
}: {
  link: LinkInfo;
  relay?: string;
  webUrl?: string;
  onOpenPeer: (event: React.MouseEvent<HTMLAnchorElement>) => void;
}) {
  const { t } = useLingui();
  const addressText = link.address
    ? (link.transport === 'ssh' ? `ssh ${link.address}` : link.address)
    : (link.dialer ? '—' : t`由对方主动连入`);
  const channelLabel = [
    transportLabel(link.transport),
    link.gate?.mode ? link.gate.mode : '',
    relay ? t`加密转发` : '',
  ].filter(Boolean).join(' · ');

  return (
    <section className="group-card flex min-w-0 flex-col justify-between gap-3.5 rounded-card bg-elevated p-4">
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-sm font-semibold text-fg"><Trans>网页与连接</Trans></h4>
          <span className="truncate text-xs text-fg-3">{channelLabel}</span>
        </div>

        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <span className="truncate font-mono text-xs text-fg-2">{addressText}</span>
            {link.address && <CopyButton text={addressText} />}
          </div>
          {webUrl && (
            <Button size="sm" variant="secondary" className="shrink-0" asChild>
              <a href={webUrl} onClick={onOpenPeer} target="_blank" rel="noreferrer">
                <Trans>打开网页</Trans>
              </a>
            </Button>
          )}
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-line-soft pt-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex shrink-0 items-center gap-1 text-xs text-fg-3">
            <IconShieldCheck className="size-3.5 text-fg-4" />
            <Trans>比对码</Trans>
          </span>
          <Tip label={t`与 ${link.name} 上显示的相同才可信`}>
            <span tabIndex={0} className="font-mono text-xs font-medium tracking-wider tabular-nums text-fg outline-none focus-visible:ring-2 focus-visible:ring-focus">
              {link.verificationCode}
            </span>
          </Tip>
        </div>
        <CopyButton text={link.verificationCode} />
      </div>
    </section>
  );
}

/** Compact hardware, runtime and toolchain card with internal header matching `ConnectionCard`. */
function EnvironmentCard({
  platform,
  version,
  summary,
  remote,
  canRead,
  loading,
}: {
  platform?: ServerPlatform;
  version?: string;
  summary?: ServerHealthSummary;
  remote?: RemoteServerInfo;
  canRead: boolean;
  loading: boolean;
}) {
  const { t } = useLingui();
  const host = summary?.host;
  const proc = summary?.process;

  const toolchains = useMemo(() => {
    const map = remote?.toolchains;
    if (!map) return [];
    const entries = Object.entries(map);
    const rank = (name: string) => {
      const idx = TOOLCHAIN_PRIORITY.indexOf(name as (typeof TOOLCHAIN_PRIORITY)[number]);
      return idx === -1 ? TOOLCHAIN_PRIORITY.length : idx;
    };
    return entries.sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
  }, [remote?.toolchains]);

  const cpuMem = host
    ? t`${host.cpuCount} 核 · ${formatBytes(host.totalMemBytes)}`
    : remote
      ? t`${remote.platform.cpus} 核 · ${formatGiBText(remote.platform.memoryGiB)}`
      : '—';
  const diskText = remote?.diskFreeGiB !== undefined ? formatGiBText(remote.diskFreeGiB) : '—';
  const riffetText = version
    ? `${version}${proc?.profile === 'lite' ? ' · lite' : ''}`
    : '—';
  const nodeText = proc?.nodeVersion ?? remote?.toolchains.node ?? '—';
  const osBase = formatServerPlatform(platform ?? remote?.platform);
  const osRelease = remote?.platform.release;
  const headerMeta = host?.hostname || osBase;

  return (
    <section className="group-card flex min-w-0 flex-col justify-between gap-3.5 rounded-card bg-elevated p-4" aria-busy={(canRead && loading && !summary && !remote) || undefined}>
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-sm font-semibold text-fg"><Trans>资源与服务</Trans></h4>
          {headerMeta && (
            osRelease
              ? <Tip label={`${osBase} · ${osRelease}`}><span className="truncate text-xs text-fg-4">{headerMeta}</span></Tip>
              : <span className="truncate text-xs text-fg-4">{headerMeta}</span>
          )}
        </div>

        {canRead && loading && !summary && !remote ? (
          <div className="flex justify-center py-4"><Spinner /></div>
        ) : (
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5">
            <MonitorFact label={t`CPU / 内存`}>{cpuMem}</MonitorFact>
            <MonitorFact label={t`磁盘可用`}>{diskText}</MonitorFact>
            <MonitorFact label="Riffet" mono>{riffetText}</MonitorFact>
            <MonitorFact label="Node.js" mono>{nodeText}</MonitorFact>
          </dl>
        )}
      </div>

      {toolchains.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-line-soft pt-3">
          {toolchains.map(([name, detail]) => (
            <Tip key={name} label={detail}>
              <span className="cursor-default"><Badge tone="neutral">{name}</Badge></span>
            </Tip>
          ))}
        </div>
      ) : (proc || host) ? (
        <div className="flex items-center justify-between gap-2 border-t border-line-soft pt-3 text-xs text-fg-4">
          <span className="truncate">{host?.cpuModel || osBase}</span>
          <span className="shrink-0 tabular-nums">
            <Trans>已运行 {formatUptime(proc ? proc.uptimeSec : host!.uptimeSec)}</Trans>
          </span>
        </div>
      ) : null}
    </section>
  );
}

function PermissionsCard({
  link,
  inboundLevel,
  outboundLevel,
  busy,
  webUrl,
  onOpenPeer,
  onInboundLevel,
  onWebLogin,
}: {
  link: LinkInfo;
  inboundLevel: LinkInboundLevel;
  outboundLevel: LinkInboundLevel;
  busy: boolean;
  webUrl?: string;
  onOpenPeer: (event: React.MouseEvent<HTMLAnchorElement>) => void;
  onInboundLevel: (level: LinkInboundLevel) => void;
  onWebLogin: (enabled: boolean) => void;
}) {
  const { t } = useLingui();

  const levelLabels: Record<LinkInboundLevel, string> = {
    off: t`关闭`,
    read: t`只读`,
    chat: t({ message: '对话', context: 'link-inbound-level' }),
    full: t`完整`,
  };

  const outboundDesc: Record<LinkInboundLevel, string> = {
    off: t`需在 ${link.name} 上开启入站权限`,
    read: t`可查看对方状态、目录、文件与会话`,
    chat: t`可查看对方状态、新建会话并发送消息`,
    full: t`可浏览目录、新建会话、运行终端与远程命令`,
  };

  const inboundDesc: Record<LinkInboundLevel, string> = {
    off: t`${link.name} 不能经互联读取或操作本机`,
    read: t`仅允许查看本机状态、目录、文件与会话`,
    chat: t`允许新建会话与对话，不能运行终端或改文件`,
    full: t`允许目录、会话、终端与远程命令；${link.name} 被他人控制时也会波及本机`,
  };

  const levelOptions: Array<{ value: LinkInboundLevel; label: string; description: string }> = [
    { value: 'off', label: levelLabels.off, description: t`不能读取或操作本机` },
    { value: 'read', label: levelLabels.read, description: t`状态、目录、文件与会话` },
    { value: 'chat', label: levelLabels.chat, description: t`只读权限 + 新建会话与对话` },
    { value: 'full', label: levelLabels.full, description: t`含终端、改文件与远程命令` },
  ];

  return (
    <SettingsGroup title={t`双向权限`}>
      <SettingsRow
        title={t`本机操作 ${link.name}`}
        description={outboundDesc[outboundLevel]}
      >
        {outboundLevel !== 'off' ? (
          <span className="text-sm text-fg-3">{levelLabels[outboundLevel]}</span>
        ) : webUrl ? (
          <Button size="sm" variant="quiet" asChild>
            <a href={webUrl} onClick={onOpenPeer} target="_blank" rel="noreferrer">
              <IconExternalLink /><Trans>前往开启</Trans>
            </a>
          </Button>
        ) : (
          <span className="text-sm text-fg-3"><Trans>未允许</Trans></span>
        )}
      </SettingsRow>

      <SettingsRow
        title={t`${link.name} 操作本机`}
        description={inboundDesc[inboundLevel]}
      >
        <Select
          label={t`${link.name} 操作本机的权限级别`}
          value={inboundLevel}
          options={levelOptions}
          disabled={busy}
          onChange={onInboundLevel}
          className="w-24"
        />
      </SettingsRow>

      {inboundLevel !== 'off' && link.webLogin !== undefined && (
        <SettingsRow
          title={t`允许 ${link.name} 自动登录本机网页`}
          description={t`对方可修改本机设置，关闭后自动登录的会话会失效`}
        >
          <Switch
            checked={link.webLogin}
            disabled={busy}
            onCheckedChange={onWebLogin}
            aria-label={t`允许 ${link.name} 自动登录本机网页`}
          />
        </SettingsRow>
      )}
    </SettingsGroup>
  );
}

function DetailsDrawer({ link, onOpenAllAudit }: { link: LinkInfo; onOpenAllAudit: () => void }) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const [audit, setAudit] = useState<LinkAuditEntry[]>();

  useEffect(() => {
    setOpen(false);
    setAudit(undefined);
  }, [link.serverId]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    api.linkAudit(link.serverId, controller.signal)
      .then(({ entries }) => { if (!controller.signal.aborted) setAudit(entries.slice(0, 6)); })
      .catch(() => { if (!controller.signal.aborted) setAudit([]); });
    return () => controller.abort();
  }, [open, link.serverId]);

  return (
    <section className="group-card overflow-hidden rounded-card bg-elevated">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="card-row flex min-h-11 w-full items-center gap-2 px-4 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
      >
        <IconChevronRight className={cn('size-3.5 shrink-0 text-fg-4 transition-transform duration-[var(--duration-fast)]', open && 'rotate-90')} />
        <span className="text-xs font-medium text-fg-2"><Trans>详情与操作记录</Trans></span>
        <span className="ml-auto flex min-w-0 items-center gap-2 truncate text-xs text-fg-4">
          <span className="truncate font-mono">{link.alias}</span>
          {link.lastConnectedAt && (
            <>
              <span>·</span>
              <span className="shrink-0">{timeAgo(link.lastConnectedAt)}</span>
            </>
          )}
        </span>
      </button>

      {open && (
        <div className="flex flex-col gap-3 border-t border-line-soft px-4 py-3.5">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 @xl:grid-cols-4">
            <MonitorFact label={t`服务器 ID`} mono>{link.serverId.slice(0, 12)}</MonitorFact>
            <MonitorFact label={t`拨号方`}>{link.dialer ? t`本机主动连接` : t`对方主动连接`}</MonitorFact>
            <MonitorFact label={t`协议版本`} mono>{link.protocol ? `v${link.protocol.version}` : '—'}</MonitorFact>
            <MonitorFact label={t`建立时间`}>{timeAgo(link.createdAt)}</MonitorFact>
          </dl>

          <div className="flex flex-col gap-2 border-t border-line-soft pt-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-fg-3"><Trans>最近在本机的操作</Trans></span>
              <Button size="sm" variant="quiet" onClick={onOpenAllAudit}>
                <Trans>查看全部</Trans>
              </Button>
            </div>
            {audit === undefined ? (
              <div className="flex justify-center py-3"><Spinner /></div>
            ) : audit.length === 0 ? (
              <p className="py-2 text-xs text-fg-4"><Trans>暂无操作记录</Trans></p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {audit.map((entry, index) => (
                  <li key={`${entry.at}-${index}`} className="flex items-baseline gap-2 text-xs">
                    <span className="w-12 shrink-0 font-mono text-fg-4">{entry.method}</span>
                    <span className={cn('min-w-0 flex-1 truncate font-mono', entry.status >= 400 ? 'text-danger' : 'text-fg-2')}>{entry.path}</span>
                    <span className="shrink-0 text-fg-4">{timeAgo(entry.at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
