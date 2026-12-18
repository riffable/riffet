// 头像风格 (docs/OWNER.md「随机头像」): built-in Seal avatar drawn from the owner's name.
// Additional DiceBear styles ship as the optional `riffet.avatars-dicebear` plugin in the marketplace.
// Turning the plugin off removes its style from the list, while avatars already saved stay.

import { PLUGIN_API_VERSION, type Plugin } from '@riffet/plugin-api';
import { sealProvider } from './seal.js';

const ID = 'riffet.avatars';

export const avatars: Plugin = {
  manifest: {
    id: ID, vendor: 'riffet', name: 'avatars', apiVersion: PLUGIN_API_VERSION, defaultEnabled: true, version: '1.0.0',
    icon: { svg: 'assets/icon.svg' },
    title: { 'zh-Hans': '头像风格', en: 'Avatar styles' },
    description: { 'zh-Hans': '个人资料里的内置印章头像风格。', en: 'Built-in Seal avatar style for personal profiles.' },
    contributes: {
      avatarStyles: [
        { id: `${ID}/seal`, title: { 'zh-Hans': '印章', en: 'Seal' }, needsName: true },
      ],
    },
  },
  activate: () => ({
    avatarStyles: {
      [`${ID}/seal`]: sealProvider,
    },
  }),
};
