import { useEffect, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { LINK_BROWSER_PAGES, LINK_BUDGET, type BrowserLinkAuthorization, type BrowserLinkChallengeResult } from '@contracts';
import { Button } from '@/components/ui/button';
import { Field, Input, Spinner, Switch } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { FeedbackNotice } from '@/components/ui/feedback-notice';
import { Notice } from '@/components/ui/notice';
import { api } from '@/lib/api';
import { HttpError } from '@/lib/errors';
import { hostInfo } from '@/lib/platform';
import { errorMessage } from '@/lib/utils';

const linksSettings = '/settings/links';

export function InboundChoice({ inbound, onChange, disabled }: { inbound: boolean; onChange: (value: boolean) => void; disabled?: boolean }) {
  const { t } = useLingui();
  return <label className="flex items-start justify-between gap-4">
    <span className="flex flex-col gap-0.5">
      <span className="text-sm font-medium text-fg"><Trans>允许对方操作本机</Trans></span>
      <span className="text-xs text-fg-3"><Trans>可浏览本机目录并新建会话；对方被他人控制时也会波及本机</Trans></span>
    </span>
    <Switch checked={inbound} onCheckedChange={onChange} disabled={disabled} aria-label={t`允许对方操作本机`} />
  </label>;
}

export function BrowserLinkDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useLingui();
  const [address, setAddress] = useState('');
  const [inbound, setInbound] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) { setAddress(''); setInbound(false); setError(''); }
  }, [open]);
  const start = async () => {
    if (busy || !address.trim()) return;
    setBusy(true);
    setError('');
    try {
      const { url } = await api.browserLinkStart({ peerOrigin: address.trim(), inbound });
      window.location.assign(url);
    } catch (reason) {
      setError(errorMessage(reason, t`无法发起网页授权`));
      setBusy(false);
    }
  };
  return <Dialog open={open} onOpenChange={(value) => { if (!busy) onOpenChange(value); }}>
    <DialogContent size="form">
      <DialogHeader><DialogTitle><Trans>经网页授权互联</Trans></DialogTitle></DialogHeader>
      <DialogBody className="flex flex-col gap-4">
        <Field label={t`对方服务器地址`} hint={t`需要加密连接。明文 HTTP 可改用 SSH 或链接串。`}>
          <Input value={address} onChange={(event) => setAddress(event.target.value)} placeholder="https://riffet.example.org"
            onKeyDown={(event) => { if (event.key === 'Enter') void start(); }} disabled={busy} autoFocus />
        </Field>
        <InboundChoice inbound={inbound} onChange={setInbound} disabled={busy} />
        <FeedbackNotice scope="link-browser-start" message={error} tone="danger" />
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}><Trans>取消</Trans></Button>
        <Button variant="primary" busy={busy} disabled={!address.trim()} onClick={() => void start()}><Trans>前往授权</Trans></Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

export function BrowserLinkPage() {
  return window.location.pathname === LINK_BROWSER_PAGES.join ? <IncomingLinkPage /> : <BrowserAuthorizationPage />;
}

