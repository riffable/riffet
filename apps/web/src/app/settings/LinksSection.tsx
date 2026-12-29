import { useEffect, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { LINK_BROWSER_PAGES, LINK_BUDGET, type LinkAuditEntry, type LinkInfo, type LinkInviteResult, type LinkSelfInfo, type LinkUpdateRequest } from '@contracts';
import { IconCircleAlert, IconEllipsis, IconExternalLink, IconHistory, IconLink, IconPencilLine, IconRefreshCw, IconTerminal, IconUnlink } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { EmptyState, Field, Input, Spinner, StatusDot, Switch, Textarea } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { FeedbackNotice } from '@/components/ui/feedback-notice';
import { Tip } from '@/components/ui/tooltip';
import { api, HttpError } from '@/lib/api';
import { openLinkedPage } from '../openLinkedPage';
import { confirmDialog } from '@/lib/dialogs';
import { hostInfo } from '@/lib/platform';
import { useVisibleInterval } from '@/lib/use-visible-interval';
import { cn, errorMessage, timeAgo } from '@/lib/utils';
import { formatServerPlatform } from '../useServerLabel';
import { BrowserLinkDialog, InboundChoice } from './BrowserLink';
import { SettingsGroup, SettingsRow } from './SettingsLayout';

/**
 * 设置 › 多机互联 (docs/SERVER-LINKS.md §10): the servers linked with this one. Connection direction and permission
 * direction are independent: whichever machine can reach the other opens the tunnel, and each server decides
 * whether the other may operate it. The other server's own settings are changed in its own web app.
 */
export function LinksSection() {
  const { t } = useLingui();
  const [links, setLinks] = useState<LinkInfo[]>();
  const [self, setSelf] = useState<LinkSelfInfo>();
  const [error, setError] = useState('');
  // Kept apart from `error`, which the next successful reread clears.
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [dialog, setDialog] = useState<'browser' | 'ssh' | 'invite' | 'join'>();
  const [editing, setEditing] = useState<LinkInfo>();
  const [auditing, setAuditing] = useState<LinkInfo>();
  const readRef = useRef<() => void>(() => {});

  useEffect(() => {
    const controller = new AbortController();
    const read = () => api.links(controller.signal)
      .then(({ links: list, self: selfInfo }) => { setLinks(list); if (selfInfo) setSelf(selfInfo); setError(''); })
      .catch((reason) => {
        if (controller.signal.aborted) return;
        setError(reason instanceof HttpError && reason.code === 'LINK_FORBIDDEN'
          ? t`管理互联需要在这台服务器上单独登录` : errorMessage(reason, t`无法读取互联的服务器`));
      });
    readRef.current = read;
    void read();
    return () => { controller.abort(); readRef.current = () => {}; };
  }, [revision]);
  // A tunnel coming up or dropping shows while the page is open; the shared hook skips hidden tabs.
  useVisibleInterval(() => readRef.current(), LINK_BUDGET.settingsPollMs);

  const refresh = () => setRevision((value) => value + 1);
  const run = async (serverId: string, action: () => Promise<unknown>, failure: string) => {
    setBusy(serverId); setActionError('');
    try { await action(); } catch (reason) { setActionError(errorMessage(reason, failure)); } finally { setBusy(undefined); refresh(); }
  };
  const remove = async (link: LinkInfo) => {
    if (await confirmDialog({ title: t`与 ${link.name} 断开互联？`, description: t`两台服务器都会断开，之后要重新互联`, confirmLabel: t`断开`, destructive: true })) {
      await run(link.serverId, () => api.removeLink(link.serverId), t`无法断开互联`);
    }
  };

  if (!links) return error
    ? <EmptyState icon={<IconCircleAlert />} title={t`无法读取互联的服务器`} description={error}>
      <Button size="sm" onClick={refresh}><IconRefreshCw /><Trans>重试</Trans></Button>
    </EmptyState>
    : <div className="flex justify-center p-5"><Spinner /></div>;

  return <div className="flex flex-col gap-6">
    <FeedbackNotice scope="links" message={actionError || error} tone="danger" />
    {self && <SelfServerGroup self={self} busy={busy === 'self'} onSave={(name) => void run('self', () => api.updateSelfLinkName(name), t`无法保存服务器名称`)} />}
    {links.length === 0 && <EmptyState icon={<IconLink />} title={t`还没有互联的服务器`} />}
    {links.map((link) => <LinkGroup key={link.serverId} link={link} busy={busy === link.serverId}
      onInbound={(inbound) => void run(link.serverId, () => api.updateLink(link.serverId, { inbound }), t`无法保存`)}
      onWebLogin={(webLogin) => void run(link.serverId, () => api.updateLink(link.serverId, { webLogin }), t`无法保存`)}
      onEdit={() => setEditing(link)}
      onAudit={() => setAuditing(link)}
      onRemove={() => void remove(link)} />)}
    <SettingsGroup title={t`添加服务器`}>
      {hostInfo().local && <SettingsRow title={t`经网页授权互联`}>
        <Button size="sm" onClick={() => setDialog('browser')}><Trans>连接服务器</Trans></Button>
      </SettingsRow>}
      <SettingsRow title={t`经 SSH 互联`} description={t`无需开放端口；在能 SSH 到对方的机器上运行`}>
        <Button size="sm" onClick={() => setDialog('ssh')}><IconTerminal /><Trans>生成命令</Trans></Button>
      </SettingsRow>
      <SettingsRow title={t`生成链接串`} description={t`本机能被对方直接访问时使用`}>
        <Button size="sm" onClick={() => setDialog('invite')}><Trans context="link-invite">生成</Trans></Button>
      </SettingsRow>
      <SettingsRow title={t`粘贴链接串`} description={t`对方生成链接串后，在这里粘贴`}>
        <Button size="sm" onClick={() => setDialog('join')}><Trans context="link-join">粘贴</Trans></Button>
      </SettingsRow>
    </SettingsGroup>
    {dialog === 'browser' && <BrowserLinkDialog open onOpenChange={(open) => { if (!open) setDialog(undefined); }} />}
    <SshLinkDialog open={dialog === 'ssh'} onOpenChange={(open) => setDialog(open ? 'ssh' : undefined)} />
    <InviteDialog open={dialog === 'invite'} onOpenChange={(open) => setDialog(open ? 'invite' : undefined)} />
    <JoinDialog open={dialog === 'join'} onOpenChange={(open) => setDialog(open ? 'join' : undefined)} onJoined={refresh} />
    <EditLinkDialog link={editing} onOpenChange={(open) => { if (!open) setEditing(undefined); }} onSaved={refresh} />
    <LinkAuditDialog link={auditing} onOpenChange={(open) => { if (!open) setAuditing(undefined); }} />
  </div>;
}

function SelfServerGroup({ self, busy, onSave }: { self: LinkSelfInfo; busy: boolean; onSave: (name: string) => void }) {
  const { t } = useLingui();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(self.name);
  useEffect(() => { if (!editing) setDraft(self.name); }, [self.name, editing]);
  const platform = formatServerPlatform(self.platform);

  const submit = () => {
    setEditing(false);
    const trimmed = draft.trim();
    if (trimmed === self.name) return;
    onSave(trimmed);
  };

  return <SettingsGroup>
    <SettingsRow title={t`本机名称`} description={platform || undefined}>
      {editing ? (
        <div className="flex items-center gap-1.5">
          <Input
            value={draft}
            maxLength={LINK_BUDGET.nameChars}
            placeholder={self.defaultName}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') submit();
              if (event.key === 'Escape') { setDraft(self.name); setEditing(false); }
            }}
            className="h-8 w-44"
            autoFocus
          />
          <Button size="sm" disabled={busy} onClick={submit}><Trans>保存</Trans></Button>
          <Button size="sm" variant="ghost" onClick={() => { setDraft(self.name); setEditing(false); }}><Trans>取消</Trans></Button>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <span className="max-w-48 truncate text-sm font-medium text-fg">{self.name}</span>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(true)}><IconPencilLine /><Trans>修改</Trans></Button>
        </div>
      )}
    </SettingsRow>
  </SettingsGroup>;
}

