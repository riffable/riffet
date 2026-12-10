import { useMemo, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ChannelAccessRequest, ChannelAccountInfo, ChannelBindCandidate, ChannelChat, ChannelGrant, ChannelHealth, ChannelProviderInfo, ChannelsState } from '@contracts';
import { Button } from '@/components/ui/button';
import { IconArrowLeft, IconChevronRight, IconCopy, IconEllipsis, IconExternalLink, IconKey, IconMessagesSquare, IconRefreshCw, IconRotateCcw, IconTrash2, IconUser } from '@/components/icons';
import { Select, Switch } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { api } from '@/lib/api';
import { confirmDialog } from '@/lib/dialogs';
import { copyWithToast } from '@/lib/files';
import { formatDate } from '@/lib/i18n/format';
import { localizedText } from '@/lib/plugins';
import { SettingsGroup, SettingsLinkRow, SettingsRow } from '../SettingsLayout';
import type { AddBotMode } from './AddBotDialog';
import { RulesFields, useChatSummary } from './RulesFields';
import { BindCandidateRow, BindCodeView, BotAvatar, botName, CheckItem, providerName, providerOf, useChannelHealth } from './shared';
import { Tip } from '@/components/ui/tooltip';

const external = (href: string | undefined) => href ? { href, target: '_blank', rel: 'noreferrer' } : undefined;

