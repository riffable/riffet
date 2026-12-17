// Web side panel for a paired Android phone's unified "Phone Screen": live binary JPEG frames from the
// `live` channel cover both the main screen and the R4/T2 background virtual display (main falls back to the
// accessibility screen-agent when wireless ADB is not paired). The panel (`web/`) draws the stream, maps
// pointer gestures back to the same 0..999 grid, and sends mode / key / action / text / launch / stop messages.

import { PLUGIN_API_VERSION, type Plugin } from '@riffet/plugin-api';

export const mobileVirtualScreen: Plugin = {
  manifest: {
    id: 'riffet.mobile-virtual-screen',
    vendor: 'riffet',
    name: 'mobile-virtual-screen',
    apiVersion: PLUGIN_API_VERSION,
    defaultEnabled: true,
    version: '0.1.0',
    title: { 'zh-Hans': '手机屏幕', en: 'Phone Screen' },
    description: {
      'zh-Hans': '在侧边栏实时查看并操控已绑定的 Android 手机，支持主屏与后台副屏切换。',
      en: 'Watch and control a paired Android phone in a side panel, switching between main screen and background virtual display.',
    },
    contributes: {
      channels: [{ id: 'riffet.mobile-virtual-screen/live', scope: 'session' }],
      views: [{
        id: 'riffet.mobile-virtual-screen/panel',
        title: { 'zh-Hans': '手机屏幕', en: 'Phone Screen' },
        icon: { sfSymbol: 'iphone' },
        locations: ['sidebar'],
        clients: ['web', 'macos'],
        instances: 'per-session',
        when: { hasSession: true },
      }],
    },
  },
  // No heavy dependencies; keep the activation lazy anyway to match the built-in plugin convention.
  activate: async (host, scope) => (await import('./activate.js')).activate(host, scope),
};