/**
 * Only the receiving server grants inbound access and automatic web sign-in.
 */
function LinkGroup({ link, busy, onInbound, onWebLogin, onEdit, onAudit, onRemove }: { link: LinkInfo; busy: boolean; onInbound: (inbound: boolean) => void; onWebLogin: (enabled: boolean) => void; onEdit: () => void; onAudit: () => void; onRemove: () => void }) {
  const { t } = useLingui();
  const removed = link.state === 'removed';
  const state = link.state === 'online' ? t`在线` : link.state === 'connecting' ? t`连接中` : removed ? t`${link.name} 已断开互联` : t`离线`;
  const platform = formatServerPlatform(link.platform);
  const status = [
    state,
    link.alias,
    platform,
    link.version ?? '',
    link.state !== 'online' && !removed && link.lastError ? link.lastError : '',
  ].filter(Boolean).join(' · ');
  // The relayed port is on this server's machine, so only a browser there can open it; it is encrypted up to the peer.
  const relay = hostInfo().local ? link.localWebUrl : undefined;
  const webUrl = relay || link.webUrl;
  const openPeer = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (!relay || event.shiftKey || event.altKey) return;
    event.preventDefault();
    void openLinkedPage(link);
  };

  const actions = <div className="flex items-center gap-0.5">
    {webUrl && <Tip label={t`打开 ${link.name} 的网页`}>
      <Button size="icon-sm" variant="quiet" asChild><a href={webUrl} onClick={openPeer} target="_blank" rel="noreferrer" aria-label={t`打开 ${link.name} 的网页`}><IconExternalLink /></a></Button>
    </Tip>}
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button size="icon-sm" variant="quiet" disabled={busy} aria-label={t`更多操作`}><IconEllipsis /></Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {!removed && <DropdownMenuItem onSelect={onEdit}><IconPencilLine /><Trans>编辑</Trans></DropdownMenuItem>}
        {!removed && <DropdownMenuItem onSelect={onAudit}><IconHistory /><Trans>操作记录</Trans></DropdownMenuItem>}
        {!removed && <DropdownMenuSeparator />}
        <DropdownMenuItem variant="danger" onSelect={onRemove}><IconUnlink />{removed ? <Trans>移除</Trans> : <Trans>断开</Trans>}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;

  return <SettingsGroup title={link.name} action={actions}>
    <div className="flex items-center gap-6 py-3.5 max-md:flex-col max-md:items-stretch max-md:gap-2 max-md:py-3">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-center gap-1.5 text-sm text-fg-2">{link.state === 'online' && <StatusDot tone="success" />}<span className="truncate">{status}</span></span>
        {link.note && <span className="truncate text-xs text-fg-3">{link.note}</span>}
        {link.address && <span className="truncate font-mono text-xs text-fg-4">{link.transport === 'ssh' ? `ssh ${link.address}` : link.address}</span>}
      </div>
      {!removed && <Tip label={t`与 ${link.name} 上显示的相同才可信`}>
        <span tabIndex={0} className="shrink-0 rounded-md text-xs text-fg-3 outline-none focus-visible:ring-2 focus-visible:ring-focus">
          <Trans>比对码</Trans> <span className="font-mono tabular-nums text-fg-2">{link.verificationCode}</span>
        </span>
      </Tip>}
    </div>
    {!removed && <SettingsRow
      title={t`本机操作 ${link.name}`}
      description={link.outbound ? t`可浏览对方目录并新建会话` : t`需在 ${link.name} 上开启`}
    >
      {link.outbound
        ? <span className="text-sm text-fg-3"><Trans>已允许</Trans></span>
        : link.webUrl
          ? <Button size="sm" variant="ghost" asChild><a href={link.webUrl} target="_blank" rel="noreferrer"><IconExternalLink /><Trans>前往开启</Trans></a></Button>
          : <span className="text-sm text-fg-3"><Trans>未允许</Trans></span>}
    </SettingsRow>}
    {!removed && <SettingsRow
      title={t`${link.name} 操作本机`}
      description={t`可浏览本机目录并新建会话；${link.name} 被他人控制时也会波及本机`}
    >
      <Switch checked={link.inbound} disabled={busy} onCheckedChange={onInbound} aria-label={t`允许 ${link.name} 操作本机`} />
    </SettingsRow>}
    {!removed && link.inbound && link.webLogin !== undefined && <SettingsRow
      title={t`允许 ${link.name} 自动登录本机网页`}
      description={t`对方可修改本机设置，关闭后自动登录的会话会失效`}
    >
      <Switch checked={link.webLogin} disabled={busy} onCheckedChange={onWebLogin} aria-label={t`允许 ${link.name} 自动登录本机网页`} />
    </SettingsRow>}
  </SettingsGroup>;
}

