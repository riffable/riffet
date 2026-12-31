import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { GitLineChange } from '@contracts';
import { IconCheck, IconCopy, IconRotateCcw, IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/controls';
import { useFeedbackPulse } from '@/lib/feedback';
import { copyText } from '@/lib/files';
import type { ChangeHunk } from './codeGutters';

export interface CodeInlineDiffPopoverProps {
  hunk: ChangeHunk;
  point: { x: number; y: number };
  canRevert?: boolean;
  onRevert?: (change: GitLineChange) => Promise<void> | void;
  onClose: () => void;
}

const VIEWPORT_MARGIN = 12;
const INITIAL_OFFSET_X = 12;
const INITIAL_OFFSET_Y = 8;

/**
 * Floating inline Git diff preview shown when clicking a change marker in `CodeView`'s gutter.
 * Displays the HEAD lines replaced or removed by this hunk, with copy and optional revert actions.
 */
export function CodeInlineDiffPopover({ hunk, point, canRevert = false, onRevert, onClose }: CodeInlineDiffPopoverProps) {
  const { t } = useLingui();
  const panelRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const [reverting, setReverting] = useState(false);
  const [position, setPosition] = useState(() => ({
    left: Math.max(VIEWPORT_MARGIN, point.x + INITIAL_OFFSET_X),
    top: Math.max(VIEWPORT_MARGIN, point.y + INITIAL_OFFSET_Y),
  }));

  const beforeText = hunk.beforeLines.join('\n');
  const hasBefore = hunk.beforeLines.length > 0;
  const copied = useFeedbackPulse<HTMLButtonElement>(beforeText);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useLayoutEffect(() => {
    const element = panelRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - rect.width - VIEWPORT_MARGIN);
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.height - VIEWPORT_MARGIN);
    let left = point.x + INITIAL_OFFSET_X;
    let top = point.y + INITIAL_OFFSET_Y;
    if (left > maxLeft) left = Math.max(VIEWPORT_MARGIN, point.x - rect.width - INITIAL_OFFSET_X);
    if (top > maxTop) top = Math.max(VIEWPORT_MARGIN, point.y - rect.height - INITIAL_OFFSET_Y);
    setPosition({
      left: Math.min(Math.max(VIEWPORT_MARGIN, left), maxLeft),
      top: Math.min(Math.max(VIEWPORT_MARGIN, top), maxTop),
    });
  }, [point.x, point.y, hunk]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (panelRef.current && target instanceof Node && !panelRef.current.contains(target)) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('mousedown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('mousedown', onPointerDown, true);
    };
  }, [onClose]);

  const kindLabel = hunk.kind === 'added'
    ? t`新增`
    : hunk.kind === 'deleted'
      ? t`删除`
      : t({ message: '修改', context: 'git-hunk-kind' });
  const kindTone = hunk.kind === 'added'
    ? 'success'
    : hunk.kind === 'deleted'
      ? 'danger'
      : 'accent';

  const handleRevert = async () => {
    if (!onRevert || reverting) return;
    setReverting(true);
    try {
      await onRevert(hunk.change);
      if (mountedRef.current) onClose();
    } finally {
      if (mountedRef.current) setReverting(false);
    }
  };

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label={t`行内变更对比`}
      style={{ left: position.left, top: position.top }}
      className="fixed z-(--z-menu) flex w-96 max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden rounded-menu bg-elevated shadow-pop"
    >
      <div className="flex items-center justify-between gap-2 edge-b px-2.5 py-1.5">
        <div className="flex items-center gap-1.5 min-w-0">
          <Badge tone={kindTone}>{kindLabel}</Badge>
          <span className="truncate font-mono text-xs text-fg-3">HEAD</span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {hasBefore && (
            <Button
              ref={copied.ref}
              size="xs"
              variant="quiet"
              onClick={() => {
                void copyText(beforeText).then((done) => {
                  if (done) copied.show();
                });
              }}
            >
              {copied.shown ? <IconCheck className="text-success" /> : <IconCopy />}
              <Trans>复制旧代码</Trans>
            </Button>
          )}
          {canRevert && onRevert && (
            <Button
              size="xs"
              variant="danger-ghost"
              busy={reverting}
              onClick={() => { void handleRevert(); }}
            >
              <IconRotateCcw />
              <Trans>回滚此块</Trans>
            </Button>
          )}
          <Button
            size="icon-xs"
            variant="quiet"
            aria-label={t`关闭`}
            onClick={onClose}
          >
            <IconX />
          </Button>
        </div>
      </div>
      <div className="max-h-60 overflow-auto p-2">
        {hasBefore ? (
          <pre className="m-0 overflow-x-auto rounded-small bg-danger/10 px-2.5 py-1.5 font-mono text-xs leading-5 text-fg">
            {beforeText}
          </pre>
        ) : (
          <p className="px-1 py-1 text-xs text-fg-3">
            <Trans>HEAD 中无对应行</Trans>
          </p>
        )}
      </div>
    </div>
  );
}
