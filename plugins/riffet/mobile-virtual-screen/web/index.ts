import { lazy } from 'react';
import { defineWebPlugin } from '@riffet/plugin-web';

// The panel is a separate chunk, like the browser plugin's: the sidebar entry stays small until opened.
const VirtualScreenPanel = lazy(() => import('./VirtualScreenPanel'));

export default defineWebPlugin({
  views: { 'riffet.mobile-virtual-screen/panel': VirtualScreenPanel },
  // The plugin SDK's icon vocabulary has no phone glyph; `activity` reads as a live stream.
  icons: { 'riffet.mobile-virtual-screen/panel': 'activity' },
});
