import { useLingui } from '@lingui/react/macro';
import { IconCheck, IconCopy } from '@/components/icons';
import { copyText } from '@/lib/files';
import { useFeedbackPulse } from '@/lib/feedback';
import { cn } from '@/lib/utils';
import { Button } from './button';
import { Tip } from './tooltip';

export function CopyButton({ text, className, label, size = 'sm' }: { text: string; className?: string; label?: string; size?: 'sm' | 'xs' }) {
  const { t } = useLingui();
  const shownLabel = label ?? t`复制`;
  const copied = useFeedbackPulse<HTMLButtonElement>(text);
  const iconClass = size === 'xs' ? 'size-3' : 'size-3.5';
  return (
    <Tip label={shownLabel}>
    <Button
      ref={copied.ref}
      type="button"
      variant="quiet"
      size={size === 'xs' ? 'icon-xs' : 'xs'}
      aria-label={shownLabel}
      className={cn('rounded-small no-hover:size-11 no-hover:px-0', size === 'sm' && 'px-1.5', className)}
      onClick={() => {
        void copyText(text).then((done) => {
          if (!done) return;
          copied.show();
        });
      }}
    >
      {copied.shown ? <IconCheck className={cn(iconClass, 'text-success')} /> : <IconCopy className={iconClass} />}
    </Button>
    </Tip>
  );
}
