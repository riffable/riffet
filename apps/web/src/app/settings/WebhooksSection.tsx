import { useEffect, useState } from 'react';
import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { WebhookDelivery, WebhookEndpoint, WebhookEndpointInput, WebhookEndpointSecret, WebhookVerification } from '@contracts';
import { IconChevronRight, IconCircleAlert, IconEllipsis, IconHistory, IconKey, IconPencilLine, IconPlus, IconRefreshCw, IconTrash2, IconWebhook } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { CopyButton } from '@/components/ui/copy-button';
import { EmptyState, Field, Input, Spinner, StatusDot } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { FeedbackNotice } from '@/components/ui/feedback-notice';
import { RadioGroup } from '@/components/ui/radio-group';
import { SecretInput } from '@/components/ui/secret-input';
import { api } from '@/lib/api';
import { confirmDialog } from '@/lib/dialogs';
import { isLoopbackHost } from '@/lib/platform';
import { cn, errorMessage, timeAgo } from '@/lib/utils';
import { SettingsGroup, SettingsRow } from './SettingsLayout';

/** The address a sender posts to: this page's origin, which a sender elsewhere may not reach. */
const addressOf = (endpoint: WebhookEndpoint) => `${window.location.origin}${endpoint.path}`;
const loopbackPage = () => isLoopbackHost(window.location.hostname);

function useDeliveryLabel() {
  const { t } = useLingui();
  return (delivery: WebhookDelivery): string => {
    switch (delivery.status) {
      case 'accepted': return delivery.delegations ? plural(delivery.delegations, { other: '交给了 # 项委托' }) : t`没有委托接收`;
      case 'duplicate': return t`重复投递`;
      case 'filtered': return t`已忽略`;
      case 'unauthorized': return t`校验未通过`;
      case 'rate-limited': return t`超出频率上限`;
      case 'invalid': return t`不是 JSON`;
    }
  };
}

/** Webhook: addresses other services post to; each accepted delivery starts the delegations naming it (docs/WEBHOOKS.md). */
export function WebhooksSection() {
  const { t } = useLingui();
  const [endpoints, setEndpoints] = useState<WebhookEndpoint[]>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [editing, setEditing] = useState<WebhookEndpoint | 'new'>();
  const [secret, setSecret] = useState<WebhookEndpointSecret>();
  const [auditing, setAuditing] = useState<WebhookEndpoint>();
  const [busy, setBusy] = useState<string>();
  const refresh = () => setRevision((value) => value + 1);

  useEffect(() => {
    const controller = new AbortController();
    api.webhooks(controller.signal)
      .then(({ endpoints: list }) => { setEndpoints(list); setError(''); })
      .catch((reason) => { if (!controller.signal.aborted) setError(errorMessage(reason, t`无法读取 Webhook`)); });
    return () => controller.abort();
  }, [revision]);

  const run = async (id: string, action: () => Promise<unknown>, failure: string) => {
    setBusy(id); setError('');
    try { await action(); } catch (reason) { setError(errorMessage(reason, failure)); } finally { setBusy(undefined); refresh(); }
  };
  const remove = async (endpoint: WebhookEndpoint) => {
    if (!await confirmDialog({ title: t`删除 ${endpoint.name}？`, description: t`发到这个地址的投递会被拒绝，接收它的委托不再触发`, confirmLabel: t`删除`, destructive: true })) return;
    await run(endpoint.id, () => api.deleteWebhook(endpoint.id), t`无法删除`);
  };
  const rotate = async (endpoint: WebhookEndpoint) => {
    if (!await confirmDialog({ title: t`更换 ${endpoint.name} 的密钥？`, description: t`旧密钥立即失效，发送方要改用新密钥`, confirmLabel: t`更换` })) return;
    await run(endpoint.id, async () => setSecret(await api.rotateWebhookSecret(endpoint.id)), t`无法更换密钥`);
  };

  if (!endpoints) return error
    ? <EmptyState icon={<IconCircleAlert />} title={t`无法读取 Webhook`} description={error}>
      <Button size="sm" onClick={refresh}><IconRefreshCw /><Trans>重试</Trans></Button>
    </EmptyState>
    : <div className="flex justify-center p-5"><Spinner /></div>;

  return <div className="flex flex-col gap-6">
    <FeedbackNotice scope="webhooks" message={error} tone="danger" />
    {endpoints.length === 0
      ? <EmptyState icon={<IconWebhook />} title={t`还没有 Webhook`} description={t`建好后，让团队成员建一项委托来接收它的投递`}>
        <Button size="sm" onClick={() => setEditing('new')}><IconPlus /><Trans>新建 Webhook</Trans></Button>
      </EmptyState>
      : <>
        {endpoints.map((endpoint) => <EndpointGroup key={endpoint.id} endpoint={endpoint} busy={busy === endpoint.id}
          onEdit={() => setEditing(endpoint)} onAudit={() => setAuditing(endpoint)}
          onRotate={() => void rotate(endpoint)} onRemove={() => void remove(endpoint)} />)}
        <div><Button size="sm" onClick={() => setEditing('new')}><IconPlus /><Trans>新建 Webhook</Trans></Button></div>
      </>}
    <EndpointDialog endpoint={editing} onOpenChange={(open) => { if (!open) setEditing(undefined); }}
      onSaved={(saved) => { setEditing(undefined); if (saved) setSecret(saved); refresh(); }} />
    <SecretDialog created={secret} onOpenChange={(open) => { if (!open) setSecret(undefined); }} />
    <DeliveriesDialog endpoint={auditing} onOpenChange={(open) => { if (!open) setAuditing(undefined); }} />
  </div>;
}

