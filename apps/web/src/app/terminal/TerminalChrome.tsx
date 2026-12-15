import type { ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import {
  IconDownload, IconEllipsis, IconHand, IconLock, IconOctagonX,
  IconRefreshCw, IconSearch, IconUnlock, IconX,
} from '@/components/icons';
import type { TerminalInfo } from '@contracts';
import { Button } from '@/components/ui/button';
import { Spinner, StatusDot, StatusPill } from '@/components/ui/controls';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Progress } from '@/components/ui/progress';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

export type TerminalConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'closed';
export type TerminalLeaseMessage = 'checking' | 'control' | 'other-device' | 'readonly' | 'takeover' | 'requesting' | { text: string };

interface Props {
  terminal: TerminalInfo;
  connection: TerminalConnectionState;
  connectionLabel: string;
  leaseMessage: TerminalLeaseMessage;
  hasControl: boolean;
  uploading: boolean;
  searchOpen: boolean;
  lastExitCode: number | null;
  showTitle: boolean;
  displayTitle: string;
  leading?: ReactNode;
  actions?: ReactNode;
  onClaim: (takeover: boolean) => void;
  onRelease: () => void;
  onReconnect: () => void;
  onInterrupt: () => void;
  onToggleSearch: () => void;
  onExportDiagnostics: () => void;
  onClose?: () => void;
}

/**
 * Progressive-disclosure chrome for Agent / standalone terminals (`toolbar={true}`).
 *
 * When a desktop Agent terminal is in its normal steady state (`connected` + `control` with no
 * `leading` slot), it avoids painting a full-width 36px empty bar across the top of the canvas.
 * Actionable states (readonly, other device, reconnecting, password prompt, progress, exit error)
 * surface as a compact floating status capsule, while search and lease controls stay one click
 * away in a quiet floating pill at top-right.
 */
