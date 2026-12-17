// Web right-side live panel for a paired Android phone's R4/T2 background virtual display
// (docs: the T2 daemon bridge in `apps/server/src/riffet-mcp/t2-bridge.ts`). The server pushes JPEG frames
// over the `live` channel and receives normalized 0..999 touch / key / launch / stop messages; the web
// panel (`web/`) draws the stream and maps pointer gestures back to the same grid.

import { PLUGIN_API_VERSION, type Plugin } from '@riffet/plugin-api';

export const mobileVirtualScreen: Plugin = {
  manifest: {
    id: 'riffet.mobile-virtual-screen',
    vendor: 'riffet',
    name: 'mobile-virtual-screen',
    apiVersion: PLUGIN_API_VERSION,
    defaultEnabled: true,
    version: '0.1.0',
    title: { 'zh-Hans': '后台副屏', en: 'Virtual Screen' },
    description: {
      'zh-Hans': '在右侧副屏实时查看并接管已绑定的 Android 手机后台虚拟显示。',
      en: 'Watch and take over a paired Android phone’s background virtual display in a side panel.',
    },
    contributes: {
      channels: [{ id: 'riffet.mobile-virtual-screen/live', scope: 'session' }],
      views: [{
        id: 'riffet.mobile-virtual-screen/panel',
        title: { 'zh-Hans': '后台副屏', en: 'Virtual Screen' },
        icon: { sfSymbol: 'iphone' },
        locations: ['sidebar'],
        clients: ['web'],
        instances: 'per-session',
        when: { hasSession: true },
      }],
    },
  },
  // No heavy dependencies; keep the activation lazy anyway to match the built-in plugin convention.
  activate: async (host, scope) => (await import('./activate.js')).activate(host, scope),
};