function BrowserAuthorizationPage() {
  const { t } = useLingui();
  const [fragment] = useState(() => new URLSearchParams(window.location.hash.slice(1)));
  const path = window.location.pathname;
  const isAuthorize = path === LINK_BROWSER_PAGES.authorize;
  const isComplete = path === LINK_BROWSER_PAGES.complete;
  const state = fragment.get('state') ?? '';
  const authorization: BrowserLinkAuthorization = {
    state,
    returnOrigin: fragment.get('returnOrigin') ?? '',
    sourceFingerprint: fragment.get('sourceFingerprint') ?? '',
  };
  const sourceName = (fragment.get('sourceName') ?? '').slice(0, LINK_BUDGET.nameChars);
  const [inbound, setInbound] = useState(false);
  const [code, setCode] = useState('');
  const [result, setResult] = useState<BrowserLinkChallengeResult>();
  const [failure, setFailure] = useState<unknown>();
  const [submitting, setSubmitting] = useState(false);
  const attempt = useRef<Promise<BrowserLinkChallengeResult | void> | undefined>(undefined);

  useEffect(() => {
    // In the authenticated page the fragment lives only in this flow. Keep the same promise across
    // StrictMode's effect replay since finish consumes its request on receipt.
    window.history.replaceState(window.history.state, '', path);
    let active = true;
    attempt.current ??= isComplete
      ? api.browserLinkFinish({ state, invite: fragment.get('invite') ?? '' }).then(() => undefined)
      : api.browserLinkChallenge(isAuthorize
        ? { kind: 'authorize', ...authorization }
        : { kind: 'compare', state, peerOrigin: fragment.get('peerOrigin') ?? '', peerFingerprint: fragment.get('peerFingerprint') ?? '' });
    void attempt.current.then((value) => {
      if (!active) return;
      if (isComplete) window.location.replace(linksSettings);
      else if (value) setResult(value);
    }, (reason) => { if (active) setFailure(reason); });
    return () => { active = false; };
  }, []);

  const approve = async () => {
    if (submitting || !result || code.length !== 6) return;
    setSubmitting(true);
    setFailure(undefined);
    try {
      const { url } = await api.browserLinkApprove({ ...authorization, verificationCode: code, inbound });
      window.location.replace(url);
    } catch (reason) {
      setFailure(reason);
      setSubmitting(false);
    }
  };
  const title = isAuthorize
    ? (sourceName ? t`与 ${sourceName} 建立互联` : t`建立互联`)
    : isComplete ? t`完成互联` : t`比对码`;
  const error = failure ? (
    failure instanceof HttpError && failure.status === 404 ? t`此服务器版本不支持网页授权，可使用 SSH 或链接串`
      : failure instanceof HttpError && failure.code === 'LINK_EXPIRED' ? t`请返回本机的多机互联设置，重新发起授权`
      : failure instanceof HttpError && failure.code === 'LINK_INSECURE_TRANSPORT' ? t`网页授权需要加密连接，可使用 HTTPS、SSH 或链接串`
      : errorMessage(failure, t`无法完成网页授权`)
  ) : '';
  return <section className="flex w-full max-w-md flex-col gap-4">
    <h1 className="text-xl font-semibold text-fg">{title}</h1>
    {result && 'verificationCode' in result && <>
      <p className="break-all font-mono text-sm text-fg-3">{fragment.get('peerOrigin')}</p>
      <p className="font-mono text-xl tabular-nums text-fg">{result.verificationCode}</p>
    </>}
    {result && 'compareUrl' in result && <form className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void approve(); }}>
      <div>
        <Button variant="secondary" asChild>
          <a href={result.compareUrl} target="_blank" rel="noreferrer"><Trans>查看发起端比对码</Trans></a>
        </Button>
      </div>
      <Field label={t`发起端比对码`}>
        <Input inputMode="numeric" autoComplete="off" className="font-mono" value={code}
          onChange={(event) => setCode(event.target.value.replace(/[^0-9]/g, '').slice(0, 6))} disabled={submitting} />
      </Field>
      <InboundChoice inbound={inbound} onChange={setInbound} disabled={submitting} />
      {error && <Notice tone="danger">{error}</Notice>}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" asChild><a href={linksSettings}><Trans>取消</Trans></a></Button>
        <Button type="submit" variant="primary" busy={submitting} disabled={code.length !== 6}><Trans>授权互联</Trans></Button>
      </div>
    </form>}
    {!result && error && <>
      <Notice tone="danger">{error}</Notice>
      <div><Button asChild><a href={linksSettings}><Trans>打开多机互联设置</Trans></a></Button></div>
    </>}
    {!result && !error && <Spinner />}
  </section>;
}

function incomingPeer(invite: string): { name: string; url: string } | undefined {
  const prefix = 'riffet-link:v1:';
  if (!invite.startsWith(prefix) || invite.length > LINK_BUDGET.controlBytes) return;
  try {
    const bytes = Uint8Array.from(atob(invite.slice(prefix.length).replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
    const { name, url } = JSON.parse(new TextDecoder().decode(bytes)) as { name?: unknown; url?: unknown };
    if (typeof name !== 'string' || typeof url !== 'string') return;
    const address = new URL(url);
    if (address.protocol !== 'http:' && address.protocol !== 'https:') return;
    return { name: name.slice(0, LINK_BUDGET.nameChars), url: address.origin };
  } catch { /* the page reports invalid invitations */ }
}

function IncomingLinkPage() {
  const { t } = useLingui();
  const [invite] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get('invite') ?? '');
  const peer = hostInfo().local ? incomingPeer(invite) : undefined;
  const [inbound, setInbound] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { window.history.replaceState(window.history.state, '', LINK_BROWSER_PAGES.join); }, []);
  const join = async () => {
    if (!peer || busy) return;
    setBusy(true);
    setError('');
    try {
      await api.joinLink({ link: invite, inbound });
      window.location.replace(linksSettings);
    } catch (reason) {
      setError(errorMessage(reason, t`无法互联`));
      setBusy(false);
    }
  };
  return <section className="flex w-full max-w-md flex-col gap-4">
    <h1 className="text-xl font-semibold text-fg">{peer ? t`与 ${peer.name} 建立互联` : t`建立互联`}</h1>
    {peer ? <>
      <p className="break-all font-mono text-sm text-fg-3">{peer.url}</p>
      <InboundChoice inbound={inbound} onChange={setInbound} disabled={busy} />
    </> : <Notice tone="danger"><Trans>请在本机打开有效的互联邀请</Trans></Notice>}
    {error && <Notice tone="danger">{error}</Notice>}
    <div className="flex justify-end gap-2">
      <Button variant="ghost" asChild><a href={linksSettings}><Trans>取消</Trans></a></Button>
      {peer && <Button variant="primary" busy={busy} onClick={() => void join()}><Trans>互联</Trans></Button>}
    </div>
  </section>;
}
