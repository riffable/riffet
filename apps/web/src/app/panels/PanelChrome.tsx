import type { ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { IconMaximize, IconMinimize, IconPanelBottom, IconPanelRight, IconPictureInPicture, IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { PanelPlacement } from './panelTabs';

/** The panel's own window controls, handed to whatever fills it (the context panel, a conversation's inspector). */
export interface PanelChrome {
  /** Offered on the desktop while the panel is not fullscreen. */
  placement?: PanelPlacement;
  /** Docking beside the conversation needs a wide single-pane window. */
  canDockRight?: boolean;
  onPlacement?: (placement: PanelPlacement) => void;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onClose: () => void;
}

export const PLACEMENT_ICONS = { right: IconPanelRight, bottom: IconPanelBottom, float: IconPictureInPicture } as const;

/** The grip fits inside the 44px floating header. Touch keeps a separate grip above the 48px tabs. */
export function PanelHeader({ chrome, className, children }: {
  chrome?: Pick<PanelChrome, 'placement' | 'fullscreen'>;
  className?: string;
  children: ReactNode;
}) {
  const floating = chrome?.placement === 'float' && !chrome.fullscreen;
  return (
    <div className="relative shrink-0 edge-b">
      {floating && (
        <div
          data-panel-drag
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 flex h-3 touch-none cursor-grab items-start justify-center pt-1.5 active:cursor-grabbing no-hover:pointer-events-auto no-hover:static"
        >
          <span className={cn(
            'h-[3px] w-10 rounded-full bg-fg/10 transition-colors duration-[var(--duration-base)]',
            'group-[&:not([data-dragging]):has([data-panel-drag]:hover)]/grip:bg-fg/25 group-data-[dragging]/grip:bg-fg/35',
          )} />
        </div>
      )}
      <div data-panel-drag className={cn('flex items-stretch gap-1 px-1.5', floating ? 'h-11 no-hover:h-12' : 'h-12', className)}>
        {children}
      </div>
    </div>
  );
}

/** Placement, fullscreen and close, at the end of the panel's tab row. */
export function PanelWindowControls({ chrome }: { chrome: PanelChrome }) {
  const { t } = useLingui();
  const { placement, onPlacement } = chrome;
  const PlacementIcon = placement ? PLACEMENT_ICONS[placement] : undefined;
  return (
    <>
      {placement && onPlacement && PlacementIcon && (
        <DropdownMenu>
          <Tip label={t`面板位置`}>
            <DropdownMenuTrigger asChild>
              <Button size="icon-xs" variant="quiet" aria-label={t`面板位置`}><PlacementIcon /></Button>
            </DropdownMenuTrigger>
          </Tip>
          <DropdownMenuContent align="end" className="min-w-40">
            <DropdownMenuRadioGroup value={placement} onValueChange={(value) => onPlacement(value as PanelPlacement)}>
              <DropdownMenuRadioItem value="right" disabled={!chrome.canDockRight}><IconPanelRight />{t`停靠在右侧`}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="bottom"><IconPanelBottom />{t`停靠在下方`}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="float"><IconPictureInPicture />{t`悬浮`}</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {chrome.onToggleFullscreen && (
        <Tip label={chrome.fullscreen ? t`退出全屏` : t`全屏`}>
          <Button size="icon-xs" variant="quiet" className="max-md:size-10" aria-label={chrome.fullscreen ? t`退出全屏` : t`全屏`} aria-pressed={chrome.fullscreen} onClick={chrome.onToggleFullscreen}>
            {chrome.fullscreen ? <IconMinimize /> : <IconMaximize />}
          </Button>
        </Tip>
      )}
      <Tip label={t`关闭`}>
        <Button size="icon-xs" variant="quiet" className="max-md:size-10" aria-label={t`关闭面板`} onClick={chrome.onClose}><IconX /></Button>
      </Tip>
    </>
  );
}