export function TerminalChrome({
  terminal, connection, connectionLabel, leaseMessage, hasControl, uploading,
  searchOpen, lastExitCode, showTitle, displayTitle, leading, actions,
  onClaim, onRelease, onReconnect, onInterrupt, onToggleSearch, onExportDiagnostics, onClose,
}: Props) {
  const { t } = useLingui();
  const tone = connection === 'connected' ? 'success' : connection === 'closed' ? 'idle' : 'warning';
  const leaseText = typeof leaseMessage === 'string'
    ? leaseMessage === 'checking' ? t`正在检查控制权`
      : leaseMessage === 'control' ? t`可输入`
        : leaseMessage === 'other-device' ? t`其他设备正在控制`
          : leaseMessage === 'takeover' ? t`正在接管`
            : leaseMessage === 'requesting' ? t`正在申请`
              : t`只读`
    : leaseMessage.text;

  const canClaimQuietly = (leaseMessage === 'readonly' || leaseMessage === 'requesting') && !terminal.ownerId && terminal.state !== 'exited';
  const steadyControl = !leading && !showTitle && connection === 'connected' && leaseMessage === 'control'
    && !uploading && !terminal.passwordInput && !terminal.progress && !(lastExitCode !== null && lastExitCode !== 0);

  const menu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon-xs" variant="quiet" aria-label={t`更多操作`} className="no-hover:size-11"><IconEllipsis /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {hasControl
          ? <DropdownMenuItem onSelect={onRelease}><IconUnlock />{t`释放控制权`}</DropdownMenuItem>
          : <DropdownMenuItem onSelect={() => onClaim(Boolean(terminal.ownerId))}><IconHand />{terminal.ownerId ? t`接管` : t`获取控制权`}</DropdownMenuItem>}
        <DropdownMenuItem disabled={terminal.state === 'exited'} onSelect={onReconnect}><IconRefreshCw />{t`重新连接`}</DropdownMenuItem>
        {import.meta.env.DEV && <DropdownMenuItem onSelect={onExportDiagnostics}><IconDownload />{t`导出终端布局诊断`}</DropdownMenuItem>}
        {terminal.state === 'running' && <DropdownMenuItem onSelect={onInterrupt}><IconOctagonX />{t`中断进程 (SIGINT)`}</DropdownMenuItem>}
        {onClose && <DropdownMenuItem onSelect={onClose}><IconX />{t`关闭终端`}</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const statusContent = (
    <>
      <Tip label={connectionLabel}>
        <span className="grid size-4 place-items-center"><StatusDot tone={tone} pulse={connection === 'reconnecting'} /></span>
      </Tip>
      {uploading && <Spinner className="size-3.5" />}
      {terminal.passwordInput && (
        <Tip label={t`密码输入中`}>
          <span className="inline-flex items-center text-warning" aria-label={t`密码输入中`}>
            <IconLock className="size-3.5" />
          </span>
        </Tip>
      )}
      {terminal.progress && (
        typeof terminal.progress.value === 'number' ? (
          <Tip label={`${Math.round(terminal.progress.value)}%`}>
            <span className="inline-flex items-center">
              <Progress
                value={terminal.progress.value / 100}
                tone={terminal.progress.state === 'error' ? 'danger' : terminal.progress.state === 'pause' ? 'warning' : 'accent'}
                label={t`终端进度`}
                className="w-16 shrink-0"
              />
            </span>
          </Tip>
        ) : terminal.progress.state === 'error' || terminal.progress.state === 'pause' ? (
          <Tip label={terminal.progress.state === 'error' ? t`终端进度出错` : t`终端进度已暂停`}>
            <span className="inline-flex items-center">
              <Progress
                value={1}
                tone={terminal.progress.state === 'error' ? 'danger' : 'warning'}
                label={t`终端进度`}
                className="w-16 shrink-0"
              />
            </span>
          </Tip>
        ) : (
          <Tip label={t`运行中`}>
            <span className="inline-flex items-center" aria-label={t`运行中`}>
              <Spinner className="size-3.5" />
            </span>
          </Tip>
        )
      )}
      {showTitle && <Tip label={terminal.cwd ?? displayTitle}><span className="min-w-0 truncate text-sm font-medium text-fg">{displayTitle}</span></Tip>}
      {lastExitCode !== null && lastExitCode !== 0 && (
        <Tip label={t`上一条命令退出码`}>
          <span className="rounded-sm bg-danger/10 px-1.5 py-0.5 font-mono text-2xs tabular-nums text-danger">
            {lastExitCode}
          </span>
        </Tip>
      )}
      {canClaimQuietly
        ? <StatusPill label={leaseMessage === 'requesting' ? t`正在申请` : t`只读`} actionLabel={t`获取控制权`} busy={leaseMessage === 'requesting'} disabled={connection !== 'connected'} onAction={() => onClaim(false)} />
        : (!steadyControl && <span className="min-w-0 truncate text-xs text-fg-3">{leaseText}</span>)}
    </>
  );

  // Full bar only when a caller supplies `leading` (e.g. mobile drawer back slot) or asks for a title bar.
  if (leading || showTitle) {
    return (
      <div className={cn('flex shrink-0 items-center gap-2 edge-b px-3 max-md:h-auto max-md:min-h-12 max-md:flex-wrap max-md:px-2 max-md:py-1', leading ? 'h-10' : 'h-9')}>
        {leading}
        {statusContent}
        <div className="ml-auto flex max-w-full flex-wrap items-center gap-0.5 md:shrink-0 md:flex-nowrap">
          {actions}
          <Tip label={t`查找`} kbd="⌘F">
            <Button size="icon-xs" variant={searchOpen ? 'secondary' : 'quiet'} aria-label={t`在终端中查找`} aria-pressed={searchOpen} className="no-hover:size-11" onClick={onToggleSearch}>
              <IconSearch />
            </Button>
          </Tip>
          {menu}
        </div>
      </div>
    );
  }

  // Borderless floating mode for desktop/fullscreen Agent terminals (NativeSession).
  return (
    <>
      {!steadyControl && (
        <div className="absolute top-2 left-3 z-10 flex max-w-[calc(100%-7rem)] items-center gap-2 rounded-container border border-line bg-elevated/90 px-2.5 py-1 shadow-soft backdrop-blur-md">
          {statusContent}
        </div>
      )}
      {!searchOpen && (
        <div className="absolute top-2 right-3 z-10 flex items-center gap-0.5 rounded-container border border-line/70 bg-elevated/85 p-0.5 opacity-65 shadow-soft backdrop-blur-md transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100 max-md:opacity-100">
          {actions}
          <Tip label={t`查找`} kbd="⌘F">
            <Button size="icon-xs" variant="quiet" aria-label={t`在终端中查找`} aria-pressed={searchOpen} className="no-hover:size-11" onClick={onToggleSearch}>
              <IconSearch />
            </Button>
          </Tip>
          {menu}
        </div>
      )}
    </>
  );
}
