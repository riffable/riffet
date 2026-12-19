import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useLingui } from '@lingui/react/macro';
import { IconActivity, IconCopy, IconDownload, IconEllipsis, IconPencilLine, IconTextQuote } from '@/components/icons';
import { TERMINAL_BUDGET, type TerminalCommandBlock, type TerminalInfo, type TerminalProfile, type TerminalRecordingStatus } from '@contracts';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/controls';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { api, HttpError } from '@/lib/api';
import { promptDialog } from '@/lib/dialogs';
import { isLoopbackHost } from '@/lib/platform';
import { serverOfObject } from '@/lib/server-routing';
import { toast } from '@/lib/toast';
import { cn, errorMessage } from '@/lib/utils';
import type { CreateShellOptions } from '@/app/use-terminal-actions';
import type { ReadCommandOutput } from './command-output';
import { TerminalProcessesDialog } from './TerminalProcessesDialog';
import { TerminalView } from './TerminalView';

const EMPTY_PROFILES: TerminalProfile[] = [];

export function shellTabLabel(terminal: TerminalInfo): string {
  const folder = terminal.cwd?.replace(/\/+$/, '').split('/').pop();
  return terminal.customTitle || folder || terminal.paneTitle || terminal.title;
}

function formatTerminalQuote(terminal: TerminalInfo, text: string, block?: TerminalCommandBlock): string {
  const source = [shellTabLabel(terminal), block?.cwd || terminal.cwd].filter(Boolean).join(' · ');
  const output = block?.command ? `$ ${block.command}\n${text}` : text;
  return `${source}\n\n${output.trimEnd().split('\n').map((line) => `    ${line}`).join('\n')}`;
}

/**
 * The project's shells inside the side panel, the one whose tab is selected shown. Shells shown
 * before stay mounted, hidden, up to the keep-alive limit, so switching tabs keeps their
 * scrollback, selection and socket. The active shell puts its actions in the panel header.
 */
export function TerminalPane({ terminals, shownId, visible, profiles = EMPTY_PROFILES, headerSlot, onCreate, onChanged, onClose, onError, onQuoteToChat, onOpenView }: {
  /** The project's live shells. */
  terminals: TerminalInfo[];
  /** The shell whose tab is selected; none while the panel shows something else. */
  shownId: string | undefined;
  /** The panel is open. */
  visible: boolean;
  profiles?: TerminalProfile[] | undefined;
  headerSlot: HTMLElement | null;
  onCreate: (options?: CreateShellOptions) => Promise<TerminalInfo | undefined>;
  onChanged: (terminal: TerminalInfo) => void;
  onClose: (terminal: TerminalInfo) => void;
  onError: (message: string) => void;
  onQuoteToChat?: (text: string) => void;
  onOpenView?: () => void;
}) {
  const { t } = useLingui();
  const active = shownId ? terminals.find((terminal) => terminal.id === shownId) : undefined;
  const outputReader = useRef<ReadCommandOutput>(null);

  // Bounded LRU keep-alive pool: switching tabs preserves scrollback, selection, and socket state.
  const [keptIds, setKeptIds] = useState<string[]>(() => (active ? [active.id] : []));
  useEffect(() => {
    const valid = new Set(terminals.map((terminal) => terminal.id));
    setKeptIds((previous) => {
      const next = previous.filter((id) => valid.has(id) && id !== active?.id);
      if (active) next.push(active.id);
      const bounded = next.length > TERMINAL_BUDGET.keepAliveLimit ? next.slice(next.length - TERMINAL_BUDGET.keepAliveLimit) : next;
      if (bounded.length === previous.length && bounded.every((id, index) => id === previous[index])) return previous;
      return bounded;
    });
  }, [active, terminals]);

  const keptTerminals = useMemo(() => {
    const byId = new Map(terminals.map((terminal) => [terminal.id, terminal]));
    const list = keptIds.map((id) => byId.get(id)).filter((item): item is TerminalInfo => Boolean(item));
    if (active && !list.includes(active)) list.push(active);
    return list;
  }, [active, keptIds, terminals]);

  return (
    <section className={cn('min-h-0 flex-1 flex-col', active ? 'flex' : 'hidden')} aria-label={t`终端面板`}>
      {active && headerSlot && createPortal(
        <ShellHeader key={active.id} terminal={active} profiles={profiles} outputReader={outputReader}
          onCreate={onCreate} onChanged={onChanged} onError={onError} onQuoteToChat={onQuoteToChat} onOpenView={onOpenView} />,
        headerSlot,
      )}
      <div className="flex min-h-0 flex-1">
        {keptTerminals.map((terminal) => {
          const shown = visible && terminal.id === active?.id;
          return (
            <TerminalView
              key={terminal.id}
              terminal={terminal}
              active={shown}
              visible={shown}
              toolbar={false}
              autoFocus={shown}
              className={cn(terminal.id !== active?.id && 'hidden')}
              onChanged={onChanged}
              onClose={onClose}
              onError={onError}
              onQuoteToChat={onQuoteToChat && ((text) => onQuoteToChat(formatTerminalQuote(terminal, text)))}
              commandOutputRef={shown ? outputReader : undefined}
            />
          );
        })}
      </div>
    </section>
  );
}

