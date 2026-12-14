import { createContext } from 'react';
import { useMediaQuery } from '@/lib/use-media-query';
import { useUi } from '../state/stores';
import { resolvePlacement, type PanelOrientation, type PanelPlacement } from './panelTabs';

/** Where the panel sits in this window now, and the orientation a new choice is remembered under. */
export function usePanelPlacement(canDockRight: boolean): { placement: PanelPlacement; orientation: PanelOrientation } {
  const orientation: PanelOrientation = useMediaQuery('(orientation: portrait)') ? 'portrait' : 'landscape';
  const chosen = useUi((state) => state.panelPlacement);
  return { placement: resolvePlacement(chosen, orientation, canDockRight), orientation };
}

/** The panel's placement in this window, for the buttons that open it (their icon shows where it goes). */
export const PanelPlacementContext = createContext<PanelPlacement>('right');