function EndpointGroup({ endpoint, busy, onEdit, onAudit, onRotate, onRemove }: { endpoint: WebhookEndpoint; busy: boolean; onEdit: () => void; onAudit: () => void; onRotate: () => void; onRemove: () => void }) {
  const { t } = useLingui();
  const deliveryLabel = useDeliveryLabel();
  const last = endpoint.lastDelivery;
  const actions = <DropdownMenu>
    <DropdownMenuTrigger asChild><Button size="icon-sm" variant="quiet" disabled={busy} aria-label={t`更多操作`}><IconEllipsis /></Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      <DropdownMenuItem onSelect={onEdit}><IconPencilLine /><Trans>编辑</Trans></DropdownMenuItem>
      <DropdownMenuItem onSelect={onAudit}><IconHistory /><Trans>投递记录</Trans></DropdownMenuItem>
      <DropdownMenuItem onSelect={onRotate}><IconKey /><Trans>更换密钥</Trans></DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem variant="danger" onSelect={onRemove}><IconTrash2 /><Trans>删除</Trans></DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>;
  return <SettingsGroup title={endpoint.name} action={actions}>
    <SettingsRow title={t`地址`}>
      <div className="flex min-w-0 items-center gap-1">
        <span className="truncate font-mono text-xs text-fg-2">{addressOf(endpoint)}</span>
        <CopyButton text={addressOf(endpoint)} />
      </div>
    </SettingsRow>
    <SettingsRow title={endpoint.verification === 'token' ? t`令牌` : t`签名密钥`}>
      <SecretInput value="" onChange={() => undefined} readOnly set hint={endpoint.secretHint} className="w-56"
        reveal={async () => (await api.revealSecret({ kind: 'webhook', endpointId: endpoint.id })).value} />
    </SettingsRow>
    <SettingsRow title={t`事件`}>
      <span className="truncate text-sm text-fg-2">{endpoint.events.length ? endpoint.events.join(', ') : t`全部`}</span>
    </SettingsRow>
    <SettingsRow title={t`最近投递`}>
      {last
        ? <span className="flex items-center gap-1.5 text-sm text-fg-2"><StatusDot tone={last.status === 'accepted' ? 'success' : last.status === 'unauthorized' || last.status === 'invalid' ? 'danger' : 'idle'} />{deliveryLabel(last)} · {timeAgo(last.at)}</span>
        : <span className="text-sm text-fg-3"><Trans>还没有投递</Trans></span>}
    </SettingsRow>
  </SettingsGroup>;
}

