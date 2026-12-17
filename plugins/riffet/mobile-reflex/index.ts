// Server-side bridge for the on-device Reflex rule engine (`riffet.mobile.reflex`). The phone hosts the
// reactive selector rules and the owner-only approval gate; this plugin exposes the Agent tools that
// snapshot the screen, list/propose/import rules and read stats through `host.devices`, plus the
// details page that summarizes the paired Android devices.

import { PLUGIN_API_VERSION, type Plugin } from '@riffet/plugin-api';
import { REFLEX_TOOL_GROUP, toolGroup } from './tools.js';
import { reflexPage } from './page.js';

export const mobileReflex: Plugin = {
  manifest: {
    id: 'riffet.mobile-reflex', vendor: 'riffet', name: 'mobile-reflex', apiVersion: PLUGIN_API_VERSION,
    defaultEnabled: true, version: '0.1.0',
    title: { 'zh-Hans': '手机反射规则', en: 'Mobile Reflex Rules' },
    description: {
      'zh-Hans': '查看手机界面、编写并投递自动点击规则；草稿需机主在手机上确认启用。',
      en: 'Inspect the phone screen and draft reactive selector rules; drafts need on-device owner approval.',
    },
    contributes: {
      page: {},
      agentTools: [{
        id: REFLEX_TOOL_GROUP, toolPrefix: 'reflex_',
        title: { 'zh-Hans': '端侧反射', en: 'On-device Reflex' },
        description: { 'zh-Hans': '界面快照、选择器规则与 GKD 导入', en: 'Screen snapshot, selector rules and GKD import' },
        icon: { sfSymbol: 'bolt.fill' },
      }],
    },
  },
  activate: host => ({
    agentTools: { [REFLEX_TOOL_GROUP]: toolGroup(host) },
    page: reflexPage(host),
  }),
};
