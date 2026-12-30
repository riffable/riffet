import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { IconX } from '@/components/icons';
import { useFeedbackTimer, useRetainedFeedback } from '@/lib/feedback';
import { copyWithToast } from '@/lib/files';
import { cn } from '@/lib/utils';
import { Collapse } from './collapse';
import { Notice } from './notice';
import { Button } from './button';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from './dialog';

type Tone = ComponentProps<typeof Notice>['tone'];
/** `detail` is the original diagnostic behind a plain `text`, shown only when asked for. */
export interface FeedbackMessage { id: string; text: string; detail?: string; tone?: Tone; }

/** Always mount the owner, including when its source clears; retained rows contain data, not actions. */
export function FeedbackNotices({ messages, scope, action, renderMessage, className, noticeClassName, icon, floating, dismissible, recovered = false }: {
  messages: readonly FeedbackMessage[];
  scope: string;
  action?: (message: FeedbackMessage) => ReactNode;
  renderMessage?: (message: FeedbackMessage, current: boolean) => ReactNode;
  className?: string;
  noticeClassName?: string;
  icon?: ReactNode;
  floating?: boolean;
  /** Whether a floating row offers a manual dismiss button (defaults to `true` when `floating`). */
  dismissible?: boolean;
  recovered?: boolean;
}) {
  // A floating row closed by the reader stays closed while its source holds; if the source clears and returns, it shows again.
  const canClose = dismissible ?? Boolean(floating);
  const [closed, setClosed] = useState<{ scope: string; ids: readonly string[] }>({ scope, ids: [] });
  const held = closed.scope === scope ? closed.ids.filter(id => messages.some(message => message.id === id)) : [];
  if (closed.scope !== scope || held.length !== closed.ids.length) setClosed({ scope, ids: held });
  const shown = held.length ? messages.filter(message => !held.includes(message.id)) : messages;
  const { items, finish } = useRetainedFeedback(shown, scope);
  return <div className={cn('pointer-events-none flex flex-col gap-2 empty:hidden', className)}>
    {items.map(item => <FeedbackRow key={`${scope}:${item.value.id}`} message={item.value} current={item.current} revision={item.revision}
      onFinished={() => finish(item.value.id)} action={item.current ? action?.(item.value) : undefined}
      onClose={canClose ? () => setClosed(previous => ({ scope, ids: [...(previous.scope === scope ? previous.ids : []), item.value.id] })) : undefined}
      renderMessage={renderMessage} floating={floating} recovered={recovered} noticeClassName={noticeClassName} icon={icon} />)}
  </div>;
}

function FeedbackRow({ message, current, revision, onFinished, onClose, action, renderMessage, floating, recovered, noticeClassName, icon }: {
  message: FeedbackMessage; current: boolean; revision: number; onFinished: () => void; onClose?: () => void;
  action?: ReactNode; renderMessage?: (message: FeedbackMessage, current: boolean) => ReactNode; floating?: boolean; recovered: boolean;
  noticeClassName?: string; icon?: ReactNode;
}) {
  const { t } = useLingui();
  const [opened, setOpened] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [closing, setClosing] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [pointerReading, setPointerReading] = useState(false);
  const [focusReading, setFocusReading] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const [preview, setPreview] = useState<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const finished = useRef(onFinished);
  finished.current = onFinished;
  if (current && leaving) setLeaving(false);
  const timerRef = useFeedbackTimer<HTMLDivElement>(current, () => setLeaving(true), revision, !leaving, detailOpen || pointerReading || focusReading);
  const setRowRef = useCallback((node: HTMLDivElement | null) => {
    containerRef.current = node;
    timerRef(node);
  }, [timerRef]);
  // Removing a focused child (e.g. unmounting the action button when the drawer opens or the source clears)
  // does not fire `blur`, so clear `focusReading` whenever focus is no longer inside this row.
  useEffect(() => {
    if (!focusReading) return;
    const element = containerRef.current;
    if (!element || !element.contains(document.activeElement)) setFocusReading(false);
  }, [focusReading, current, action]);
  useLayoutEffect(() => {
    const frame = requestAnimationFrame(() => setOpened(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  const clampFloating = Boolean(floating && !renderMessage);
  useLayoutEffect(() => {
    const element = preview;
    if (!element || !clampFloating) return;
    const measure = () => setOverflow(element.scrollHeight > element.clientHeight);
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, [preview, clampFloating, message.text]);
  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => finished.current(), 200);
    return () => window.clearTimeout(timer);
  }, [leaving]);
  return <><Collapse open={opened && !leaving}>
    <div ref={setRowRef} className="pointer-events-auto"
      onPointerEnter={() => setPointerReading(true)} onPointerLeave={() => setPointerReading(false)} onPointerCancel={() => setPointerReading(false)}
      onFocusCapture={() => setFocusReading(true)} onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusReading(false); }}>
      <Notice tone={current || closing ? message.tone : 'neutral'} action={action} icon={icon} className={cn(noticeClassName, floating && 'bg-elevated! shadow-soft ring-[0.5px] ring-line-strong')}>
        {!current && recovered && <span className="mr-2 text-xs text-fg-3"><Trans>已恢复</Trans></span>}
        {clampFloating ? <div className="flex min-w-0 items-start gap-2">
          <div ref={setPreview} className="min-w-0 flex-1 line-clamp-3 whitespace-pre-wrap break-words">{message.text}</div>
          {(overflow || Boolean(message.detail)) && <Button variant="quiet" size="xs" className="-my-0.5 shrink-0" onClick={() => setDetailOpen(true)}><Trans>详情</Trans></Button>}
          {onClose && <Button size="icon-xs" variant="quiet" aria-label={t`关闭通知`} className="size-5 shrink-0" onClick={() => { setClosing(true); setLeaving(true); onClose(); }}><IconX /></Button>}
        </div> : onClose ? <div className="flex min-w-0 items-start gap-2">
          <div className="min-w-0 flex-1">{renderMessage ? renderMessage(message, current) : message.text}</div>
          <Button size="icon-xs" variant="quiet" aria-label={t`关闭通知`} className="size-5 shrink-0" onClick={() => { setClosing(true); setLeaving(true); onClose(); }}><IconX /></Button>
        </div> : renderMessage ? renderMessage(message, current) : message.text}
      </Notice>
    </div>
  </Collapse>
    {clampFloating && <Dialog open={detailOpen} onOpenChange={setDetailOpen}>
      <DialogContent mobileSheet aria-describedby={undefined}>
        <DialogHeader><DialogTitle><Trans>通知详情</Trans></DialogTitle></DialogHeader>
        <DialogBody>
          <div className="max-h-[60dvh] overflow-auto whitespace-pre-wrap break-words text-sm text-fg-2">{message.text}</div>
          {message.detail && (
            <pre className="mt-3 max-h-48 select-text overflow-auto whitespace-pre-wrap break-words rounded-container bg-subtle p-3 font-mono text-xs text-fg-3">{message.detail}</pre>
          )}
          <Button variant="quiet" size="xs" className="mt-3" onClick={() => void copyWithToast(message.detail ?? message.text)}><Trans>复制</Trans></Button>
        </DialogBody>
      </DialogContent>
    </Dialog>}
  </>;
}

export function FeedbackNotice({ message, tone, ...props }: Omit<ComponentProps<typeof FeedbackNotices>, 'messages'> & { message?: string | null | false; tone?: Tone }) {
  return <FeedbackNotices {...props} messages={message ? [{ id: message, text: message, tone }] : []} />;
}
