import { useState, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { WORK_ITEM_LIMITS } from '@contracts';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { IconArrowUp, IconMessageCircleQuestion, IconX } from '@/components/icons';
import { relativeTime } from '@/lib/i18n/format';
import { toast } from '@/lib/toast';
import { errorMessage } from '@/lib/utils';
import { isComposingKey } from '../session/composerKeyboard';
import { CollapsibleBody } from './CollapsibleBody';
import type { WorkItemLive } from './model';
import { LiveMark } from './parts';

/**
 * A question a conversation asked the owner (`task_ask` on a task, `ask_user` elsewhere): its options as buttons, or an
 * answer in the owner's words. [onAnswer] sends it; [onDismiss] closes it without messaging or waking the conversation.
 */
export function QuestionCard({ question, label, live, onOpenSession, onAnswer, onDismiss, disabled = false }: {
  question: { text: string; options?: string[]; at: string; sessionId: string };
  label: ReactNode;
  live?: WorkItemLive;
  disabled?: boolean;
  onOpenSession: (sessionId: string) => void;
  onAnswer: (text: string) => Promise<unknown>;
  onDismiss?: () => Promise<unknown>;
}) {
  const { t } = useLingui();
  const [text, setText] = useState('');
  const [sending, setSending] = useState<string>();
  const [dismissing, setDismissing] = useState(false);
  const busy = Boolean(sending) || dismissing;

  const send = async (answer: string) => {
    const body = answer.trim();
    if (!body || busy || disabled) return;
    setSending(body);
    try { await onAnswer(body); setText(''); }
    catch (error) { toast.error(errorMessage(error, t`无法发送回答`)); }
    finally { setSending(undefined); }
  };

  const dismiss = async () => {
    if (!onDismiss || busy || disabled) return;
    setDismissing(true);
    try { await onDismiss(); }
    catch (error) { toast.error(errorMessage(error, t`无法完成这项操作`)); }
    finally { setDismissing(false); }
  };

  return (
    <section className="rounded-xl bg-subtle p-3 shadow-[inset_0_0_0_1px_var(--line)]">
      <div className="mb-2 flex items-center gap-2 text-xs text-fg-3">
        {live ? <LiveMark live={live} words={false} /> : <IconMessageCircleQuestion className="size-3.5 shrink-0 text-fg-3" />}
        <button type="button" className="min-w-0 truncate hover:text-fg" onClick={() => onOpenSession(question.sessionId)}>{label}</button>
        <span className="ml-auto shrink-0 tabular-nums text-fg-4">{relativeTime(question.at)}</span>
        {onDismiss && (
          <Tip label={t`忽略`}>
            <Button size="icon-xs" variant="quiet" aria-label={t`忽略`} disabled={busy || disabled} busy={dismissing} className="-mr-1 text-fg-4 hover:text-fg" onClick={() => void dismiss()}>
              <IconX className="size-3.5" />
            </Button>
          </Tip>
        )}
      </div>
      <CollapsibleBody className="mb-3">
        <p className="whitespace-pre-wrap break-words text-sm text-fg select-text">{question.text}</p>
      </CollapsibleBody>
      {question.options && (
        <div className="mb-2 flex flex-wrap gap-1.5">
          {question.options.map((option) => <Button key={option} size="sm" variant="secondary" disabled={disabled || (busy && sending !== option)} busy={sending === option} onClick={() => void send(option)}>{option}</Button>)}
        </div>
      )}
      <div className="flex items-end gap-2">
        <textarea
          aria-label={t`回答`}
          placeholder={question.options ? t`或者写下回答…` : t`写下回答…`}
          value={text}
          readOnly={disabled}
          maxLength={WORK_ITEM_LIMITS.comment}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !isComposingKey(event.nativeEvent)) { event.preventDefault(); void send(text); } }}
          className="block field-sizing-content max-h-30 min-h-9 min-w-0 flex-1 resize-none rounded-md bg-bg px-2.5 py-2 text-sm text-fg outline-none shadow-[inset_0_0_0_1px_var(--line)] placeholder:text-fg-4 focus:shadow-[inset_0_0_0_1px_var(--line-strong)]"
        />
        <Button size="icon-sm" variant="primary" className="rounded-full" aria-label={t`发送回答`} disabled={disabled || !text.trim() || dismissing} busy={Boolean(sending) && sending === text.trim()} onClick={() => void send(text)}><IconArrowUp /></Button>
      </div>
    </section>
  );
}
