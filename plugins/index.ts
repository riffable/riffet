// The built-in plugins, in precedence order (docs/PLUGIN_ARCHITECTURE.md). Each lives in
// `plugins/<vendor>/<name>/` and imports only `@riffet/plugin-api`, `@contracts`, Node
// built-ins and npm dependencies; `pnpm check:plugins` enforces it.

import type { Plugin } from '@riffet/plugin-api';
import { antigravity } from './riffet/antigravity/index.js';
import { avatars } from './riffet/avatars/index.js';
import { browser } from './riffet/browser/index.js';
import { canvas } from './riffet/canvas/index.js';
import { channelFeishu } from './riffet/channel-feishu/index.js';
import { codeStudio } from './riffet/code-studio/index.js';
import { codexAccount } from './riffet/codex-account/index.js';
import { cursor } from './riffet/cursor/index.js';
import { droid } from './riffet/droid/index.js';
import { grok } from './riffet/grok/index.js';
import { mobileReflex } from './riffet/mobile-reflex/index.js';
import { mobileTurnGame } from './riffet/mobile-turn-game/index.js';
import { mobileVirtualScreen } from './riffet/mobile-virtual-screen/index.js';
import { trace } from './riffet/trace/index.js';
import { translate } from './riffet/translate/index.js';

export const builtinPlugins: Plugin[] = [
  cursor,
  antigravity,
  grok,
  droid,
  mobileReflex,
  mobileTurnGame,
  mobileVirtualScreen,
  canvas,
  trace,
  codeStudio,
  codexAccount,
  browser,
  avatars,
  translate,
  channelFeishu,
];
