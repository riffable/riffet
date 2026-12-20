import { t } from '@lingui/core/macro';
import {
  IconPaperclip,
  IconShieldCheck,
} from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import type { MailMessage } from '@contracts';
import { buildHtmlFrameDoc } from './mailUtils';

interface MailMessageArticleProps {
  msg: MailMessage;
  preferPlain: boolean;
  accountId: string;
  onReceipt: (msg: MailMessage, action: 'send' | 'decline') => void;
}

export function MailMessageArticle({ msg, preferPlain, accountId, onReceipt }: MailMessageArticleProps) {
  return (
    <article key={msg.id} className="flex flex-col gap-3 rounded-card border border-line bg-bg p-4">
      {msg.risk && (
        <Notice tone={msg.risk === 'danger' ? 'danger' : 'warning'}>
          <div className="flex items-center gap-2 text-xs">
            <IconShieldCheck className="size-4 shrink-0" />
            <span>{msg.riskMessage ?? t`此邮件存在安全风险，请核实发件人身份。`}</span>
          </div>
        </Notice>
      )}
      {msg.readReceiptRequested && (
        <Notice tone="accent">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>{t`发件人请求发送已读回执`}</span>
            <div className="flex items-center gap-2">
              <Button variant="secondary" size="xs" onClick={() => void onReceipt(msg, 'send')}>{t`发送回执`}</Button>
              <Button variant="ghost" size="xs" onClick={() => void onReceipt(msg, 'decline')}>{t`忽略`}</Button>
            </div>
          </div>
        </Notice>
      )}
      <header className="flex flex-wrap items-start justify-between gap-2 border-b border-line pb-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-sm font-medium text-fg">{msg.from.name || msg.from.email}</span>
            <span className="font-mono text-xs text-fg-3">&lt;{msg.from.email}&gt;</span>
          </div>
          <div className="mt-1 truncate text-xs text-fg-3">
            {t`收件人：${msg.to.map((p) => p.email).join(', ')}`}
          </div>
          {msg.cc?.length ? (
            <div className="truncate text-xs text-fg-4">
              {t`抄送：${msg.cc.map((p) => p.email).join(', ')}`}
            </div>
          ) : null}
        </div>
        <time className="shrink-0 text-xs tabular-nums text-fg-4">{new Date(msg.date).toLocaleString()}</time>
      </header>

      {!preferPlain && msg.bodyHtml ? (
        <iframe
          title={msg.subject || t`邮件正文`}
          sandbox=""
          srcDoc={buildHtmlFrameDoc(msg.bodyHtml)}
          className="h-[calc(100dvh-16rem)] min-h-96 w-full rounded-lg border border-line bg-bg"
        />
      ) : (
        <pre className="whitespace-pre-wrap break-words font-sans text-sm leading-relaxed text-fg">
          {msg.bodyText || msg.snippet || t`（无正文）`}
        </pre>
      )}

      {msg.attachments.length > 0 && (
        <div className="flex flex-wrap gap-2 border-t border-line pt-3">
          {msg.attachments.map((att) => (
            <a
              key={att.id}
              href={/* servers-rules: allow 附件下载是浏览器导航的 <a> 直链，不走 fetch 请求层，与原 MailPage 一致 */ `/api/mail/accounts/${encodeURIComponent(accountId)}/attachments/${encodeURIComponent(msg.id)}/${encodeURIComponent(att.id)}`}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-subtle px-2.5 py-1 text-xs text-fg-2 hover:bg-hover hover:text-fg"
            >
              <IconPaperclip className="size-3.5 shrink-0" />
              <span className="max-w-56 truncate">{att.filename}</span>
            </a>
          ))}
        </div>
      )}
    </article>
  );
}
