import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  LINK_BUDGET,
  type LinkInboundLevel,
  type LinkInfo,
  type LinkSelfInfo,
  type RemoteServerInfo,
  type ServerHealthSummary,
} from '@contracts';
import { IconCircleAlert, IconLink, IconPlus, IconRefreshCw } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { EmptyState, Spinner, StatusDot } from '@/components/ui/controls';
import { FeedbackNotice } from '@/components/ui/feedback-notice';
import { api, apiFor, HttpError } from '@/lib/api';
import { confirmDialog } from '@/lib/dialogs';
import { useVisibleInterval } from '@/lib/use-visible-interval';
import { cn, errorMessage } from '@/lib/utils';
import { BrowserLinkDialog } from './BrowserLink';
import { AddServerDialog, EditLinkDialog, InviteDialog, JoinDialog, LinkAuditDialog, SshLinkDialog, type AddLinkMethod } from './links/LinkDialogs';
import { MachineOverview, osBadgeLabel, resolveLevel, rttToneClass, transportLabel, type MachineTelemetryState } from './links/MachineOverview';

export const SELF_MACHINE_KEY = '__self__';
/** Poll selected machine telemetry at twice the link-list cadence so active charts stay fresh without extra noise. */
const TELEMETRY_POLL_MS = LINK_BUDGET.settingsPollMs * 2;

/**
 * Picks a valid machine key when the list changes: keeps the current selection while it still exists,
 * otherwise defaults to the first online peer (or self when there are no linked servers).
 */
export function resolveSelectedMachineKey(current: string | undefined, links: readonly LinkInfo[]): string {
  if (current === SELF_MACHINE_KEY) return SELF_MACHINE_KEY;
  if (current && links.some((link) => link.serverId === current)) return current;
  return links.find((link) => link.state === 'online')?.serverId ?? links[0]?.serverId ?? SELF_MACHINE_KEY;
}

/** Whether telemetry (`remote/info` + `system/summary`) should be fetched for the selected machine. */
export function canReadMachineTelemetry(selectedKey: string, links: readonly LinkInfo[]): boolean {
  if (selectedKey === SELF_MACHINE_KEY) return true;
  const link = links.find((item) => item.serverId === selectedKey);
  if (!link || link.state !== 'online') return false;
  return resolveLevel(link.outboundLevel, link.outbound) !== 'off';
}

/**
 * Whether an error from `/api/system/summary` or `/api/remote/info` indicates the peer runs an older
 * Riffet version that does not expose or allow that read-only status endpoint over a link.
 */
export function isTelemetryEndpointUnsupported(reason: unknown): boolean {
  return reason instanceof HttpError && (reason.status === 404 || reason.code === 'LINK_FORBIDDEN');
}

interface TelemetryRecord {
  key: string;
  summary?: ServerHealthSummary;
  remote?: RemoteServerInfo;
  summaryUnsupported: boolean;
  remoteUnsupported: boolean;
  error: string;
  loading: boolean;
}

/**
 * Fetches L2 (`GET /api/remote/info`) and L3 (`GET /api/system/summary`) only for the currently
 * selected readable machine. Switching machines aborts the previous request and ignores stale results.
 */
