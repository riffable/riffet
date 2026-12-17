// Server-side bridge for the on-device turn-based card-game plugin (`riffet.mobile.turn-game`). The phone
// owns the owner-approved package allowlist, profiles, vision change detection and gesture execution;
// this plugin exposes `game_*` Agent tools and overlays the normalized 0–999 coordinate grid on boards.

import { PLUGIN_API_VERSION, type Plugin } from '@riffet/plugin-api';
import { TURN_GAME_TOOL_GROUP, toolGroup } from './tools.js';

export const mobileTurnGame: Plugin = {
  manifest: {
    id: 'riffet.mobile-turn-game', vendor: 'riffet', name: 'mobile-turn-game', apiVersion: PLUGIN_API_VERSION,
    defaultEnabled: true, version: '0.1.0',
    title: { 'zh-Hans': '回合制卡牌游戏', en: 'Turn-based Card Games' },
    description: {
      'zh-Hans': '观察棋盘、等待回合、按 0–999 坐标出牌；仅对机主已批准的游戏包生效。',
      en: 'Observe boards, wait for turns and play cards on the 0–999 grid; acts only on owner-approved packages.',
    },
    contributes: {
      agentTools: [{
        id: TURN_GAME_TOOL_GROUP, toolPrefix: 'game_',
        title: { 'zh-Hans': '卡牌对局', en: 'Card Game' },
        description: { 'zh-Hans': '棋盘网格、回合等待与出牌动作', en: 'Board grid, turn waiting and card actions' },
        icon: { sfSymbol: 'rectangle.grid.3x2' },
      }],
    },
  },
  activate: host => ({ agentTools: { [TURN_GAME_TOOL_GROUP]: toolGroup(host) } }),
};
