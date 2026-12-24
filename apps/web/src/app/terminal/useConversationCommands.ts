import { useCallback, useMemo, useRef, type RefObject } from 'react';
import { useLingui } from '@lingui/react/macro';
import { defaultBackendMode, type DiscussionSource, type ModelInfo, type NativeBackendCapabilities, type Session } from '@contracts';
import { api } from '@/lib/api';
import { promptDialog } from '@/lib/dialogs';
import { catalogEntry, catalogParams, catalogSelection, isOn, paramKind, type parseSelection, pickedSelection, toggledValue } from '@/lib/models';
import { toast } from '@/lib/toast';
import { errorMessage } from '@/lib/utils';
import { workbenchAppearanceConnection } from '@/lib/workbench-appearance';
import { useSidebarViews } from '../panels/useSidebarViews';
import { goalStatusLabel } from '../session/ComposerDock';
import type { SlashCommand, TimelineItem } from '../session/model';
import { leadingSlashCommand } from '../session/slashMenu';
import { discussionFromLatest } from '../session/SideDiscussion';
import type { useSlashCatalog } from '../session/useSlashCatalog';
import type { useSessionSync } from '../session/useSessionSync';
import { useLists, useStores } from '../state/stores';
import { conversationSlashRoutes, nativeSlashRoutes, type NativeRoutes } from '../session/slashRouting';
import type { QueryName } from './ConversationQueries';
import type { useNativeSendCommands } from './useNativeSendCommands';
import type { useNativeQueueDock } from './useNativeQueue';

type Submit = ReturnType<typeof useNativeSendCommands>['submit'];
type SendLater = ReturnType<typeof useNativeQueueDock>['sendLater'];
interface Options {
  session: Session;
  selection: ReturnType<typeof parseSelection>;
  capabilities?: NativeBackendCapabilities;
  provider: NativeRoutes;
  refreshSlash: ReturnType<typeof useSlashCatalog>['refresh'];
  catalog: ModelInfo[];
  working: boolean;
  assistantMain: boolean;
  canFork: boolean;
  openQuery: (name: QueryName) => void;
  openTerminal?: () => void;
  openHandoff?: () => void;
  discussionAllowed: boolean;
  paneActive: boolean;
  timeline: RefObject<readonly TimelineItem[]>;
  recipientAlive: RefObject<boolean>;
  openPicker: (picker: 'permissions' | 'model') => void;
  changeModel: (value: string) => Promise<Session | undefined>;
  changeMode: (mode: string) => Promise<Session | void>;
  fork: (note: string) => Promise<boolean | void>;
  discuss: (source: DiscussionSource) => void;
  openDiscussion: (session: Session) => void;
  onSessionChanged: (session: Session) => void;
  onError: (error: string) => void;
  send: ReturnType<typeof useSessionSync>['send'];
  submit: Submit;
  sendLater: SendLater;
}

type Draft = Parameters<Submit>;
interface Action extends SlashCommand {
  enabled: boolean;
  query?: boolean;
  readOnly?: boolean;
  acceptsContext?: (args: string) => boolean;
  run: (args: string, draft: Draft) => boolean | Promise<boolean>;
}

/**
 * Workbench actions exist only in a mounted conversation. Never publish them as server commands:
 * queued messages, other clients and background tasks have no picker or pane to open.
 * Menu visibility and submission are derived from the same handlers. Read streaming state only
 * when invoked, so each incoming token doesn't rebuild the composer's menu.
 */