function useMachineTelemetry(selectedKey: string, readable: boolean, peerVersion?: string) {
  const { t } = useLingui();
  const [record, setRecord] = useState<TelemetryRecord>({
    key: selectedKey,
    summaryUnsupported: false,
    remoteUnsupported: false,
    error: '',
    loading: readable,
  });
  const requestSeq = useRef(0);
  const controllerRef = useRef<AbortController | undefined>(undefined);

  const load = useCallback(async (forceRefresh = false) => {
    controllerRef.current?.abort();
    if (!readable) {
      setRecord({ key: selectedKey, summaryUnsupported: false, remoteUnsupported: false, error: '', loading: false });
      return;
    }
    const seq = ++requestSeq.current;
    const controller = new AbortController();
    controllerRef.current = controller;
    setRecord((prev) => prev.key === selectedKey
      ? { ...prev, loading: !prev.summary && !prev.remote }
      : { key: selectedKey, summaryUnsupported: false, remoteUnsupported: false, error: '', loading: true });

    const client = selectedKey === SELF_MACHINE_KEY ? api : apiFor(selectedKey);
    const [summaryResult, remoteResult] = await Promise.allSettled([
      client.serverHealthSummary(controller.signal),
      client.remoteInfo(forceRefresh, controller.signal),
    ]);
    if (controller.signal.aborted || requestSeq.current !== seq) return;

    const summary = summaryResult.status === 'fulfilled' ? summaryResult.value : undefined;
    const remote = remoteResult.status === 'fulfilled' ? remoteResult.value : undefined;
    const summaryReason = summaryResult.status === 'rejected' ? summaryResult.reason : undefined;
    const remoteReason = remoteResult.status === 'rejected' ? remoteResult.reason : undefined;

    // Older peers without `/api/system/summary` or `/api/remote/info` answer 404 or 403 LINK_FORBIDDEN;
    // degrade cleanly instead of flashing a generic error banner.
    const summaryUnsupported = isTelemetryEndpointUnsupported(summaryReason);
    const remoteUnsupported = isTelemetryEndpointUnsupported(remoteReason);
    const visibleReason = !summaryUnsupported && summaryReason
      ? summaryReason
      : (!summary && !remoteUnsupported && remoteReason ? remoteReason : undefined);

    setRecord((prev) => {
      const same = prev.key === selectedKey;
      return {
        key: selectedKey,
        summary: summary ?? (same ? prev.summary : undefined),
        remote: remote ?? (same ? prev.remote : undefined),
        summaryUnsupported: summary ? false : (summaryUnsupported || (same && prev.summaryUnsupported)),
        remoteUnsupported: remote ? false : (remoteUnsupported || (same && prev.remoteUnsupported)),
        error: visibleReason ? errorMessage(visibleReason, t`无法读取机器状态`) : '',
        loading: false,
      };
    });
  }, [selectedKey, readable, peerVersion, t]);

  useEffect(() => {
    void load(false);
    return () => { controllerRef.current?.abort(); };
  }, [load]);

  const fullyUnsupported = record.key === selectedKey && !record.summary && !record.remote && record.summaryUnsupported && record.remoteUnsupported;

  useVisibleInterval(() => {
    if (readable && !fullyUnsupported) void load(false);
  }, TELEMETRY_POLL_MS);

  const telemetry: MachineTelemetryState = record.key === selectedKey
    ? {
        summary: record.summary,
        remote: record.remote,
        loading: record.loading,
        summaryUnsupported: record.summaryUnsupported,
        remoteUnsupported: record.remoteUnsupported,
        error: record.error,
      }
    : { loading: readable, summaryUnsupported: false, remoteUnsupported: false, error: '' };

  return { telemetry, refreshTelemetry: () => void load(true) };
}

export interface LinksSectionProps {
  onOpenServiceStatus?: () => void;
  onNewSessionOnServer?: (serverId: string) => void;
  onOpenTerminalOnServer?: (serverId: string) => void;
}

/**
 * 设置 › 多机互联 (docs/SERVER-LINKS.md §10): responsive master-detail console showing this server
 * and every linked peer with heartbeat latency, live resource health, environment toolchains, quick
 * actions and directional permissions.
 */
