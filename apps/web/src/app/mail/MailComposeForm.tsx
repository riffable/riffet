import { t } from '@lingui/core/macro';
import { IconArrowLeft, IconSend, IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Field, Input, Textarea } from '@/components/ui/controls';

export interface ComposeState {
  draftId?: string;
  mode: 'new' | 'reply' | 'reply_all' | 'forward';
  replyToMessageId?: string;
  to: string;
  cc: string;
  subject: string;
  body: string;
  saving?: boolean;
  sending?: boolean;
  webUrl?: string;
}

interface MailComposeFormProps {
  compose: ComposeState;
  onPatch: (patch: Partial<ComposeState>) => void;
  onClose: () => void;
  onSaveDraft: () => void;
  onSend: () => void;
}

export function MailComposeForm({ compose, onPatch, onClose, onSaveDraft, onSend }: MailComposeFormProps) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line px-4">
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="icon-sm" className="md:hidden" aria-label={t`返回列表`} onClick={onClose}>
            <IconArrowLeft className="size-4" />
          </Button>
          <span className="text-sm font-medium text-fg">
            {compose.mode === 'reply' ? t({ message: '回复', context: 'mail-reply' }) : compose.mode === 'reply_all' ? t`回复全部` : compose.mode === 'forward' ? t`转发` : t`新邮件`}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" busy={compose.saving} onClick={onSaveDraft}>{t`存草稿`}</Button>
          <Button variant="primary" size="sm" busy={compose.sending} onClick={onSend}>
            <IconSend className="size-3.5" />
            <span>{t`发送`}</span>
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label={t`关闭`} onClick={onClose}>
            <IconX className="size-4" />
          </Button>
        </div>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
        <Field label={t`收件人`}>
          <Input value={compose.to} onChange={(e) => onPatch({ to: e.target.value })} placeholder="alice@example.com" />
        </Field>
        <Field label={t`抄送`}>
          <Input value={compose.cc} onChange={(e) => onPatch({ cc: e.target.value })} placeholder="optional@example.com" />
        </Field>
        <Field label={t({ message: '主题', context: 'mail-subject' })}>
          <Input value={compose.subject} onChange={(e) => onPatch({ subject: e.target.value })} />
        </Field>
        <Field label={t`正文`} className="flex min-h-0 flex-1 flex-col">
          <Textarea
            value={compose.body}
            onChange={(e) => onPatch({ body: e.target.value })}
            className="min-h-60 flex-1"
            placeholder={t`支持纯文本或基础 HTML 排版`}
          />
        </Field>
        {compose.webUrl && (
          <a href={compose.webUrl} target="_blank" rel="noreferrer" className="text-xs text-accent hover:underline">
            {t`在原邮箱客户端中打开草稿`}
          </a>
        )}
      </div>
    </div>
  );
}
