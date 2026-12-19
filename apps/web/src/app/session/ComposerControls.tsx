import type { MutableRefObject, ReactNode, RefObject } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { IconArrowUp, IconAtSign, IconKeyboard, IconMic, IconPaperclip, IconPlus, IconSquare, IconUsers } from '@/components/icons';
import { Spinner } from '@/components/ui/controls';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { OfflineActionTip } from '@/components/ui/server-state';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { formatWhen } from '../automations/automation';
import { primaryEnterHint, type EnterKeyBehavior } from './composerKeyboard';
import { ToolsPickerInMenu } from './ToolsPicker';

export interface ComposerLeadingActionsProps {
  compact: boolean;
  attachable: boolean;
  toolsInMenu: boolean;
  sessionMentions: boolean;
  disabled: boolean;
  serverOffline: boolean;
  entryOffline: boolean;
  serverActionDisabled: boolean;
  actionDisabledReason?: string;
  uploading: boolean;
  touchVoice: boolean;
  voice: boolean;
  toggleEntrance?: string;
  toolsPicker?: ReactNode;
  fileInputRef: RefObject<HTMLInputElement | null>;
  reselectUploadKeyRef: MutableRefObject<string | undefined>;
  ingestFiles: (files: FileList | File[] | null, replaceKey?: string) => Promise<void>;
  onInsertMention: () => void;
  onOpenCollaboration?: () => void;
  onToggleVoice: () => void;
}

export function ComposerLeadingActions(props: ComposerLeadingActionsProps) {
  const { t } = useLingui();
  const {
    compact,
    attachable,
    toolsInMenu,
    sessionMentions,
    disabled,
    serverOffline,
    entryOffline,
    serverActionDisabled,
    actionDisabledReason,
    uploading,
    touchVoice,
    voice,
    toggleEntrance,
    toolsPicker,
    fileInputRef,
    reselectUploadKeyRef,
    ingestFiles,
    onInsertMention,
    onOpenCollaboration,
    onToggleVoice,
  } = props;

  return (
    <div className={cn('flex shrink-0 items-center empty:hidden', compact && 'hidden')}>
      {(attachable || toolsInMenu || onOpenCollaboration) && <>
        {attachable && (
          <input
            ref={fileInputRef}
            className="sr-only"
            type="file"
            multiple
            tabIndex={-1}
            disabled={serverActionDisabled}
            onChange={(event) => {
              const replaceKey = reselectUploadKeyRef.current;
              reselectUploadKeyRef.current = undefined;
              void ingestFiles(event.target.files, replaceKey);
              event.target.value = '';
            }}
          />
        )}
        {sessionMentions || toolsInMenu || onOpenCollaboration ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label={attachable ? t`添加附件` : t`技能与工具`}
              disabled={disabled || (serverOffline && !sessionMentions && !onOpenCollaboration) || (uploading && !toolsInMenu)}
              className={cn('grid h-11 w-10 shrink-0 place-items-center rounded-control text-fg-3 outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50 md:size-7', compact ? 'hidden' : toggleEntrance)}
            >
              <IconPlus className="size-[18px]" />
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start">
              {attachable && (
                <DropdownMenuItem disabled={uploading || serverOffline} onSelect={() => fileInputRef.current?.click()}>
                  <IconPaperclip /><Trans>添加图片或文件</Trans>
                </DropdownMenuItem>
              )}
              {sessionMentions && (
                <DropdownMenuItem onSelect={onInsertMention}>
                  <IconAtSign /><Trans>引用会话</Trans>
                </DropdownMenuItem>
              )}
              {onOpenCollaboration && (
                <DropdownMenuItem disabled={serverOffline} onSelect={onOpenCollaboration}>
                  <IconUsers /><Trans>选择协作方式…</Trans>
                </DropdownMenuItem>
              )}
              {toolsInMenu && <>
                {(attachable || sessionMentions || onOpenCollaboration) && <DropdownMenuSeparator />}
                <ToolsPickerInMenu.Provider value>{toolsPicker}</ToolsPickerInMenu.Provider>
              </>}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <OfflineActionTip offline={serverOffline} reason={actionDisabledReason} side="top">
            <Tip label={t`添加图片或文件`} disabled={serverOffline}>
              <button
                type="button"
                aria-label={t`添加附件`}
                disabled={serverActionDisabled || uploading}
                onClick={() => fileInputRef.current?.click()}
                className={cn('grid h-11 w-10 shrink-0 place-items-center rounded-control text-fg-3 outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50 md:size-7', compact ? 'hidden' : toggleEntrance)}
              >
                <IconPlus className="size-[18px]" />
              </button>
            </Tip>
          </OfflineActionTip>
        )}
      </>}
      {touchVoice && !compact && (
        <button
          type="button"
          aria-label={voice ? t`键盘` : t`语音输入`}
          disabled={disabled || entryOffline}
          onClick={onToggleVoice}
          className={cn('grid h-11 w-10 shrink-0 place-items-center rounded-control text-fg-3 outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50', toggleEntrance)}
        >
          {voice ? <IconKeyboard className="size-[18px]" /> : <IconMic className="size-[18px]" />}
        </button>
      )}
    </div>
  );
}