export function LinksSection({ onOpenServiceStatus, onNewSessionOnServer, onOpenTerminalOnServer }: LinksSectionProps = {}) {
  const { t } = useLingui();
  const [links, setLinks] = useState<LinkInfo[]>();
  const [self, setSelf] = useState<LinkSelfInfo>();
  const [error, setError] = useState('');
  // Kept apart from `error`, which the next successful reread clears.
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [selectedKey, setSelectedKey] = useState<string>();
  const [addPickerOpen, setAddPickerOpen] = useState(false);
  const [dialog, setDialog] = useState<AddLinkMethod>();
  const [editing, setEditing] = useState<LinkInfo>();
  const [auditing, setAuditing] = useState<LinkInfo>();
  const readRef = useRef<() => void>(() => {});

  useEffect(() => {
    const controller = new AbortController();
    const read = () => api.links(controller.signal)
      .then(({ links: list, self: selfInfo }) => {
        setLinks(list);
        if (selfInfo) setSelf(selfInfo);
        setError('');
      })
      .catch((reason) => {
        if (controller.signal.aborted) return;
        setError(reason instanceof HttpError && reason.code === 'LINK_FORBIDDEN'
          ? t`管理互联需要在这台服务器上单独登录` : errorMessage(reason, t`无法读取互联的服务器`));
      });
    readRef.current = read;
    void read();
    return () => { controller.abort(); readRef.current = () => {}; };
  }, [revision, t]);

  // A tunnel coming up, dropping, or updating RTT shows while the page is open; hidden tabs skip ticks.
  useVisibleInterval(() => readRef.current(), LINK_BUDGET.settingsPollMs);

  const sortedLinks = useMemo(() => {
    if (!links) return [];
    const order = (state: LinkInfo['state']) => (state === 'online' ? 0 : state === 'connecting' ? 1 : state === 'offline' ? 2 : 3);
    return [...links].sort((a, b) => order(a.state) - order(b.state) || a.name.localeCompare(b.name));
  }, [links]);

  const activeKey = useMemo(
    () => resolveSelectedMachineKey(selectedKey, sortedLinks),
    [selectedKey, sortedLinks],
  );

  const readable = useMemo(
    () => canReadMachineTelemetry(activeKey, sortedLinks),
    [activeKey, sortedLinks],
  );

  const activePeerVersion = useMemo(
    () => (activeKey === SELF_MACHINE_KEY ? undefined : sortedLinks.find((item) => item.serverId === activeKey)?.version),
    [activeKey, sortedLinks],
  );

  const { telemetry, refreshTelemetry } = useMachineTelemetry(activeKey, readable, activePeerVersion);

  const refresh = () => setRevision((value) => value + 1);
  const run = async (serverId: string, action: () => Promise<unknown>, failure: string) => {
    setBusy(serverId);
    setActionError('');
    try { await action(); }
    catch (reason) { setActionError(errorMessage(reason, failure)); }
    finally { setBusy(undefined); refresh(); }
  };

  const remove = async (link: LinkInfo) => {
    const confirmed = link.state === 'removed'
      ? true
      : await confirmDialog({
          title: t`与 ${link.name} 断开互联？`,
          description: t`两台服务器都会断开，之后要重新互联`,
          confirmLabel: t`断开`,
          destructive: true,
        });
    if (confirmed) {
      await run(link.serverId, () => api.removeLink(link.serverId), t`无法断开互联`);
    }
  };

  if (!links) {
    return error
      ? (
        <EmptyState icon={<IconCircleAlert />} title={t`无法读取互联的服务器`} description={error}>
          <Button size="sm" onClick={refresh}><IconRefreshCw /><Trans>重试</Trans></Button>
        </EmptyState>
      )
      : <div className="flex justify-center p-5"><Spinner /></div>;
  }

  const onlineCount = sortedLinks.filter((item) => item.state === 'online').length;
  const activeLink = activeKey === SELF_MACHINE_KEY ? undefined : sortedLinks.find((item) => item.serverId === activeKey);
  const overviewTarget = activeLink
    ? ({ kind: 'peer', link: activeLink } as const)
    : self
      ? ({ kind: 'self', self } as const)
      : undefined;

  const chooseAddMethod = (method: AddLinkMethod) => {
    setAddPickerOpen(false);
    setDialog(method);
  };

  return (
    <div className="@container flex flex-col gap-4">
      <FeedbackNotice scope="links" message={actionError || error} tone="danger" />

      {/* Compact horizontal machine switcher in dialog / narrow layouts (< @3xl) */}
      <div className="flex items-center gap-2 @3xl:hidden">
        <div role="tablist" aria-label={t`服务器列表`} className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto pb-0.5 scrollbar-none">
          {self && (
            <CompactMachineChip
              selected={activeKey === SELF_MACHINE_KEY}
              tone="success"
              name={self.name}
              meta={t`本机`}
              onClick={() => setSelectedKey(SELF_MACHINE_KEY)}
            />
          )}
          {sortedLinks.map((link) => (
            <CompactMachineChip
              key={link.serverId}
              selected={activeKey === link.serverId}
              tone={link.state === 'online' ? 'success' : link.state === 'connecting' ? 'warning' : link.state === 'removed' ? 'danger' : 'idle'}
              pulse={link.state === 'connecting'}
              name={link.name}
              meta={link.state === 'online'
                ? (link.rttMs !== undefined ? `${link.rttMs}ms` : transportLabel(link.transport))
                : link.state === 'connecting'
                  ? t`连接中`
                  : link.state === 'removed'
                    ? t`已断开`
                    : t`离线`}
              metaClass={link.state === 'online' ? rttToneClass(link.rttMs) : undefined}
              onClick={() => setSelectedKey(link.serverId)}
            />
          ))}
        </div>
        <Button size="sm" variant="secondary" className="shrink-0" onClick={() => setAddPickerOpen(true)}>
          <IconPlus /><Trans>添加</Trans>
        </Button>
      </div>

      {/* Main layout: full master-detail split in wide/full-page mode (@3xl), single focused column in dialog mode */}
      <div className="flex flex-col gap-4 @3xl:grid @3xl:grid-cols-[236px_minmax(0,1fr)] @3xl:items-start @3xl:gap-5">
        <aside className="hidden @3xl:sticky @3xl:top-0 @3xl:flex" aria-label={t`服务器列表`}>
          <div className="group-card flex w-full flex-col overflow-hidden rounded-card bg-elevated">
            <div className="flex items-center justify-between gap-2 px-3 py-2 edge-b">
              <span className="text-xs text-fg-3 tabular-nums">
                {sortedLinks.length > 0
                  ? <Trans>{onlineCount + 1} / {sortedLinks.length + 1} 在线</Trans>
                  : <Trans>本机</Trans>}
              </span>
              <Button size="sm" variant="quiet" onClick={() => setAddPickerOpen(true)}>
                <IconPlus /><Trans>添加</Trans>
              </Button>
            </div>
            <div role="tablist" aria-orientation="vertical" aria-label={t`选择服务器`} className="flex flex-col gap-1 p-1.5">
              {self && (
                <SidebarMachineItem
                  selected={activeKey === SELF_MACHINE_KEY}
                  tone="success"
                  name={self.name}
                  badge={osBadgeLabel(self.platform)}
                  meta={t`本机`}
                  onClick={() => setSelectedKey(SELF_MACHINE_KEY)}
                />
              )}
              {sortedLinks.length > 0 && <div className="mx-2 my-0.5 edge-t" />}
              {sortedLinks.map((link) => (
                <SidebarMachineItem
                  key={link.serverId}
                  selected={activeKey === link.serverId}
                  tone={link.state === 'online' ? 'success' : link.state === 'connecting' ? 'warning' : link.state === 'removed' ? 'danger' : 'idle'}
                  pulse={link.state === 'connecting'}
                  name={link.name}
                  badge={osBadgeLabel(link.platform)}
                  meta={link.state === 'online'
                    ? [transportLabel(link.transport), link.rttMs !== undefined ? `${link.rttMs}ms` : ''].filter(Boolean).join(' · ')
                    : link.state === 'connecting'
                      ? t`连接中`
                      : link.state === 'removed'
                        ? t`已断开`
                        : t`离线`}
                  metaClass={link.state === 'online' ? rttToneClass(link.rttMs) : undefined}
                  onClick={() => setSelectedKey(link.serverId)}
                />
              ))}
            </div>
          </div>
        </aside>

        <div className="flex min-w-0 flex-col gap-4">
          {overviewTarget && (
            <MachineOverview
              target={overviewTarget}
              telemetry={telemetry}
              busy={busy === (activeLink ? activeLink.serverId : 'self')}
              onRefreshTelemetry={refreshTelemetry}
              onSaveSelfName={(name) => void run('self', () => api.updateSelfLinkName(name), t`无法保存服务器名称`)}
              onInboundLevel={(level: LinkInboundLevel) => {
                if (!activeLink) return;
                void run(activeLink.serverId, () => api.updateLink(activeLink.serverId, { inbound: level !== 'off', inboundLevel: level }), t`无法保存`);
              }}
              onWebLogin={(webLogin) => {
                if (!activeLink) return;
                void run(activeLink.serverId, () => api.updateLink(activeLink.serverId, { webLogin }), t`无法保存`);
              }}
              onEdit={() => { if (activeLink) setEditing(activeLink); }}
              onAudit={() => { if (activeLink) setAuditing(activeLink); }}
              onRemove={() => { if (activeLink) void remove(activeLink); }}
              onOpenServiceStatus={onOpenServiceStatus}
              onNewSession={onNewSessionOnServer}
              onOpenTerminal={onOpenTerminalOnServer}
            />
          )}

          {sortedLinks.length === 0 && (
            <div className="group-card rounded-card bg-elevated">
              <EmptyState
                icon={<IconLink />}
                title={t`还没有互联的服务器`}
                description={t`互联其他开发机或 Mac 后，可在这里统一查看状态并直接发起会话或终端。`}
              >
                <Button size="sm" variant="primary" onClick={() => setAddPickerOpen(true)}>
                  <IconPlus /><Trans>添加服务器</Trans>
                </Button>
              </EmptyState>
            </div>
          )}
        </div>
      </div>

      <AddServerDialog open={addPickerOpen} onOpenChange={setAddPickerOpen} onChoose={chooseAddMethod} />
      {dialog === 'browser' && <BrowserLinkDialog open onOpenChange={(open) => { if (!open) setDialog(undefined); }} />}
      <SshLinkDialog open={dialog === 'ssh'} onOpenChange={(open) => setDialog(open ? 'ssh' : undefined)} />
      <InviteDialog open={dialog === 'invite'} onOpenChange={(open) => setDialog(open ? 'invite' : undefined)} />
      <JoinDialog open={dialog === 'join'} onOpenChange={(open) => setDialog(open ? 'join' : undefined)} onJoined={refresh} />
      <EditLinkDialog link={editing} onOpenChange={(open) => { if (!open) setEditing(undefined); }} onSaved={refresh} />
      <LinkAuditDialog link={auditing} onOpenChange={(open) => { if (!open) setAuditing(undefined); }} />
    </div>
  );
}