function ShellHeader({ terminal, profiles, outputReader, onCreate, onChanged, onError, onQuoteToChat, onOpenView }: {
  terminal: TerminalInfo;
  profiles: TerminalProfile[];
  outputReader: RefObject<ReadCommandOutput | null>;
  onCreate: (options?: CreateShellOptions) => Promise<TerminalInfo | undefined>;
  onChanged: (terminal: TerminalInfo) => void;
  onError: (message: string) => void;
  onQuoteToChat?: (text: string) => void;
  onOpenView?: () => void;
}) {
  const { t } = useLingui();
  const [processesOpen, setProcessesOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [recording, setRecording] = useState<TerminalRecordingStatus>();
  const [busy, setBusy] = useState(false);
  const { id, passwordInput } = terminal;
  const recordingActive = terminal.recording ?? recording?.active ?? false;

  useEffect(() => {
    if (!menuOpen) return;
    const request = new AbortController();
    void api.getTerminalRecording(id, request.signal).then((status) => {
      if (!request.signal.aborted) setRecording(status);
    }, () => undefined);
    return () => request.abort();
  }, [id, menuOpen, terminal.recording]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try { await action(); }
    catch (error) {
      onError(error instanceof HttpError && error.status === 404
        ? t`此服务器没有提供该终端操作` : errorMessage(error, t`终端操作失败`));
    } finally { setBusy(false); }
  };
  const rename = async () => {
    const title = await promptDialog({ title: t`重命名终端`, initial: shellTabLabel(terminal), confirmLabel: t`重命名` });
    if (title !== null) onChanged(await api.patchTerminal(id, { title: title.trim() || null }));
  };
  const withLatestOutput = async (useOutput: (text: string, block: TerminalCommandBlock) => void | Promise<void>) => {
    const read = outputReader.current;
    const { blocks } = await api.listTerminalCommands(id);
    if (read !== outputReader.current) return;
    const block = blocks.findLast((item) => item.status === 'completed' || item.status === 'failed');
    const output = block && await read?.(block);
    if (read !== outputReader.current) return;
    if (!block || !output) { toast.info(t`当前没有可用的上一条命令输出`); return; }
    await useOutput(output, block);
  };
  const copyOutput = async (text: string) => {
    if (!navigator.clipboard?.writeText) { onError(t`无法写入剪贴板`); return; }
    try { await navigator.clipboard.writeText(text); }
    catch { onError(t`无法写入剪贴板`); return; }
    toast.success(t`已复制命令输出`);
  };
  const toggleRecording = async () => {
    setRecording(await (recordingActive ? api.stopTerminalRecording(id) : api.startTerminalRecording(id)));
  };

  const ports = terminal.listeningPorts ?? [];
  const firstPort = ports[0];
  const local = !serverOfObject(terminal.projectId) && !serverOfObject(id)
    && isLoopbackHost(window.location.hostname);
  return (
    <>
      {firstPort && local && ports.length === 1 && !onOpenView ? (
        <Tip label={t`打开端口 ${firstPort.port}`}>
          <Button asChild size="xs" variant="quiet" className="font-mono no-hover:min-h-11">
            <a href={`http://127.0.0.1:${firstPort.port}`} target="_blank" rel="noopener noreferrer"
              aria-label={t`打开端口 ${firstPort.port}`}>:{firstPort.port}</a>
          </Button>
        </Tip>
      ) : firstPort && (local || onOpenView ? (
        <DropdownMenu>
          <Tip label={t`监听端口`}>
            <DropdownMenuTrigger asChild>
              <Button size="xs" variant="quiet" className="font-mono no-hover:min-h-11" aria-label={t`监听端口`}>:{firstPort.port}</Button>
            </DropdownMenuTrigger>
          </Tip>
          <DropdownMenuContent align="end">
            {ports.map(({ port, pid, processName }) => local
              ? <DropdownMenuItem key={`${port}:${pid}`} asChild>
                  <a href={`http://127.0.0.1:${port}`} target="_blank" rel="noopener noreferrer"><span className="font-mono">:{port}</span>{processName}</a>
                </DropdownMenuItem>
              : <DropdownMenuLabel key={`${port}:${pid}`}><span className="font-mono">:{port}</span> {processName}</DropdownMenuLabel>)}
            {onOpenView && <DropdownMenuItem onSelect={onOpenView}>{t`打开浏览器面板`}</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : <Badge className="font-mono" title={ports.map(({ port, processName }) => `:${port} (${processName})`).join(' · ')}>:{firstPort.port}</Badge>)}
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <Tip label={t`终端操作`}>
          <DropdownMenuTrigger asChild>
            <Button size="icon-xs" variant="quiet" aria-label={t`终端操作`} className="no-hover:size-11"><IconEllipsis /></Button>
          </DropdownMenuTrigger>
        </Tip>
        <DropdownMenuContent align="end">
          <DropdownMenuItem disabled={busy} onSelect={() => void run(rename)}><IconPencilLine />{t`重命名`}</DropdownMenuItem>
          <DropdownMenuItem disabled={busy || passwordInput} onSelect={() => void run(() => withLatestOutput(copyOutput))}><IconCopy />{t`复制上一条命令输出`}</DropdownMenuItem>
          {onQuoteToChat && (
            <DropdownMenuItem disabled={busy || passwordInput} onSelect={() => void run(() => withLatestOutput((text, block) => onQuoteToChat(formatTerminalQuote(terminal, text, block))))}>
              <IconTextQuote />{t`引用到会话`}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => setProcessesOpen(true)}><IconActivity />{t`进程与端口`}</DropdownMenuItem>
          <DropdownMenuCheckboxItem checked={terminal.agentWritable ?? false} disabled={busy} onCheckedChange={(agentWritable) => {
            void run(async () => onChanged(await api.patchTerminal(id, { agentWritable })));
          }}>{t`允许 Agent 写入`}</DropdownMenuCheckboxItem>
          <DropdownMenuItem disabled={busy || (passwordInput && !recordingActive)} onSelect={() => void run(toggleRecording)}>
            {recordingActive ? t`停止录制` : t`开始录制`}
          </DropdownMenuItem>
          {recording?.fileName && <DropdownMenuItem asChild><a href={api.terminalRecordingDownloadUrl(id)} download><IconDownload />{t`下载录制`}</a></DropdownMenuItem>}
          <DropdownMenuItem disabled={busy || passwordInput} onSelect={() => void run(async () => {
            await api.saveTerminalSnapshot(id);
            toast.success(t`已保存画面快照`);
          })}>{t`保存画面快照`}</DropdownMenuItem>
          {profiles.length > 0 && <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t`预设终端`}</DropdownMenuLabel>
            <DropdownMenuItem onSelect={() => void onCreate()}>{t`默认 Shell`}</DropdownMenuItem>
            {profiles.map((profile) => (
              <DropdownMenuItem key={profile.id} onSelect={() => void onCreate({ profileId: profile.id })}>{profile.name}</DropdownMenuItem>
            ))}
          </>}
        </DropdownMenuContent>
      </DropdownMenu>
      <TerminalProcessesDialog terminal={terminal} open={processesOpen} onOpenChange={setProcessesOpen} />
    </>
  );
}