export interface ComposerActionButtonProps {
  showStop: boolean;
  stopping?: boolean;
  stopStatusInDock?: boolean;
  running?: boolean;
  effectiveStopDisabled: boolean;
  submitting: boolean;
  canSubmit: boolean;
  scheduledAt: Date | null;
  submitIntent?: 'send' | 'queue' | 'steer';
  keyBehavior: EnterKeyBehavior;
  serverOffline: boolean;
  actionDisabledReason?: string;
  sendDisabledReason?: string;
  onStop?: () => void;
  onSubmit: () => void;
}

export function ComposerActionButton(props: ComposerActionButtonProps) {
  const { t } = useLingui();
  const {
    showStop,
    stopping,
    stopStatusInDock,
    running,
    effectiveStopDisabled,
    submitting,
    canSubmit,
    scheduledAt,
    submitIntent,
    keyBehavior,
    serverOffline,
    actionDisabledReason,
    sendDisabledReason,
    onStop,
    onSubmit,
  } = props;

  const stopLabel = stopping && !stopStatusInDock ? t`正在停止` : running || stopStatusInDock ? t`停止` : t`停止后台任务`;
  const actionButton = (
    <button
      type="button"
      aria-label={showStop ? stopLabel : scheduledAt ? t`定时发送` : submitIntent === 'steer' ? t`补充到当前任务` : running ? t`排队发送` : t`发送`}
      aria-busy={showStop && stopping || undefined}
      disabled={showStop ? stopping || effectiveStopDisabled || submitting : !canSubmit}
      onClick={showStop ? onStop : onSubmit}
      className={cn(
        // The phone's circle is 36 like iOS; the tap area reaches 44 around it.
        'relative grid size-9 shrink-0 place-items-center rounded-full transition-[background-color,color,transform] duration-[var(--duration-base)] ease-[var(--ease-standard)] before:absolute before:-inset-1 active:scale-90 disabled:active:scale-100 md:size-8 md:before:hidden',
        showStop ? 'bg-primary text-primary-fg hover:bg-primary-hover disabled:opacity-50' : 'bg-primary text-primary-fg hover:bg-primary-hover disabled:bg-fg/[0.08] disabled:text-fg-4',
      )}
    >
      {showStop ? stopping && !stopStatusInDock ? <Spinner className="size-4 text-current" /> : <IconSquare className="size-3 fill-current" /> : submitting ? <Spinner className="size-4 text-current" /> : <IconArrowUp className="size-4" strokeWidth={2.4} />}
    </button>
  );

  if (serverOffline) {
    return (
      <OfflineActionTip offline reason={showStop ? actionDisabledReason : sendDisabledReason} side="top">
        {actionButton}
      </OfflineActionTip>
    );
  }

  return (
    <Tip
      label={showStop ? stopLabel : scheduledAt ? t`定时发送 (${formatWhen(scheduledAt.toISOString())})` : submitIntent === 'steer' ? t`补充到当前任务` : running ? t`加入队列` : t`发送`}
      kbd={showStop ? undefined : primaryEnterHint(keyBehavior)}
    >
      {actionButton}
    </Tip>
  );
}

export function ComposerWindowDropOverlay() {
  return (
    <div className="pointer-events-none fixed inset-0 z-(--z-drop) p-3">
      <div className="flex h-full items-center justify-center rounded-floating ring-2 ring-inset ring-accent/40">
        <span className="inline-flex items-center gap-2 rounded-full bg-elevated px-3 py-1.5 text-sm text-fg-2 shadow-soft">
          <IconPaperclip className="size-4 text-fg-3" />
          <Trans>添加为附件</Trans>
        </span>
      </div>
    </div>
  );
}