function SidebarMachineItem({
  selected,
  tone,
  pulse,
  name,
  badge,
  meta,
  metaClass,
  onClick,
}: {
  selected: boolean;
  tone: 'success' | 'warning' | 'danger' | 'idle';
  pulse?: boolean;
  name: string;
  badge?: string;
  meta: string;
  metaClass?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={onClick}
      className={cn(
        'flex w-full items-start gap-2.5 rounded-control px-2.5 py-2 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-focus',
        selected ? 'bg-active text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg',
      )}
    >
      <StatusDot tone={tone} pulse={pulse} className="mt-1.5 shrink-0" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className={cn('min-w-0 flex-1 truncate text-sm', selected ? 'font-medium text-fg' : 'text-fg')}>{name}</span>
          {badge && <span className="shrink-0 text-xs text-fg-4">{badge}</span>}
        </span>
        <span className={cn('truncate text-xs tabular-nums', metaClass ?? 'text-fg-4')}>{meta}</span>
      </span>
    </button>
  );
}

function CompactMachineChip({
  selected,
  tone,
  pulse,
  name,
  meta,
  metaClass,
  onClick,
}: {
  selected: boolean;
  tone: 'success' | 'warning' | 'danger' | 'idle';
  pulse?: boolean;
  name: string;
  meta: string;
  metaClass?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={onClick}
      className={cn(
        'inline-flex h-7 shrink-0 items-center gap-2 rounded-control px-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-focus',
        selected
          ? 'bg-active text-fg'
          : 'bg-elevated text-fg-2 hover:bg-hover hover:text-fg',
      )}
    >
      <StatusDot tone={tone} pulse={pulse} className="shrink-0" />
      <span className="max-w-36 truncate text-xs font-medium text-fg">{name}</span>
      <span className={cn('text-xs tabular-nums', metaClass ?? 'text-fg-4')}>{meta}</span>
    </button>
  );
}