/** One bot: what is left to set up, who may use it, and the chats it serves. */
export function BotDetail({ account, state, busy, run, onBack, onOpenCard, onOpenChat, onDialog }: {
  account: ChannelAccountInfo;
  state: ChannelsState;
  busy: boolean;
  run: (action: () => Promise<unknown>, fallback: string) => Promise<void>;
  onBack: () => void;
  onOpenCard: () => void;
  onOpenChat: (key: string) => void;
  onDialog: (mode: AddBotMode) => void;
}) {
  const { t, i18n } = useLingui();
  const summarize = useChatSummary();
  const { health, loading, refresh } = useChannelHealth(account);
  const [bindOpen, setBindOpen] = useState(false);
  const provider = providerOf(state, account.kind);
  const platform = providerName(provider, i18n.locale, account.kind);
  const regionLabel = account.badge || platform;
  const identities = state.identities.filter((item) => item.account === account.id);
  const chats = state.chats.filter((item) => item.account === account.id);
  const requests = state.requests.filter((item) => item.account === account.id);
  const grants = state.grants.filter((item) => item.account === account.id);
  const bindCandidates = useMemo(() => (state.bindCandidates ?? []).filter((item) => item.account === account.id), [state.bindCandidates, account.id]);
  const open = external(account.links.open);
  const consoleLink = external(account.links.console);
  const hasCardSettings = Boolean(provider?.card && Object.values(provider.card).some(Boolean));
  const hasManualFields = (provider?.fields.length ?? 0) > 0;
  const deleteNote = localizedText(provider?.hints?.deleteNote, [i18n.locale]);
  const identityLabel = account.identity ? localizedText(account.identity.label, [i18n.locale]) ?? '' : '';

  const displayName = botName(account, platform);
  const bound = identities.length > 0;

  const remove = async () => {
    if (await confirmDialog({ title: t`删除 ${displayName}？`, ...(deleteNote ? { description: deleteNote } : {}), confirmLabel: t`删除`, destructive: true })) {
      await run(async () => { await api.deleteChannelAccount(account.id); onBack(); }, t`无法删除`);
    }
  };
  const unbind = async (id: string, name: string) => {
    if (await confirmDialog({ title: t`解绑 ${name}？`, confirmLabel: t`解绑`, destructive: true })) await run(() => api.deleteChannelIdentity(id), t`无法解绑`);
  };
  const removeChat = async (chat: ChannelChat) => {
    const name = chat.name || chat.chatId;
    if (await confirmDialog({ title: t`移除 ${name}？`, description: t`这个聊天里的会话绑定一并忘记`, confirmLabel: t`移除`, destructive: true })) await run(() => api.deleteChannelChat(chat.key), t`无法移除聊天`);
  };

  return <div className="flex flex-col gap-6">
    <div className="flex flex-col gap-3">
      <Button size="sm" variant="quiet" className="-ml-2 self-start" onClick={onBack}><IconArrowLeft /><Trans>机器人</Trans></Button>
      <div className="flex items-center gap-3 max-md:flex-wrap">
        <BotAvatar account={account} size="lg" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <Tip label={displayName}><span className="truncate text-base font-semibold text-fg">{displayName}</span></Tip>
          <span className="flex items-center gap-1 text-xs text-fg-3">
            {account.identity && <>
              <span className="select-text truncate font-mono">{account.identity.value}</span>
              <Button size="icon-xs" variant="quiet" aria-label={identityLabel ? t`复制 ${identityLabel}` : t`复制`} onClick={() => void copyWithToast(account.identity!.value)}><IconCopy /></Button>
              <span>·</span>
            </>}
            <span>{regionLabel}</span>
          </span>
        </div>
        <div className="flex items-center gap-2">
          {open && <Button asChild variant="secondary"><a {...open}><Trans>在 {platform} 中打开</Trans><IconExternalLink /></a></Button>}
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button size="icon" variant="quiet" aria-label={t`更多`} disabled={busy}><IconEllipsis /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {provider?.register && <DropdownMenuItem onSelect={() => onDialog({ kind: 'reauthorize', account })}><IconRotateCcw /><Trans>重新扫码授权</Trans></DropdownMenuItem>}
              {hasManualFields && <DropdownMenuItem onSelect={() => onDialog({ kind: 'replace', account })}><IconKey /><Trans>更换凭据</Trans></DropdownMenuItem>}
              {consoleLink && <DropdownMenuItem asChild><a {...consoleLink}><IconExternalLink /><Trans>打开开发者后台</Trans></a></DropdownMenuItem>}
              {(provider?.register || hasManualFields || consoleLink) && <DropdownMenuSeparator />}
              <DropdownMenuItem variant="danger" onSelect={() => void remove()}><IconTrash2 /><Trans>删除</Trans></DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </div>

    {health && <Checklist
      account={account}
      provider={provider}
      platform={platform}
      health={health}
      bound={bound}
      candidates={bindCandidates}
      busy={busy}
      loading={loading}
      onRefresh={() => void refresh()}
      onBind={() => setBindOpen(true)}
      onDecideCandidate={(id, decision) => void run(() => api.decideChannelBindCandidate(id, { decision }), decision === 'confirm' ? t`无法绑定` : t`无法忽略`)}
      onEditConfig={hasManualFields ? () => onDialog({ kind: 'replace', account, expandAdvanced: true }) : undefined}
    />}

    {health && <OptionalScopes health={health} />}

    <SettingsGroup>
      <SettingsRow title={t`启用`}>
        <Switch aria-label={t`启用`} checked={account.enabled} disabled={busy} onCheckedChange={(enabled) => void run(() => api.updateChannelAccount(account.id, { enabled }), t`无法保存`)} />
      </SettingsRow>
    </SettingsGroup>

    <SettingsGroup title={t`默认`}>
      <RulesFields
        rules={account.rules}
        busy={busy}
        onPatch={(rules) => void run(() => api.updateChannelAccount(account.id, { rules }), t`无法保存`)}
      />
      {hasCardSettings && <SettingsLinkRow title={t`卡片`} onClick={onOpenCard} />}
    </SettingsGroup>

    {requests.length > 0 && <SettingsGroup title={t`申请`}>
      {requests.map((request) => <RequestRow key={request.id} request={request} busy={busy} onDecide={(decision, scope) => void run(() => api.decideChannelRequest(request.id, { decision, ...(scope ? { scope } : {}) }), t`无法处理申请`)} />)}
    </SettingsGroup>}

    <SettingsGroup title={t`绑定的人`} action={<Button size="xs" variant="ghost" disabled={busy} onClick={() => setBindOpen(true)}><Trans>添加</Trans></Button>}>
      {identities.length === 0 && <div className="py-3.5 text-sm text-fg-3"><Trans>还没有人</Trans></div>}
      {identities.map((identity) => {
        const name = identity.name || identity.userId;
        return <div key={identity.id} className="flex items-center gap-3 py-3.5 max-md:py-3">
          <IconUser className="size-4 shrink-0 text-fg-3" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <Tip label={name}><span className="truncate text-sm font-medium text-fg">{name}</span></Tip>
            <span className="text-xs text-fg-3">{formatDate(identity.boundAt, { year: 'numeric', month: 'numeric', day: 'numeric' })}</span>
          </div>
          <Button size="sm" variant="danger-ghost" className="max-md:min-h-11" disabled={busy} onClick={() => void unbind(identity.id, name)}><Trans>解绑</Trans></Button>
        </div>;
      })}
    </SettingsGroup>

    {grants.length > 0 && <SettingsGroup title={t`已授权的人`}>
      {grants.map((grant) => <GrantRow key={grant.id} grant={grant} chatName={grant.chatKey ? chatNameOf(state.chats, grant.chatKey) : undefined} busy={busy} onRemove={() => void run(() => api.deleteChannelGrant(grant.id), t`无法移除`)} />)}
    </SettingsGroup>}

    {chats.length > 0 && <SettingsGroup title={t`聊天`}>
      {chats.map((chat) => {
        const Icon = chat.chatType === 'group' ? IconMessagesSquare : IconUser;
        const name = chat.name || chat.chatId;
        const summary = summarize(chat);
        return <div key={chat.key} className="card-row -mx-4 flex items-center pr-2 max-md:-mx-3 max-md:pr-1">
          <button type="button" data-tile-open onClick={() => onOpenChat(chat.key)} className="flex min-h-12 min-w-0 flex-1 items-center gap-3 px-4 py-2.5 text-left outline-none max-md:px-3">
            <Icon className="size-4 shrink-0 text-fg-3" />
            <span className="min-w-0 flex-1 truncate text-sm text-fg">{name}</span>
            {summary && <span className="min-w-0 max-w-[50%] shrink truncate text-xs text-fg-3">{summary}</span>}
            <IconChevronRight className="size-4 shrink-0 text-fg-4" />
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button size="icon-sm" variant="quiet" aria-label={t`更多`} disabled={busy}><IconEllipsis /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem variant="danger" onSelect={() => void removeChat(chat)}><IconTrash2 /><Trans>移除</Trans></DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>;
      })}
    </SettingsGroup>}

    <SettingsGroup title={t`命令`} note={<Trans>其他以 / 开头的消息原样发给会话</Trans>}>
      {[
        ['/new', t`开始新会话`],
        ['/stop', t`停止进行中的回合`],
        ['/model', t`切换模型、推理强度、上下文窗口和速度`],
        ['/status', t`查看项目、会话和模型`],
        [t`/bind <码>`, t`用这里生成的绑定码绑定账号，只在私聊`],
        ['/help', t`在聊天里列出这些命令`],
      ].map(([usage, description]) => <div key={usage} className="flex items-baseline gap-4 py-2.5 max-md:flex-col max-md:gap-0.5">
        <code className="w-32 shrink-0 font-mono text-xs text-fg">{usage}</code>
        <span className="min-w-0 text-sm text-fg-2">{description}</span>
      </div>)}
    </SettingsGroup>

    <Dialog open={bindOpen} onOpenChange={setBindOpen}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader><DialogTitle><Trans>绑定的人</Trans></DialogTitle></DialogHeader>
        <DialogBody className="pb-5">{bindOpen && <BindCodeView accountId={account.id} platformName={platform} openUrl={account.links.open} />}</DialogBody>
      </DialogContent>
    </Dialog>
  </div>;
}

