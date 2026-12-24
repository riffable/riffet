/*
 * The slash commands the channel handles itself. Any other `/...` text goes to the conversation
 * unchanged, so each CLI keeps its own slash commands (docs/design/channels.md, 入站流程).
 */

export type ChannelCommand =
  | { name: 'new' | 'stop' | 'model' | 'status' | 'help' }
  | { name: 'bind'; code: string };

/** What a person who is not bound but admitted may run; the other commands go to the conversation as text. */
export const GUEST_COMMANDS: ReadonlySet<ChannelCommand['name']> = new Set(['new', 'stop', 'status']);

export function parseCommand(text: string): ChannelCommand | undefined {
  // A bare slash opens the command panel like /help.
  if (text.trim() === '/') return { name: 'help' };
  const match = /^\/([a-z]+)(?:\s+(.*))?$/i.exec(text.trim());
  if (!match) return undefined;
  const name = match[1]!.toLowerCase();
  const rest = (match[2] ?? '').trim();
  switch (name) {
    case 'new': case 'stop': case 'model': case 'status': case 'help': return { name };
    case 'bind': return { name, code: rest };
    default: return undefined;
  }
}

export type CommandSection = '会话' | '设置' | '其他';

/** What `/help` lists, by section; the command panel and the text fallback share it. */
export const COMMANDS: ReadonlyArray<{ section: CommandSection; usage: string; description: string }> = [
  { section: '会话', usage: '/new', description: '开始新会话；个人助理里是开始新话题' },
  { section: '会话', usage: '/stop', description: '停止进行中的回合' },
  { section: '会话', usage: '/status', description: '查看承接方、项目、会话和模型' },
  { section: '设置', usage: '/model', description: '切换当前会话的模型、推理强度、上下文窗口和速度' },
  { section: '其他', usage: '/bind <码>', description: '用 Riffet 里生成的绑定码绑定账号（仅私聊）' },
  { section: '其他', usage: '/help', description: '查看这些命令' },
];

const PASS_THROUGH_NOTE = '其他以 / 开头的消息原样发给会话';

/** Quick buttons of the command panel; a press runs the command as if typed. */
const QUICK_BUTTONS = [
  { action: 'status', label: '状态' },
  { action: 'model', label: '模型' },
  { action: 'new', label: '新会话' },
] as const;

export interface HelpRouteEntry { usage: string; description: string }

/** The panel's content. */
export function panelContent(routes?: readonly HelpRouteEntry[]): { sections: Array<{ title: string; commands: Array<{ usage: string; description: string }> }>; quick: Array<{ action: string; label: string }>; note: string } {
  const sections: Array<{ title: string; commands: Array<{ usage: string; description: string }> }> = (['会话', '设置', '其他'] as const).map(title => ({
    title,
    commands: COMMANDS.filter(command => command.section === title).map(({ usage, description }) => ({ usage, description })),
  }));
  if (routes?.length) {
    sections.unshift({ title: '触发路由', commands: routes.map(({ usage, description }) => ({ usage, description })) });
  }
  return { sections, quick: QUICK_BUTTONS.map(button => ({ ...button })), note: PASS_THROUGH_NOTE };
}

/** A quick button's `action` as a command; anything else is not one. */
export const commandOfAction = (action: string): ChannelCommand | undefined => QUICK_BUTTONS.find(button => button.action === action) ? { name: QUICK_BUTTONS.find(button => button.action === action)!.action } : undefined;

export const helpText = (routes?: readonly HelpRouteEntry[]): string => [
  ...(routes?.length ? ['触发路由：', ...routes.map(route => `- \`${route.usage}\` ${route.description}`), ''] : []),
  ...COMMANDS.map(command => `- \`${command.usage}\` ${command.description}`),
  '',
  PASS_THROUGH_NOTE,
].join('\n');

/** IM-facing replies; short and plain. */
export const REPLY = {
  bound: '已绑定',
  bindFailed: '绑定码无效或已过期',
  newSession: '已开始新会话',
  newTopic: '已开始新话题，记忆保留',
  noSession: '还没有会话',
  stopped: '已请求停止',
  nothingRunning: '没有进行中的回合',
  projectRequiredInRiffet: '这个聊天还没有绑定项目，请先在 Riffet 的机器人设置里选择默认项目或为该聊天绑定项目',
  handlerUnavailable: '承接这个聊天的成员不可用，请在 Riffet 的机器人设置里更换',
  accessDenied: '你暂无权限使用此机器人，请联系机器人管理员开通。',
  requestSent: '已发出使用申请',
  turnOwnerOnly: '只有本轮发送人或机器人管理员可以操作',
  botOwnerOnly: '只有机器人管理员可以操作',
  approvalOwnerOnly: '只有绑定的人能审批',
  modelNoSession: '新会话的模型在 Riffet 的机器人设置里设置',
  modelSwitched: (summary: string) => `已切换为 ${summary}`,
  modelNextTurn: '下一个回合生效',
  modelUnavailable: '读不到模型列表',
  cardExpired: '这张卡片已失效',
  failed: (reason: string) => `没有发出去：${reason}`,
} as const;
