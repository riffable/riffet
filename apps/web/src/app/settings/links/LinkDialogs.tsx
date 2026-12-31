import { useEffect, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { LINK_BROWSER_PAGES, LINK_BUDGET, type LinkAuditEntry, type LinkInfo, type LinkInviteResult, type LinkUpdateRequest } from '@contracts';
import { IconChevronRight, IconGlobe, IconLink, IconPencilLine, IconTerminal } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { Field, Input, Spinner, Switch, Textarea } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { FeedbackNotice } from '@/components/ui/feedback-notice';
import { api } from '@/lib/api';
import { hostInfo } from '@/lib/platform';
import { cn, errorMessage, timeAgo } from '@/lib/utils';
import { InboundChoice } from '../BrowserLink';

export type AddLinkMethod = 'browser' | 'ssh' | 'invite' | 'join';

/** Unified picker for the four ways to pair a server, keeping each method's one-line rationale visible. */
export function AddServerDialog({ open, onOpenChange, onChoose }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChoose: (method: AddLinkMethod) => void;
}) {
  const { t } = useLingui();
  const local = hostInfo().local;
  const methods: Array<{ id: AddLinkMethod; icon: typeof IconGlobe; title: string; description: string }> = [
    ...(local ? [{
      id: 'browser' as const,
      icon: IconGlobe,
      title: t`经网页授权互联`,
      description: t`在浏览器打开对方地址并核对 6 位比对码`,
    }] : []),
    {
      id: 'ssh',
      icon: IconTerminal,
      title: t`经 SSH 互联`,
      description: t`无需开放端口；在能 SSH 到对方的机器上运行`,
    },
    {
      id: 'invite',
      icon: IconLink,
      title: t`生成链接串`,
      description: t`本机能被对方直接访问时使用`,
    },
    {
      id: 'join',
      icon: IconPencilLine,
      title: t`粘贴链接串`,
      description: t`对方生成链接串后，在这里粘贴`,
    },
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="form">
        <DialogHeader><DialogTitle><Trans>添加服务器</Trans></DialogTitle></DialogHeader>
        <DialogBody className="flex flex-col gap-2">
          {methods.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onChoose(item.id)}
                className="card-row flex min-h-14 items-center gap-3 rounded-container border border-line-soft bg-subtle px-3.5 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-focus"
              >
                <span className="grid size-8 shrink-0 place-items-center rounded-control bg-elevated text-fg-2 shadow-soft [&_svg]:size-4">
                  <Icon />
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-sm font-medium text-fg">{item.title}</span>
                  <span className="text-xs text-fg-3">{item.description}</span>
                </span>
                <IconChevronRight className="size-4 shrink-0 text-fg-4" />
              </button>
            );
          })}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

export function LinkAuditDialog({ link, onOpenChange }: { link?: LinkInfo; onOpenChange: (open: boolean) => void }) {
  const [audit, setAudit] = useState<LinkAuditEntry[]>();
  const serverId = link?.serverId;
  useEffect(() => {
    setAudit(undefined);
    if (!serverId) return;
    const controller = new AbortController();
    api.linkAudit(serverId, controller.signal).then(({ entries }) => setAudit(entries)).catch(() => { if (!controller.signal.aborted) setAudit([]); });
    return () => controller.abort();
  }, [serverId]);

  return (
    <Dialog open={Boolean(link)} onOpenChange={onOpenChange}>
      <DialogContent size="content">
        <DialogHeader><DialogTitle><Trans>{link?.name} 在本机的操作</Trans></DialogTitle></DialogHeader>
        <DialogBody>
          {audit === undefined ? <div className="flex justify-center py-6"><Spinner /></div>
            : audit.length === 0 ? <p className="py-6 text-center text-sm text-fg-3"><Trans>没有记录</Trans></p>
              : <ul className="flex flex-col gap-1.5">{audit.map((entry, index) => (
                <li key={`${entry.at}-${index}`} className="flex items-baseline gap-2 text-xs">
                  <span className="w-14 shrink-0 font-mono text-fg-3">{entry.method}</span>
                  <span className={cn('min-w-0 flex-1 truncate font-mono', entry.status >= 400 ? 'text-danger' : 'text-fg-2')}>{entry.path}</span>
                  {entry.origin && <span className="shrink-0 truncate text-fg-3">{entry.origin}</span>}
                  <span className="shrink-0 text-fg-4">{timeAgo(entry.at)}</span>
                </li>
              ))}</ul>}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

/** Formats one shell token safely when generating a copyable `riffet link ssh` command. */
function shellArg(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

export function SshLinkDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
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

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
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
    </Dialog>
  );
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

export function InviteDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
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
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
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
          {invite ? (
            <>
              {!hostInfo().local && url.trim() && !loopbackWarning && <Button variant="ghost" asChild>
                <a href={`http://127.0.0.1:4337${LINK_BROWSER_PAGES.join}#${new URLSearchParams({ invite: invite.link })}`}
                  target="_blank" rel="noreferrer"><Trans>在本机打开</Trans> · 127.0.0.1:4337</a>
              </Button>}
              <Button onClick={() => onOpenChange(false)}><Trans>完成</Trans></Button>
            </>
          ) : <Button variant="primary" busy={busy} disabled={!url.trim()} onClick={() => void generate()}><Trans>生成链接串</Trans></Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function JoinDialog({ open, onOpenChange, onJoined }: { open: boolean; onOpenChange: (open: boolean) => void; onJoined: () => void }) {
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
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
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
    </Dialog>
  );
}

export function EditLinkDialog({ link, onOpenChange, onSaved }: { link?: LinkInfo; onOpenChange: (open: boolean) => void; onSaved: () => void }) {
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

  return (
    <Dialog open={Boolean(link)} onOpenChange={onOpenChange}>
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
    </Dialog>
  );
}
