import type { MessageCatalogs } from '@riffet/plugin-web';

// The Phone Screen panel's own text. `zh-Hans` is the source; `en` follows its keys. Icon rail and nav use
// icon-only buttons, so every action carries a concise tooltip/aria-label here rather than visible text.

const zhHans = {
  modeGroup: '屏幕模式',
  modeMain: '主屏',
  modeVirtual: '副屏',
  back: '返回',
  home: '桌面',
  recents: '最近任务',
  power: '电源',
  volumeUp: '音量加',
  volumeDown: '音量减',
  rotate: '旋转',
  notifications: '通知栏',
  save: '保存截图',
  sendText: '发送文字',
  openApp: '打开应用',
  stopDisplay: '停止副屏',
  textPlaceholder: '输入文字，回车发送',
  appPlaceholder: '包名，如 com.android.settings',
  launch: '启动',
  settingsChip: '设置',
  badgeAccessibility: '无障碍',
  mainUnavailable: '暂无主屏控制通道',
  blankScreen: '当前画面为空或受保护',
  blankHint: '可在副屏打开一个应用',
  latencyCapture: '抓帧',
  latencyLink: '链路',
  connectError: '连接中断，正在重连',
  adb: {
    ready: 'ADB 就绪',
    'no-adb': 'ADB 不可用',
    absent: '设备未连接',
    unauthorized: '调试未授权',
  },
  dexMissing: '接管组件未就绪',
};
type Messages = typeof zhHans;

const en: Messages = {
  modeGroup: 'Screen mode',
  modeMain: 'Main',
  modeVirtual: 'Virtual',
  back: 'Back',
  home: 'Home',
  recents: 'Recents',
  power: 'Power',
  volumeUp: 'Volume up',
  volumeDown: 'Volume down',
  rotate: 'Rotate',
  notifications: 'Notifications',
  save: 'Save screenshot',
  sendText: 'Send text',
  openApp: 'Open app',
  stopDisplay: 'Stop virtual display',
  textPlaceholder: 'Type text, press Enter to send',
  appPlaceholder: 'Package name, e.g. com.android.settings',
  launch: 'Launch',
  settingsChip: 'Settings',
  badgeAccessibility: 'Accessibility',
  mainUnavailable: 'No main-screen control channel',
  blankScreen: 'Screen is blank or protected',
  blankHint: 'Launch an app on the virtual display',
  latencyCapture: 'Capture',
  latencyLink: 'Link',
  connectError: 'Connection lost, reconnecting',
  adb: {
    ready: 'ADB ready',
    'no-adb': 'ADB unavailable',
    absent: 'No device',
    unauthorized: 'Debugging not authorized',
  },
  dexMissing: 'Control component not ready',
};

export const catalogs: MessageCatalogs<Messages> = { 'zh-Hans': zhHans, en };