/** Scopes the bot works without; shown only while one is missing, never counted as pending. */
function OptionalScopes({ health }: { health: ChannelHealth }) {
  const { t, i18n } = useLingui();
  const missing = (health.optionalScopes ?? []).filter((item) => !item.granted);
  if (!missing.length) return null;
  const grant = external(health.optionalGrantUrl);
  return <SettingsGroup title={t`可选权限`} action={grant && <Button asChild size="xs" variant="ghost"><a {...grant}><Trans>去申请</Trans><IconExternalLink /></a></Button>}>
    {missing.map((item) => <CheckItem
      key={item.scope}
      state="todo"
      title={localizedText(item.title, [i18n.locale]) ?? item.scope}
      detail={item.title ? <span className="select-text font-mono">{item.scope}</span> : undefined}
    />)}
  </SettingsGroup>;
}

const chatNameOf = (chats: ChannelChat[], key: string) => {
  const chat = chats.find((item) => item.key === key);
  return chat ? chat.name || chat.chatId : undefined;
};

/** Someone who asked to use the bot: who, where, what they sent, and the three answers. */
function RequestRow({ request, busy, onDecide }: { request: ChannelAccessRequest; busy: boolean; onDecide: (decision: 'approve' | 'deny', scope?: 'chat' | 'account') => void }) {
  const name = request.name || request.userId;
  return <div className="flex items-center gap-3 py-3.5 max-md:flex-col max-md:items-stretch max-md:py-3">
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="truncate text-sm font-medium text-fg">{name}</span>
        {request.chatName && <span className="truncate text-xs text-fg-3">{request.chatName}</span>}
      </span>
      <Tip label={request.preview}><span className="truncate text-xs text-fg-3">{request.preview}</span></Tip>
    </div>
    <div className="flex shrink-0 items-center gap-2 max-md:flex-wrap">
      <Button size="sm" variant="secondary" disabled={busy} onClick={() => onDecide('approve', 'chat')}><Trans>批准（这个聊天）</Trans></Button>
      <Button size="sm" variant="secondary" disabled={busy} onClick={() => onDecide('approve', 'account')}><Trans>批准（所有聊天）</Trans></Button>
      <Button size="sm" variant="danger-ghost" disabled={busy} onClick={() => onDecide('deny')}><Trans>拒绝</Trans></Button>
    </div>
  </div>;
}

