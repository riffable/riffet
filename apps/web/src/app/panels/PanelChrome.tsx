import { useLingui } from '@lingui/react/macro';
import { IconMaximize, IconMinimize, IconPanelBottom, IconPanelRight, IconPictureInPicture, IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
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

/**
 * The tab row's height: 48 where the panel sits level with the conversation's header (docked,
 * fullscreen), 40 when it floats and has nothing beside it to line up with. A touch screen keeps 48
 * for its 44 buttons.
 */
export function panelHeaderHeight(chrome: PanelChrome | undefined): string {
  return chrome?.placement === 'float' && !chrome.fullscreen ? 'h-10 no-hover:h-12' : 'h-12';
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