function EndpointDialog({ endpoint, onOpenChange, onSaved }: { endpoint?: WebhookEndpoint | 'new'; onOpenChange: (open: boolean) => void; onSaved: (created?: WebhookEndpointSecret) => void }) {
  const { t } = useLingui();
  const existing = endpoint && endpoint !== 'new' ? endpoint : undefined;
  const [name, setName] = useState('');
  const [verification, setVerification] = useState<WebhookVerification>('hmac-sha256');
  const [events, setEvents] = useState('');
  const [headers, setHeaders] = useState({ signatureHeader: '', deliveryHeader: '', eventHeader: '' });
  const [headersOpen, setHeadersOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!endpoint) return;
    setName(existing?.name ?? '');
    setVerification(existing?.verification ?? 'hmac-sha256');
    setEvents(existing?.events.join(', ') ?? '');
    setHeaders({ signatureHeader: existing?.signatureHeader ?? '', deliveryHeader: existing?.deliveryHeader ?? '', eventHeader: existing?.eventHeader ?? '' });
    setHeadersOpen(false); setError(''); setBusy(false);
  }, [endpoint]);

  const save = async () => {
    const body: WebhookEndpointInput = {
      name: name.trim(), verification,
      events: events.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean),
      ...Object.fromEntries(Object.entries(headers).filter(([, value]) => value.trim()).map(([key, value]) => [key, value.trim()])),
    };
    setBusy(true); setError('');
    try {
      if (existing) { await api.updateWebhook(existing.id, body); onSaved(); }
      else onSaved(await api.createWebhook(body));
    } catch (reason) { setError(errorMessage(reason, t`无法保存`)); }
    finally { setBusy(false); }
  };

  return <Dialog open={Boolean(endpoint)} onOpenChange={onOpenChange}>
    <DialogContent size="form">
      <DialogHeader><DialogTitle>{existing ? existing.name : <Trans>新建 Webhook</Trans>}</DialogTitle></DialogHeader>
      <DialogBody className="flex flex-col gap-4">
        <FeedbackNotice scope="webhook-dialog" message={error} tone="danger" />
        <Field label={t`名称`}>
          <Input value={name} maxLength={80} onChange={(event) => setName(event.target.value)} placeholder="GitHub · riffet" autoFocus />
        </Field>
        <Field label={t`校验`}>
          <RadioGroup ariaLabel={t`校验`} value={verification} onValueChange={setVerification} options={[
            { value: 'hmac-sha256', label: t`HMAC-SHA256 签名`, description: 'GitHub, Gitea' },
            { value: 'token', label: t`Bearer 令牌` },
          ]} />
        </Field>
        <Field label={t`事件`} hint={t`留空时接收全部事件`}>
          <Input value={events} onChange={(event) => setEvents(event.target.value)} placeholder="pull_request, check_suite" className="font-mono" />
        </Field>
        <section className="flex flex-col">
          <button type="button" aria-expanded={headersOpen} onClick={() => setHeadersOpen((open) => !open)}
            className="-mx-1 flex h-7 items-center gap-1 self-start rounded-md px-1 text-xs font-medium text-fg-3 outline-none hover:text-fg-2 focus-visible:ring-2 focus-visible:ring-focus">
            <IconChevronRight className={cn('size-3.5 transition-transform', headersOpen && 'rotate-90')} /><Trans>请求头</Trans>
          </button>
          <Collapse open={headersOpen}>
            <div className="flex flex-col gap-4 pt-2">
              {verification === 'hmac-sha256' && <Field label={t`签名`}>
                <Input value={headers.signatureHeader} onChange={(event) => setHeaders({ ...headers, signatureHeader: event.target.value })} placeholder="x-hub-signature-256" className="font-mono" />
              </Field>}
              <Field label={t`投递 ID`}>
                <Input value={headers.deliveryHeader} onChange={(event) => setHeaders({ ...headers, deliveryHeader: event.target.value })} placeholder="x-github-delivery" className="font-mono" />
              </Field>
              <Field label={t`事件名`}>
                <Input value={headers.eventHeader} onChange={(event) => setHeaders({ ...headers, eventHeader: event.target.value })} placeholder="x-github-event" className="font-mono" />
              </Field>
            </div>
          </Collapse>
        </section>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={() => onOpenChange(false)}><Trans>取消</Trans></Button>
        <Button variant="primary" disabled={busy || !name.trim()} onClick={() => void save()}>{existing ? <Trans>保存</Trans> : <Trans>新建</Trans>}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

