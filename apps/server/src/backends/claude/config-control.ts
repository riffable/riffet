import { createHash } from 'node:crypto';
import { APPLY_CONFIG_ACTION, DISCARD_PENDING_CONFIG_ACTION, type NativeRuntimeControl } from '../../../../../packages/contracts/src/native.js';
import type { AdmissionRejection } from './admission.js';
import { backendId } from './launch.js';
import type { ClaudeSessionState } from './session-state.js';
import type { NativeConfigWait } from '../types.js';

const configWaitLabels: Record<AdmissionRejection['reason'], Record<string, string>> = {
  live_background_work: { 'zh-Hans': '后台任务结束后生效', en: 'Applies after background tasks' },
  background_unknown: { 'zh-Hans': '需在终端确认后台任务', en: 'Check background tasks in terminal' },
  foreground_busy: { 'zh-Hans': '本轮结束后生效', en: 'Applies after this turn' },
  interaction: { 'zh-Hans': '完成当前确认后生效', en: 'Applies after current prompt' },
  write_in_progress: { 'zh-Hans': '发送完成后生效', en: 'Applies after sending' },
  starting: { 'zh-Hans': 'Agent 启动后生效', en: 'Applies after agent starts' },
  surface_unknown: { 'zh-Hans': '等待终端可输入后生效', en: 'Waiting for terminal prompt' },
  composer_draft: { 'zh-Hans': '处理终端未发送内容后生效', en: 'Clear terminal draft to apply' },
  binding_changed: { 'zh-Hans': '终端重连后生效', en: 'Applies after terminal reconnects' },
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
