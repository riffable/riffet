import type { MessageCatalogs } from '@riffet/plugin-web';

// The virtual screen panel's own text. `zh-Hans` is the source; `en` follows its keys.

const zhHans = {
  back: '返回',
  home: '桌面',
  stop: '停止',
  launchPlaceholder: 'com.android.settings',
  running: '运行中',
  stopped: '未运行',
  display: '副屏',
  adb: {
    ready: 'ADB 就绪',
    'no-adb': 'ADB 不可用',
    absent: '设备未连接',
    unauthorized: '调试未授权',
  },
  dexMissing: '接管组件未就绪',
  connectError: '连接中断，正在重连',
};
type Messages = typeof zhHans;

const en: Messages = {
  back: 'Back',
  home: 'Home',
  stop: 'Stop',
  launchPlaceholder: 'com.android.settings',
  running: 'Live',
  stopped: 'Stopped',
  display: 'Display',
  adb: {
    ready: 'ADB ready',
    'no-adb': 'ADB unavailable',
    absent: 'No device',
    unauthorized: 'Debugging not authorized',
  },
  dexMissing: 'Control component not ready',
  connectError: 'Connection lost, reconnecting',
};

export const catalogs: MessageCatalogs<Messages> = { 'zh-Hans': zhHans, en };