/** The address and the full secret right after creating or rotating; later the secret is read from the endpoint's row. */
function SecretDialog({ created, onOpenChange }: { created?: WebhookEndpointSecret; onOpenChange: (open: boolean) => void }) {
  const { t } = useLingui();
  const address = created ? addressOf(created.endpoint) : '';
  return <Dialog open={Boolean(created)} onOpenChange={onOpenChange}>
    <DialogContent size="form">
      <DialogHeader><DialogTitle>{created?.endpoint.name}</DialogTitle></DialogHeader>
      <DialogBody className="flex flex-col gap-4">
        <Field label={t`地址`} hint={loopbackPage() ? t`这是本机地址；发送方要用它能访问到的地址` : undefined}>
          <div className="flex items-center gap-1">
            <Input readOnly value={address} className="font-mono text-xs" onFocus={(event) => event.currentTarget.select()} />
            <CopyButton text={address} />
          </div>
        </Field>
        <Field label={created?.endpoint.verification === 'token' ? t`令牌` : t`签名密钥`}>
          <div className="flex items-center gap-1">
            <Input readOnly value={created?.secret ?? ''} className="font-mono text-xs" onFocus={(event) => event.currentTarget.select()} />
            <CopyButton text={created?.secret ?? ''} />
          </div>
        </Field>
      </DialogBody>
      <DialogFooter><Button onClick={() => onOpenChange(false)}><Trans>完成</Trans></Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}

function DeliveriesDialog({ endpoint, onOpenChange }: { endpoint?: WebhookEndpoint; onOpenChange: (open: boolean) => void }) {
  const deliveryLabel = useDeliveryLabel();
  const [deliveries, setDeliveries] = useState<WebhookDelivery[]>();
  const id = endpoint?.id;
  useEffect(() => {
    setDeliveries(undefined);
    if (!id) return;
    const controller = new AbortController();
    api.webhookDeliveries(id, controller.signal).then(({ deliveries: list }) => setDeliveries(list)).catch(() => { if (!controller.signal.aborted) setDeliveries([]); });
    return () => controller.abort();
  }, [id]);

  return <Dialog open={Boolean(endpoint)} onOpenChange={onOpenChange}>
    <DialogContent size="content">
      <DialogHeader><DialogTitle><Trans>{endpoint?.name} 的投递记录</Trans></DialogTitle></DialogHeader>
      <DialogBody>
        {deliveries === undefined ? <div className="flex justify-center py-6"><Spinner /></div>
          : deliveries.length === 0 ? <p className="py-6 text-center text-sm text-fg-3"><Trans>没有记录</Trans></p>
            : <ul className="flex flex-col gap-1.5">{deliveries.map((delivery, index) => <li key={`${delivery.at}-${index}`} className="flex items-baseline gap-2 text-xs">
              <span className={cn('w-32 shrink-0 truncate', delivery.status === 'unauthorized' || delivery.status === 'invalid' ? 'text-danger' : 'text-fg-2')}>{deliveryLabel(delivery)}</span>
              <span className="w-28 shrink-0 truncate font-mono text-fg-2">{delivery.event ?? ''}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-fg-4">{delivery.key ?? ''}</span>
              <span className="shrink-0 text-fg-4">{timeAgo(delivery.at)}</span>
            </li>)}</ul>}
      </DialogBody>
    </DialogContent>
  </Dialog>;
}