function LinkAuditDialog({ link, onOpenChange }: { link?: LinkInfo; onOpenChange: (open: boolean) => void }) {
  const [audit, setAudit] = useState<LinkAuditEntry[]>();
  const serverId = link?.serverId;
  useEffect(() => {
    setAudit(undefined);
    if (!serverId) return;
    const controller = new AbortController();
    api.linkAudit(serverId, controller.signal).then(({ entries }) => setAudit(entries)).catch(() => { if (!controller.signal.aborted) setAudit([]); });
    return () => controller.abort();
  }, [serverId]);

  return <Dialog open={Boolean(link)} onOpenChange={onOpenChange}>
    <DialogContent size="content">
      <DialogHeader><DialogTitle><Trans>{link?.name} 在本机的操作</Trans></DialogTitle></DialogHeader>
      <DialogBody>
        {audit === undefined ? <div className="flex justify-center py-6"><Spinner /></div>
          : audit.length === 0 ? <p className="py-6 text-center text-sm text-fg-3"><Trans>没有记录</Trans></p>
            : <ul className="flex flex-col gap-1.5">{audit.map((entry, index) => <li key={`${entry.at}-${index}`} className="flex items-baseline gap-2 text-xs">
              <span className="w-14 shrink-0 font-mono text-fg-3">{entry.method}</span>
              <span className={cn('min-w-0 flex-1 truncate font-mono', entry.status >= 400 ? 'text-danger' : 'text-fg-2')}>{entry.path}</span>
              {entry.origin && <span className="shrink-0 truncate text-fg-3">{entry.origin}</span>}
              <span className="shrink-0 text-fg-4">{timeAgo(entry.at)}</span>
            </li>)}</ul>}
      </DialogBody>
    </DialogContent>
  </Dialog>;
}

