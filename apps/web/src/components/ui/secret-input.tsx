import * as React from 'react';
import { useLingui } from '@lingui/react/macro';
import { IconCheck, IconCopy, IconEye, IconEyeOff } from '@/components/icons';
import { useFeedbackPulse } from '@/lib/feedback';
import { errorMessage } from '@/lib/errors';
import { copyText } from '@/lib/files';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { Button } from './button';
import { Input } from './controls';
import { Tip } from './tooltip';

/** How long a revealed saved value stays on screen. */
const REVEAL_MS = 30_000;

/**
 * A credential field (docs/design/system/components/inputs.md「密钥输入」). Empty, it stands for the saved secret:
 * the placeholder is the masked `hint`, and show and copy read the saved value through `reveal` on demand. What is
 * typed replaces the saved value; a revealed value edited becomes the new draft.
 */
export function SecretInput({ value, onChange, set, hint, reveal, placeholder, disabled, className, inputClassName, autoComplete = 'new-password', ...props }: Omit<React.ComponentProps<typeof Input>, 'value' | 'onChange' | 'type'> & {
  value: string;
  onChange: (value: string) => void;
  /** A value is saved on the server. */
  set?: boolean;
  /** The saved value masked (`secretHint`). */
  hint?: string;
  /** Reads the saved value. Absent: show and copy only work on what is typed. */
  reveal?: () => Promise<string>;
  inputClassName?: string;
}) {
  const { t } = useLingui();
  const [visible, setVisible] = React.useState(false);
  const [revealed, setRevealed] = React.useState<string>();
  /** Which button is waiting for the saved value. */
  const [reading, setReading] = React.useState<'show' | 'copy'>();
  const copied = useFeedbackPulse<HTMLButtonElement>(hint ?? '');
  const saved = Boolean(set && reveal);

  // A replaced or cleared secret is no longer the one on screen.
  React.useEffect(() => { setRevealed(undefined); setVisible(false); }, [hint, set]);
  React.useEffect(() => {
    if (revealed === undefined) return;
    const timer = window.setTimeout(() => { setRevealed(undefined); setVisible(false); }, REVEAL_MS);
    return () => window.clearTimeout(timer);
  }, [revealed]);

  const fail = (error: unknown) => toast.error(errorMessage(error, t`无法读取密钥`));
  const read = async (by: 'show' | 'copy') => {
    setReading(by);
    try { return await reveal!(); } finally { setReading(undefined); }
  };

  const toggle = async () => {
    if (visible) { setVisible(false); setRevealed(undefined); return; }
    if (!value && saved && revealed === undefined) {
      try { setRevealed(await read('show')); } catch (error) { fail(error); return; }
    }
    setVisible(true);
  };

  const copy = async () => {
    const known = value || revealed;
    let done: boolean;
    try { done = known !== undefined ? await copyText(known) : await copySaved(read('copy')); } catch (error) { fail(error); return; }
    if (done) copied.show(); else toast.error(t`无法访问剪贴板`);
  };

  const shown = value || (visible ? revealed ?? '' : '');
  const actions = Boolean(value) || saved;
  const visibilityLabel = visible ? t({ message: '隐藏', context: 'secret-visibility' }) : t({ message: '显示', context: 'secret-visibility' });
  return (
    <div className={cn('relative w-full min-w-0', className)}>
      <Input
        {...props}
        type={visible ? 'text' : 'password'}
        autoComplete={autoComplete}
        spellCheck={false}
        autoCapitalize="none"
        disabled={disabled}
        value={shown}
        placeholder={set && hint ? hint : placeholder}
        className={cn('font-mono', actions && 'pr-14 no-hover:pr-18', inputClassName)}
        onChange={(event) => { setRevealed(undefined); onChange(event.target.value); }}
      />
      {actions && <span className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center">
        <Tip label={visibilityLabel}>
          <Button type="button" variant="quiet" size="icon-xs" className="no-hover:size-8" aria-label={visibilityLabel} aria-pressed={visible}
            busy={reading === 'show'} disabled={disabled || reading === 'copy'} onClick={() => void toggle()}>
            {visible ? <IconEyeOff /> : <IconEye />}
          </Button>
        </Tip>
        <Tip label={t`复制`}>
          <Button ref={copied.ref} type="button" variant="quiet" size="icon-xs" className="no-hover:size-8" aria-label={t`复制`}
            busy={reading === 'copy'} disabled={disabled || reading === 'show'} onClick={() => void copy()}>
            {copied.shown ? <IconCheck className="text-success" /> : <IconCopy />}
          </Button>
        </Tip>
      </span>}
    </div>
  );
}

/**
 * Copies a value still being fetched. A `ClipboardItem` built from the pending read keeps the click's user
 * activation (Safari drops it across an `await`); elsewhere the value is copied once it arrives.
 */
async function copySaved(pending: Promise<string>): Promise<boolean> {
  if (window.isSecureContext && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': pending.then((text) => new Blob([text], { type: 'text/plain' })) })]);
      return true;
    } catch { /* the read failed, or this browser wants a plain value: fall through */ }
  }
  return copyText(await pending);
}