export function useConversationCommands(options: Options) {
  const { t } = useLingui();
  const { handlers, ui } = useStores();
  const { session, selection, capabilities, provider, catalog, working, assistantMain, canFork, discussionAllowed, paneActive } = options;
  const project = useLists(state => state.projects.find(item => item.id === session.projectId));
  const changes = useSidebarViews(project, session.id).some(view => view.id === 'changes');
  const terminal = !!options.openTerminal;
  const handoff = !!options.openHandoff;
  const latest = useRef(options);
  latest.current = options;
  const actions = useMemo<Action[]>(() => {
    const planId = provider.policy?.planMode ?? 'plan';
    const plan = capabilities?.supportsModeSelection && capabilities.modes.find(option => option.id === planId);
    const canDiscuss = discussionAllowed && capabilities?.supportsDiscussion === true;
    const fast = catalogParams(catalog, selection.model, selection.params).find(p => paramKind(p) === 'fast');
    const canModel = !!capabilities?.supportsModelSelection;
    const noArguments = (args: string) => {
      if (args) throw new Error(t`这条命令不接受参数`);
    };
    const open = (name: string, description: string, enabled: boolean, show: (current: Options) => void): Action => ({
      name, description, enabled, readOnly: true,
      run(args) { noArguments(args); show(latest.current); return true; },
    });
    const query = (name: QueryName, description: string, enabled = true): Action => ({
      ...open(name, description, enabled, current => current.openQuery(name)), query: true,
    });
    const ask = async (question: string) => {
      const current = latest.current;
      const source = await discussionFromLatest(current.timeline.current, question, current.session.id);
      if (!source) throw new Error(t`还没有可供讨论的回答`);
      if (source.session) current.onSessionChanged(source.session);
      if (current.recipientAlive.current && current.session.id === latest.current.session.id) {
        if (source.session) current.openDiscussion(source.session);
        else current.discuss(source);
      }
      return true;
    };
    const managed: Action[] = [];
    for (const { name, goal: controls, kind } of provider.commands.values()) {
      if (!controls || kind === 'skill') continue;
      managed.push({ name, goal: controls, description: t`查看或设置目标`, enabled: true,
        run: async (args, [, , , stored]) => {
          const current = latest.current;
          const goal = current.session.goal;
          if (!args) {
            toast.info(goal ? `${goalStatusLabel(goal)} · ${goal.objective}` : t`尚未设置目标`);
            return true;
          }
          if (args === 'edit') {
            const edited = await promptDialog({ title: t`编辑目标`, initial: goal?.objective, confirmLabel: t`保存`, multiline: true });
            if (!edited?.trim() || !current.recipientAlive.current || current.session.id !== latest.current.session.id) return false;
            // Another client can replace the thread or change the provider while this dialog is open.
            const next = latest.current;
            const entry = next.provider.commands.get(name);
            if (current.session.nativeSessionId !== next.session.nativeSessionId
              || current.session.backendId !== next.session.backendId
              || current.session.backendProfileId !== next.session.backendProfileId
              || current.session.configRevision !== next.session.configRevision
              || goal?.objective !== next.session.goal?.objective
              || entry?.kind === 'skill' || entry?.path || entry?.goal?.maxLength !== controls.maxLength) {
              throw new Error(t`会话或目标已变更，请重新编辑`);
            }
            args = edited.trim();
            if (['clear', 'pause', 'resume', 'edit'].includes(args)) throw new Error(t`目标不能与子命令同名`);
          }
          // A goal mutation is a native command, never steering text. The server queues it if busy.
          const { maxLength } = controls;
          if (Array.from(args).length > maxLength) throw new Error(t`目标最多 ${maxLength} 个字符`);
          const sent = await current.submit(`/${name} ${args}`, [], [], stored);
          if (sent && plan && current.session.mode === plan.id && args !== 'clear' && args !== 'pause') {
            toast.info(t`先用 /plan off 退出计划模式，再用 /${name} resume 开始执行`);
          }
          return sent;
        },
      });
    }
    if (provider.autoCompact) {
      const { name, minTokens } = provider.autoCompact;
      managed.push({ name, autoCompact: { minTokens }, description: t`设置自动压缩阈值`, enabled: true, query: true,
        run: async (_, [, , , stored]) => {
          const current = latest.current;
          const value = (await promptDialog({
            title: t`自动压缩阈值`, description: t`当前模型的阈值最低为 ${minTokens} tokens，输入 auto 恢复默认值。`,
            placeholder: '900k', confirmLabel: t`应用`,
          }))?.trim().toLowerCase();
          if (!value || !current.recipientAlive.current) return false;
          if (value !== 'auto') {
            const match = /^(\d+)([km]?)$/.exec(value);
            const tokens = Number(match?.[1]) * (match?.[2] === 'm' ? 1_000_000 : match?.[2] === 'k' ? 1000 : 1);
            if (!Number.isSafeInteger(tokens) || tokens < minTokens) throw new Error(t`请输入 auto 或至少 ${minTokens} tokens`);
          }
          // The meter can stay mounted across extension edits without reopening the slash menu.
          const listing = await current.refreshSlash();
          const next = latest.current;
          if (!current.recipientAlive.current || current.session.id !== next.session.id) return false;
          if (!listing || listing.reason) throw new Error(t`命令目录未完整加载`);
          const confirmed = nativeSlashRoutes(listing).autoCompact;
          if (current.session.nativeSessionId !== next.session.nativeSessionId
            || current.session.backendId !== next.session.backendId
            || current.session.backendProfileId !== next.session.backendProfileId
            || current.session.model !== next.session.model
            || current.session.configRevision !== next.session.configRevision
            || confirmed?.name !== name || confirmed.minTokens !== minTokens) {
            throw new Error(t`会话或模型已变更，请重新设置`);
          }
          return next.submit(`/${name} ${value}`, [], [], stored);
        },
      });
    }
    // Alias the advertised compression action only when its native spelling differs.
    const compact = provider.compact;
    if (compact && !provider.commands.has('compact')) {
      managed.push({ name: 'compact', description: t`压缩上下文`, enabled: !working,
        run: (args, [, , , stored]) => {
          noArguments(args);
          return latest.current.submit(`/${compact}`, [], [], stored);
        },
      });
    }
    return [
      ...managed,
      { name: 'plan', description: t`进入计划模式`, enabled: !working && !!plan,
        acceptsContext: args => !!args && args !== 'off',
        run: async (args, [, attachments, context, stored]) => {
          const current = latest.current;
          if (leadingSlashCommand(args)) throw new Error(t`请先切换到计划模式，再单独发送命令`);
          const mode = args === 'off' ? defaultBackendMode(capabilities) : planId;
          if (args === 'off' && mode === planId) throw new Error(t`请在权限菜单中选择工作模式`);
          const updated = current.session.mode === mode ? current.session : await current.changeMode(mode);
          if (!updated || updated.id !== latest.current.session.id || !current.recipientAlive.current) return false;
          if (updated.mode !== mode || updated.configPending) throw new Error(t`工作模式尚未生效，输入已保留`);
          if (!args || args === 'off') {
            toast.info(mode === planId ? t`已进入计划模式` : t`已退出计划模式`);
            return true;
          }
          return current.send(args, attachments, context, stored, assistantMain ? workbenchAppearanceConnection : undefined, updated.configRevision ?? 0);
        } },
      { name: 'model', description: t`切换模型`, enabled: canModel, run: async args => {
        if (!args) { latest.current.openPicker('model'); return true; }
        const entry = catalogEntry(catalog, args);
        if (!entry) throw new Error(t`当前提供商没有这个模型`);
        return !!await latest.current.changeModel(pickedSelection(catalog, entry.value, selection.params));
      } },
      { name: 'fast', description: fast && isOn(fast) ? t`关闭快速模式` : t`启用快速模式，用量更高`, enabled: canModel && !!fast, run: async args => {
        if (!fast || (args && args !== 'on' && args !== 'off')) throw new Error(t`用法：/fast [on|off]`);
        const value = toggledValue(fast, args ? args === 'on' : !isOn(fast));
        return !!await latest.current.changeModel(catalogSelection(catalog, selection.model, { ...selection.params, [fast.id]: value }, fast.id));
      } },
      open('permissions', t`权限模式`, !!capabilities?.supportsPermissionSelection && !!capabilities.permissions.length, current => current.openPicker('permissions')),
      query('context', t`上下文用量`),
      query('usage', t`账号额度`, capabilities?.supportsUsage === true),
      query('mcp', t`MCP 服务`, !!session.projectId && !!capabilities?.supportsMcpQuery),
      query('skills', t`会话技能`),
      query('help', t`可用命令`),
      query('status', t`会话状态`),
      open('diff', t`查看变更`, paneActive && changes, () => { ui.openPanelTab('changes'); }),
      open('terminal', t`打开终端`, terminal, current => current.openTerminal?.()),
      open('handoff', t`交接会话…`, handoff && !working, current => current.openHandoff?.()),
      { name: 'checkpoint', description: t`保存检查点`, enabled: changes && !working, run: async title => {
        const { session } = latest.current;
        await api.createCheckpoint(session.projectId, { sessionId: session.id, title: title || undefined });
        toast.success(t`已保存检查点`);
        return true;
      } },
      { name: 'btw', description: t`在侧边讨论`, enabled: canDiscuss, run: ask },
      { name: 'side', description: t`在侧边讨论`, enabled: canDiscuss, run: ask },
      { name: 'fork', description: t`另开会话`, enabled: canFork && !working, run: async args => !!await latest.current.fork(args) },
      { name: 'rename', description: t`重命名会话`, enabled: true, run: async args => {
        const current = latest.current;
        if (!args) handlers.sessionAction(current.session, 'rename');
        else current.onSessionChanged(await api.updateSession(current.session.id, { title: args }));
        return true;
      } },
    ];
  }, [provider, catalog, selection, capabilities, session.projectId, working, canFork, assistantMain, discussionAllowed, paneActive, changes, terminal, handoff, handlers, ui, t]);

  const routes = useMemo(() => conversationSlashRoutes(provider, actions), [provider, actions]);
  const submit = useCallback<Submit>(async (...draft) => {
    const current = latest.current;
    const route = routes.resolve(draft[0]);
    if (!route) return current.submit(...draft);
    try {
      const { action, args, name } = route;
      if (route.pending) throw new Error(t`命令目录未完整加载`);
      if (!route.available || !action) throw new Error(t`当前会话无法使用 /${name}`);
      if ((draft[1].length || draft[2].length) && !action.acceptsContext?.(args)) throw new Error(t`请先移除附件和引用`);
      return await action.run(args, draft);
    } catch (error) {
      current.onError(errorMessage(error));
      return false;
    }
  }, [routes, t]);
  const sendLater = useCallback<SendLater>((text, ...rest) => {
    if (routes.resolve(text)) {
      latest.current.onError(t`这条命令不能定时发送`);
      return Promise.resolve(false);
    }
    return latest.current.sendLater(text, ...rest);
  }, [routes, t]);
  const windowCommand = provider.autoCompact?.name;
  const editAutoCompact = useCallback(() => { if (windowCommand) void submit(`/${windowCommand}`, [], []); }, [submit, windowCommand]);
  return { editAutoCompact: windowCommand ? editAutoCompact : undefined, menu: routes.menu, allowUnknown: routes.allowUnknown, resolve: routes.resolve, submit, sendLater };
}