/** Formats one shell token safely when generating a copyable `riffet link ssh` command. */
function shellArg(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function SshLinkDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useLingui();
  const [host, setHost] = useState('');
  const [remoteCommand, setRemoteCommand] = useState('');
  const [allowIn, setAllowIn] = useState(false);
  useEffect(() => { if (!open) { setHost(''); setRemoteCommand(''); setAllowIn(false); } }, [open]);

  const target = host.trim() || 'user@devbox';
  const parts = ['riffet', 'link', 'ssh', shellArg(target)];
  if (allowIn) parts.push('--allow-in');
  if (remoteCommand.trim()) parts.push('--remote-command', shellArg(remoteCommand.trim()));
  const command = parts.join(' ');

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent size="form">
      <DialogHeader><DialogTitle><Trans>经 SSH 互联</Trans></DialogTitle></DialogHeader>
      <DialogBody className="flex flex-col gap-4">
        <Field label={t`SSH 目标`} hint={t`填写要连向的远端主机（例如 devbox），在能 SSH 到它的机器终端执行下面命令`}>
          <Input value={host} onChange={(event) => setHost(event.target.value)} placeholder="user@devbox" className="font-mono" autoFocus />
        </Field>
        <Field label={t`远端 riffet 路径（可选）`} hint={t`仅在远端非交互 shell 找不到 riffet 时填写`}>
          <Input value={remoteCommand} onChange={(event) => setRemoteCommand(event.target.value)} placeholder="/usr/local/bin/riffet" className="font-mono" />
        </Field>
        <label className="flex items-start justify-between gap-4">
          <span className="flex flex-col gap-0.5">
            <span className="text-sm font-medium text-fg"><Trans>允许远端操作发起命令的机器</Trans></span>
            <span className="text-xs text-fg-3"><Trans>例如在 Mac 上运行并开启此项后，就能在 devbox 的网页里选择 Mac 目录；远端被控制时也会波及本机</Trans></span>
          </span>
          <Switch checked={allowIn} onCheckedChange={setAllowIn} aria-label={t`允许远端操作发起命令的机器`} />
        </label>
        <Field label={t`终端命令`} hint={t`命令会默认开启「本机操作远端」；断线重连需要免交互 SSH（密钥或 ssh-agent）`}>
          <div className="flex items-center gap-1">
            <Input readOnly value={command} className="font-mono text-xs" onFocus={(event) => event.currentTarget.select()} />
            <CopyButton text={command} />
          </div>
        </Field>
      </DialogBody>
      <DialogFooter>
        <Button onClick={() => onOpenChange(false)}><Trans>完成</Trans></Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

/** The address this page was opened at, unless it only works on this machine. */
function defaultAddress(): string {
  const { hostname, origin } = window.location;
  return ['localhost', '127.0.0.1', '[::1]'].includes(hostname) ? '' : origin;
}

function isLoopbackUrl(value: string): boolean {
  try {
    const { hostname } = new URL(value.trim());
    return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname);
  } catch { return false; }
}

function InviteDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useLingui();
  const [inbound, setInbound] = useState(false);
  const [url, setUrl] = useState(defaultAddress);
  const [invite, setInvite] = useState<LinkInviteResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { if (!open) { setInvite(undefined); setError(''); setInbound(false); setUrl(defaultAddress()); } }, [open]);
  const loopbackWarning = isLoopbackUrl(url) ? t`另一台机器访问不到回环地址，请填内网/局域网 IP，或改用 SSH 互联` : undefined;
  const generate = async () => {
    setBusy(true); setError('');
    try { setInvite(await api.createLinkInvite({ inbound, url: url.trim() })); }
    catch (reason) { setError(errorMessage(reason, t`无法生成链接串`)); }
    finally { setBusy(false); }
  };
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent size="form">
      <DialogHeader><DialogTitle><Trans>生成链接串</Trans></DialogTitle></DialogHeader>
      <DialogBody className="flex flex-col gap-4">
        {!invite && <Field label={t`另一台服务器连到这里用的地址`} error={loopbackWarning}>
          <Input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="http://192.0.2.20:4337" className="font-mono" autoFocus />
        </Field>}
        {!invite && <InboundChoice inbound={inbound} onChange={setInbound} />}
        {invite && <Field label={t`链接串`} hint={t`在另一台的「设置 › 多机互联 › 粘贴链接串」填入，5 分钟内有效，只能用一次`}>
          <div className="flex items-start gap-1">
            <Textarea readOnly value={invite.link} className="min-h-24 font-mono text-xs" onFocus={(event) => event.currentTarget.select()} />
            <CopyButton text={invite.link} />
          </div>
        </Field>}
        <FeedbackNotice scope="link-invite" message={error} tone="danger" />
      </DialogBody>
      <DialogFooter>
        {invite ? <>
          {!hostInfo().local && url.trim() && !loopbackWarning && <Button variant="ghost" asChild>
            <a href={`http://127.0.0.1:4337${LINK_BROWSER_PAGES.join}#${new URLSearchParams({ invite: invite.link })}`}
              target="_blank" rel="noreferrer"><Trans>在本机打开</Trans> · 127.0.0.1:4337</a>
          </Button>}
          <Button onClick={() => onOpenChange(false)}><Trans>完成</Trans></Button>
        </>
          : <Button variant="primary" busy={busy} disabled={!url.trim()} onClick={() => void generate()}><Trans>生成链接串</Trans></Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

function JoinDialog({ open, onOpenChange, onJoined }: { open: boolean; onOpenChange: (open: boolean) => void; onJoined: () => void }) {
  const { t } = useLingui();
  const [text, setText] = useState('');
  const [inbound, setInbound] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { if (!open) { setText(''); setError(''); setInbound(false); } }, [open]);
  const join = async () => {
    setBusy(true); setError('');
    try { await api.joinLink({ link: text.trim(), inbound }); onJoined(); onOpenChange(false); }
    catch (reason) { setError(errorMessage(reason, t`无法互联`)); }
    finally { setBusy(false); }
  };
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent size="form">
      <DialogHeader><DialogTitle><Trans>粘贴链接串</Trans></DialogTitle></DialogHeader>
      <DialogBody className="flex flex-col gap-4">
        <Field label={t`链接串`}>
          <Textarea value={text} onChange={(event) => setText(event.target.value)} className="min-h-24 font-mono text-xs" placeholder="riffet-link:v1:…" autoFocus />
        </Field>
        <InboundChoice inbound={inbound} onChange={setInbound} />
        <FeedbackNotice scope="link-join" message={error} tone="danger" />
      </DialogBody>
      <DialogFooter>
        <Button variant="primary" busy={busy} disabled={!text.trim().startsWith('riffet-link:')} onClick={() => void join()}><Trans>互联</Trans></Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

function EditLinkDialog({ link, onOpenChange, onSaved }: { link?: LinkInfo; onOpenChange: (open: boolean) => void; onSaved: () => void }) {
  const { t } = useLingui();
  const [name, setName] = useState('');
  const [alias, setAlias] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!link) return;
    setName(link.name);
    setAlias(link.alias);
    setNote(link.note ?? '');
    setError('');
  }, [link]);

  const save = async () => {
    if (!link) return;
    setBusy(true); setError('');
    try {
      const change: LinkUpdateRequest = { name: name.trim(), alias: alias.trim(), note: note.trim() };
      await api.updateLink(link.serverId, change);
      onSaved();
      onOpenChange(false);
    } catch (reason) {
      setError(errorMessage(reason, t`无法保存`));
    } finally {
      setBusy(false);
    }
  };

  return <Dialog open={Boolean(link)} onOpenChange={onOpenChange}>
    <DialogContent size="form">
      <DialogHeader><DialogTitle><Trans>编辑服务器</Trans></DialogTitle></DialogHeader>
      <DialogBody className="flex flex-col gap-4">
        <Field label={t`显示名称`} hint={link?.peerName ? t`对端自报：${link.peerName}；留空恢复对端名称` : t`仅在本机生效，重连后不会被覆盖`}>
          <Input value={name} maxLength={LINK_BUDGET.nameChars} onChange={(event) => setName(event.target.value)} autoFocus />
        </Field>
        <Field label={t`短别名`} hint={t`本机唯一，用于多服务器标签与命令行寻址（小写字母、数字、. _ -）`}>
          <Input value={alias} maxLength={LINK_BUDGET.aliasChars} onChange={(event) => setAlias(event.target.value)} className="font-mono" />
        </Field>
        <Field label={t`备注`} hint={t`仅在本机显示，方便区分多台机器`}>
          <Input value={note} maxLength={LINK_BUDGET.noteChars} onChange={(event) => setNote(event.target.value)} placeholder={t`例如：iOS 构建机`} />
        </Field>
        <FeedbackNotice scope="link-edit" message={error} tone="danger" />
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={() => onOpenChange(false)}><Trans>取消</Trans></Button>
        <Button variant="primary" busy={busy} disabled={!alias.trim()} onClick={() => void save()}><Trans>保存</Trans></Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
