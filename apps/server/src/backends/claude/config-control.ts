import { createHash } from 'node:crypto';
import { APPLY_CONFIG_ACTION, DISCARD_PENDING_CONFIG_ACTION, type NativeRuntimeControl } from '../../../../../packages/contracts/src/native.js';
import type { AdmissionRejection } from './admission.js';
import { backendId } from './launch.js';
import type { ClaudeSessionState } from './session-state.js';
import type { NativeConfigWait } from '../types.js';

const configWaitLabels: Record<AdmissionRejection['reason'], Record<string, string>> = {
  live_background_work: { 'zh-Hans': '新设置在后台任务结束后生效', en: 'New settings take effect after background tasks finish' },
  background_unknown: { 'zh-Hans': '终端里的后台任务状态尚未确认', en: 'Background tasks in the terminal need to be checked' },
  foreground_busy: { 'zh-Hans': '新设置在本回合结束后生效', en: 'New settings take effect after this turn' },
  interaction: { 'zh-Hans': '新设置在当前交互完成后生效', en: 'New settings take effect after the current interaction' },
  write_in_progress: { 'zh-Hans': '新设置在当前操作结束后生效', en: 'New settings take effect after the current operation' },
  starting: { 'zh-Hans': '新设置在 Agent 启动后生效', en: 'New settings take effect after the agent starts' },
  surface_unknown: { 'zh-Hans': '新设置等待终端输入就绪', en: 'New settings are waiting for the terminal prompt' },
  composer_draft: { 'zh-Hans': '终端里有未发送的草稿，新设置尚未生效', en: 'An unsent terminal draft is holding up the new settings' },
  binding_changed: { 'zh-Hans': '新设置等待终端重新连接', en: 'New settings are waiting for the terminal to reconnect' },
};

/** An action is valid only for the configuration, terminal and known background tasks shown to the reader. */
export function relaunchControl({ reason, canEnd, tasks, terminalId, epoch, revision, needsTerminal }: {
  reason: AdmissionRejection['reason'];
  canEnd: boolean;
  tasks: ClaudeSessionState['background'];
  terminalId?: string;
  epoch?: number;
  revision?: number;
  needsTerminal: boolean;
}): { legacy: NativeRuntimeControl; wait: NativeConfigWait } {
  const taskRevision = createHash('sha256').update(JSON.stringify(tasks.map(task => task.taskId).sort())).digest('hex');
  const canDiscard = reason === 'live_background_work' || reason === 'background_unknown' || reason === 'composer_draft' || reason === 'surface_unknown';
  const token = `${reason}:${terminalId ?? ''}:${epoch ?? ''}:${revision ?? 0}:${taskRevision}`;
  const taskNames = tasks.map(task => task.description || task.taskId).join('\n');
  const legacy: NativeRuntimeControl = {
    owner: backendId, revision: token,
    notice: {
      tone: 'neutral',
      label: configWaitLabels[reason],
      ...(canEnd ? {
        detail: taskNames,
        action: {
          id: APPLY_CONFIG_ACTION,
          label: { 'zh-Hans': '结束后台任务并切换', en: 'End background tasks and switch' },
          hint: tasks.length ? {
            'zh-Hans': `重启会结束这个终端的全部后台任务，已识别 ${tasks.length} 个`,
            en: `Restarting ends all background tasks in this terminal (${tasks.length} identified)`,
          } : undefined,
        },
      } : {}),
    },
    ...(canDiscard ? { actions: [DISCARD_PENDING_CONFIG_ACTION] } : {}),
  };
  return { legacy, wait: { cause: reason, needsTerminal, ...(canEnd ? { apply: { token, backgroundTasks: tasks.length, taskNames } } : {}) } };
}