function GrantRow({ grant, chatName, busy, onRemove }: { grant: ChannelGrant; chatName?: string; busy: boolean; onRemove: () => void }) {
  const name = grant.name || grant.userId;
  return <div className="flex items-center gap-3 py-3.5 max-md:py-3">
    <IconUser className="size-4 shrink-0 text-fg-3" />
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <Tip label={name}><span className="truncate text-sm font-medium text-fg">{name}</span></Tip>
      <span className="truncate text-xs text-fg-3">{grant.scope === 'account' ? <Trans>所有聊天</Trans> : chatName ?? grant.chatKey}</span>
    </div>
    <Button size="sm" variant="danger-ghost" className="max-md:min-h-11" disabled={busy} onClick={onRemove}><Trans>移除</Trans></Button>
  </div>;
}

/** The server's live self-check; hidden once everything passes. */
function Checklist({ account, provider, platform, health, bound, candidates, busy, loading, onRefresh, onBind, onDecideCandidate, onEditConfig }: {
  account: ChannelAccountInfo;
  provider?: ChannelProviderInfo;
  platform: string;
  health: ChannelHealth;
  bound: boolean;
  candidates: ChannelBindCandidate[];
  busy: boolean;
  loading: boolean;
  onRefresh: () => void;
  onBind: () => void;
  onDecideCandidate: (id: string, decision: 'confirm' | 'dismiss') => void;
  onEditConfig?: () => void;
}) {
  const { t, i18n } = useLingui();
  const missing = health.missingScopes ?? [];
  const lastEventAt = health.lastEventAt ?? account.status.lastEventAt;
  const grant = external(health.grantUrl);
  const consoleLink = external(account.links.console);
  const manualStepText = localizedText(provider?.hints?.manualSetupStep, [i18n.locale]);
  const connection = account.status.state;
  const connectionState = health.connected ? 'ok' : connection === 'connecting' ? 'busy' : account.enabled ? 'bad' : 'todo';
  if (health.connected && health.activated !== false && missing.length === 0 && bound && lastEventAt && !health.needsLongConnection) return null;
  return <SettingsGroup title={t`待完成`} action={<Button size="icon-xs" variant="quiet" aria-label={t`重新检查`} onClick={onRefresh} busy={loading}><IconRefreshCw /></Button>}>
    <CheckItem
      state={connectionState}
      title={<Trans>连接 {platform}</Trans>}
      detail={connectionState === 'bad' ? account.status.error : undefined}
      action={connectionState === 'bad' && onEditConfig && <Button size="sm" onClick={onEditConfig}><Trans>修改配置</Trans></Button>}
    />
    {health.activated !== undefined && <CheckItem state={health.activated ? 'ok' : 'bad'} title={<Trans>启用机器人</Trans>} />}
    {health.missingScopes !== undefined && <CheckItem
      state={missing.length ? 'bad' : 'ok'}
      title={<Trans>开通权限</Trans>}
      detail={missing.length ? <span className="select-text font-mono">{missing.join(' ')}</span> : undefined}
      action={missing.length > 0 && grant && <Button asChild size="sm"><a {...grant}><Trans>去申请</Trans><IconExternalLink /></a></Button>}
    />}
    {health.needsLongConnection && manualStepText && <CheckItem state="todo" title={manualStepText} action={consoleLink && <Button asChild size="sm"><a {...consoleLink}><Trans>打开开发者后台</Trans><IconExternalLink /></a></Button>} />}
    <div className="flex flex-col">
      <CheckItem
        state={bound ? 'ok' : 'todo'}
        title={<Trans>绑定你的 {platform} 账号</Trans>}
        detail={bound || candidates.length > 0 ? undefined : t`私聊机器人发一条消息即可在此确认，或使用绑定码`}
        action={!bound && <Button size="sm" variant={candidates.length > 0 ? 'ghost' : 'secondary'} onClick={onBind}><Trans>生成绑定码</Trans></Button>}
      />
      {!bound && candidates.length > 0 && <div className="mb-3 ml-7 flex flex-col rounded-control bg-muted px-3 max-md:ml-0 [&>*+*]:edge-t">
        {candidates.map((candidate) => (
          <BindCandidateRow
            key={candidate.id}
            candidate={candidate}
            busy={busy}
            onDecide={(decision) => onDecideCandidate(candidate.id, decision)}
          />
        ))}
      </div>}
    </div>
    <CheckItem state={lastEventAt ? 'ok' : 'todo'} title={<Trans>收到第一条消息</Trans>} detail={lastEventAt ? undefined : t`在 ${platform} 私聊机器人发一条消息`} />
  </SettingsGroup>;
}
