import { useCallback, useEffect, useRef, useState } from 'react';
import { isModelChatBackendId } from '@contracts';
import { useLingui } from '@lingui/react/macro';
import type { Attachment, AttemptGroup, MarkLocation, NativeBackendId, Session, TerminalInfo, ToolGroupId } from '@contracts';
import { api, apiFor, HttpError, messageContext, restoreNewSessionContext, listNativeCreateRequests, nativeOutboxFailure, nativeSubmissionFailure, removeNativeCreateRequest, saveNativeCreateRequest, SERVER_UNAVAILABLE_CODES, type ForkSessionResult, type MessageSearchHit, type NativeSessionCreateInput, type NativeSessionCreateResult, type ProjectRecord, type PromptContextReference, type Bootstrap } from '@/lib/api';
import { isShellTerminal } from '@/lib/backends';
import { serverOfObject } from '@/lib/server-routing';
import { promptDialog } from '@/lib/dialogs';
import { LEGACY_DEFAULT_BACKEND_ID } from '@/lib/legacy-identity';
import { toast } from '@/lib/toast';
import { errorMessage, isRecord, newId } from '@/lib/utils';
import { sortSessionsByActivity } from '@/lib/session-order';
import { baseTitle, titleShownByRule } from '@/lib/shown-title';
import { acknowledgeRecoveredCreationDraft, type ComposerProps } from './session/Composer';
import { requestSessionDeletion } from './SessionDeletion';
import type { SessionAction } from './Sidebar';
import { isAssistantProject } from '@/lib/project-family';
import { workbenchAppearanceConnection } from '@/lib/workbench-appearance';
import { NO_PAGE } from './state/navStore';
import { useStores } from './state/stores';
import type { MessageFocus } from './session/focus-message';
import type { UiState, UiStore } from './state/uiStore';

type RecoveredCreation = NativeSessionCreateResult & { server: string; current: () => boolean };

function creationServer(input: NativeSessionCreateInput): string {
  return input.targetServerId ?? serverOfObject(input.projectId) ?? '';
}

function nativeCreatePayloadKey(input: NativeSessionCreateInput): string {
  const { commandId: _commandId, ...initialMessage } = input.initialMessage;
  return JSON.stringify({ projectId: input.projectId, projectless: input.projectless === true, backendId: input.backendId ?? LEGACY_DEFAULT_BACKEND_ID, backendProfileId: input.backendProfileId ?? 'default', title: input.title, model: input.model, mode: input.mode, approval: input.approval, toolGroups: input.toolGroups, extensionsOff: input.extensionsOff, agentMemberId: input.agentMemberId, workItemId: input.workItemId, chatConfig: input.chatConfig, initialMessage });
}

function creationWasRejected(error: unknown, body: NativeSessionCreateInput): boolean {
  if (!(error instanceof HttpError)) return false;
  if (isRecord(error.details) && error.details.accepted === true) return false;
  if (error.code && SERVER_UNAVAILABLE_CODES.has(error.code)) return true;
  return error.status >= 400 && error.status < 500 && error.status !== 408
    && ((isRecord(error.details) && error.details.accepted === false)
      || (!body.projectless && error.status !== 409));
}

export const parseTags = (value: string) => [...new Set(value.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean))];

/**
 * Leaving a conversation or project drops the composer's file references and the file preview. An
 * already empty list is left alone: a fresh `[]` would re-render everything that reads it.
 */
export function clearContext(ui: UiStore): void {
  ui.set((current) => ({ ...(current.references.length ? { references: [] } : {}), previewTarget: undefined }));
}

/**
 * Selecting, opening, creating and editing conversations, plus the native-session upkeep that
 * follows creation: replaying unconfirmed create requests, adopting the PTY, and keeping the
 * first-run seed available until the session view no longer needs it.
 */
export function useSessionActions({ setPickedServerId, serverFilter, loaded, project, session, sessions, terminals, homeBackendId, homeProfileId, loadBootstrap }: {
  loaded: boolean;
  project: ProjectRecord | undefined;
  session: Session | undefined;
  sessions: Session[];
  terminals: TerminalInfo[];
  nativeRunSeed: UiState['nativeRunSeed'];
  homeBackendId: NativeBackendId;
  homeProfileId: string | undefined;
  setPickedServerId: (id: string) => void;
  serverFilter: string;
  loadBootstrap: () => Promise<Bootstrap>;
}) {
  const { t } = useLingui();
  const { lists, nav, ui, workspace, handlers, settings: settingsStore, workItems } = useStores();
  const upsertSession = lists.upsertSession;
  const upsertTerminal = lists.upsertTerminal;
  const acceptedCreation = useRef<NativeSessionCreateInput | undefined>(undefined);
  const pendingCreation = useRef<NativeSessionCreateInput | undefined>(undefined);
  const [creationRestore, setCreationRestore] = useState<{ projectId?: string; agentMemberId?: string; draft: NonNullable<ComposerProps['restoreDraft']> }>();
  const [pendingCreations, setPendingCreations] = useState<NativeSessionCreateInput[]>([]);
  const nativeCreateRecovery = useRef<Promise<RecoveredCreation[]> | undefined>(undefined);

  const startNewSession = useCallback((prepare?: (serverId?: string) => void) => {
    const scope = serverFilter === 'local' ? '' : serverFilter === 'all' || serverFilter === 'relevant' ? undefined : serverFilter;
    if (scope && (!lists.get().servers.some(item => item.id === scope && item.outbound && item.compatible && item.online) || lists.get().linkedStatus[scope] === 'offline')) {
      toast.error(t`服务器未连接`);
      return Promise.resolve(false);
    }
    return nav.navigate(() => {
      const current = nav.get();
      const selected = lists.get().projects.find((item) => item.id === current.projectId);
      if (selected?.system === 'task-workspace') nav.rememberTaskProject(null);
      const { projects, projectlessTasks } = lists.get();
      const taskProjects = projects.filter((item) => !item.system && !item.archivedAt);
      // The 助理 has one conversation, so a new session from there is a new task, never its empty page.
      const taskProjectId = projectlessTasks
        ? taskProjects.find((item) => item.id === current.taskProjectId)?.id ?? ''
        : taskProjects.sort((a, b) => (current.projectVisits[b.id] ?? 0) - (current.projectVisits[a.id] ?? 0))[0]?.id ?? '';
      let projectId = selected?.system === 'task-workspace' ? ''
        : selected?.system === 'assistant' ? taskProjectId
        : selected?.system !== 'quick-chat' && projectlessTasks ? current.taskProjectId ?? '' : current.projectId;
      if (scope !== undefined && ((serverOfObject(projectId) ?? '') !== scope || (!projectId && !projectlessTasks))) {
        projectId = taskProjects.filter(item => (serverOfObject(item.id) ?? '') === scope)
          .sort((a, b) => (current.projectVisits[b.id] ?? 0) - (current.projectVisits[a.id] ?? 0))[0]?.id ?? '';
        if (!projectId && (scope || !projectlessTasks)) {
          prepare?.(scope);
          if (scope) {
            clearContext(ui);
            setPickedServerId(scope);
            nav.set({ projectId: '', memberId: '', sessionId: '', ...NO_PAGE });
          }
          ui.set({ sessionDirectoryOpen: true, sessionDirectoryServer: scope, mobileSidebar: false });
          return;
        }
      }
      prepare?.(serverOfObject(projectId));
      if (scope !== undefined) setPickedServerId('');
      if (projectId !== current.projectId) clearContext(ui);
      nav.set({ projectId, memberId: '', sessionId: '', ...NO_PAGE });
      ui.setMobileSidebar(false);
    });
  }, [nav, ui, lists, serverFilter, setPickedServerId, t]);
  const newSession = useCallback(() => startNewSession(), [startNewSession]);

  useEffect(() => {
    if (!loaded) return;
    let active = true;
    // StrictMode tears down and re-runs effects in development. Share the same exact
    // idempotent recovery work, but let the second setup attach its own live UI handler.
    if (!nativeCreateRecovery.current) {
      nativeCreateRecovery.current = (async () => {
        const results: RecoveredCreation[] = [];
        for (const body of listNativeCreateRequests()) {
          if (body.rejected || nativeOutboxFailure(body)) continue;
          try {
            const server = creationServer(body);
            const current = lists.captureServer(server);
            if (!current() || (!body.targetServerId && body.projectId && !lists.get().projects.some(item => item.id === body.projectId))) continue;
            const found = (await apiFor(server).sessions()).find(item => item.id === body.clientSessionId);
            if (!found || !current()) continue;
            const run = (await apiFor(server).runs(found.id, body.initialMessage.commandId)).find(item => item.sessionId === found.id && item.commandId === body.initialMessage.commandId);
            if (!run || !current()) continue;
            if (!body.draftCleared && !acknowledgeRecoveredCreationDraft(body)) continue;
            removeNativeCreateRequest(body.clientSessionId);
            results.push({ session: found, run, server, current });
          } catch { /* Keep this request visible for an explicit check. */ }
        }
        return results;
      })();
    }
    void nativeCreateRecovery.current.then(results => {
      if (!active) return;
      nativeCreateRecovery.current = undefined;
      for (const result of results) {
        if (!result.current()) continue;
        upsertSession(result.session, result.server);
        ui.set({ nativeRunSeed: { sessionId: result.session.id, run: result.run } });
      }
      setPendingCreations(listNativeCreateRequests());
    });
    return () => { active = false; };
  }, [loaded, lists, upsertSession, ui]);

  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith('riffet.outbox.v1.riffet.native-create.')) setPendingCreations(listNativeCreateRequests());
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, []);

  // Native creation returns before the dispatcher has materialized its PTY. Resolve the exact
  // terminal id as soon as the session reports it so the first accepted run appears live without
  // waiting for the background terminal-list refresh.
  const selectedSessionId = session?.id;
  const selectedTerminalId = session?.kind === 'native' ? session.terminalId : undefined;
  const selectedTerminalListed = terminals.some(item => item.id === selectedTerminalId);
  useEffect(() => {
    if (!selectedSessionId || !selectedTerminalId || selectedTerminalListed) return;
    let active = true;
    void apiFor(serverOfObject(selectedSessionId)).getTerminal(selectedTerminalId).then((found) => {
      if (!active || found.id !== selectedTerminalId || found.sessionId !== selectedSessionId || found.state === 'exited' || isShellTerminal(found)) return;
      lists.adoptTerminal(found, selectedSessionId);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [selectedSessionId, selectedTerminalId, selectedTerminalListed, lists]);

  // The seed stays until another create replaces it. The session view keeps it only while its run
  // is an un-echoed receipt, so a remount can still show the first prompt inline; once the server
  // lists the run or it settles, the seed is ignored.

  /** Resolves false when the navigation was refused (a page with unsaved changes stayed open). */
  const selectProject = useCallback((next: ProjectRecord, history: 'push' | 'replace' = 'replace') => {
    return nav.navigate(() => {
      if (next.id !== nav.get().projectId) clearContext(ui);
      if (!next.system) nav.rememberTaskProject(next.id);
      nav.set({ projectId: next.id, memberId: '', sessionId: '', ...NO_PAGE });
      ui.setMobileSidebar(false);
    }, { history });
  }, [nav, ui]);
  const selectNoProject = useCallback(() => {
    void nav.navigate(() => {
      clearContext(ui);
      nav.rememberTaskProject(null);
      nav.set({ projectId: '', memberId: '', sessionId: '', ...NO_PAGE });
      ui.setMobileSidebar(false);
    });
  }, [nav, ui]);
  const selectSession = useCallback((next: Session, history: 'push' | 'replace' = 'replace', focus?: MessageFocus, options?: { recordReturn?: boolean }) => {
    return nav.navigate(() => {
      if (next.id !== nav.get().sessionId) clearContext(ui);
      nav.set({
        ...nav.resolveSelection(next), ...NO_PAGE,
        focusMessage: focus ? { sessionId: next.id, focus } : undefined,
        ...(next.id !== nav.get().sessionId ? { sessionView: undefined } : {}),
      });
      ui.setMobileSidebar(false);
    }, { history, ...(options?.recordReturn === false ? { recordReturn: false } : {}) });
  }, [nav, ui]);

  /**
   * Opens a conversation search result. The conversation is selected first, and the transcript is
   * told which message to show; it scrolls there once that row exists, which may be after the
   * stream arrives or after a page of older history. When the message is older than anything
   * loaded, the transcript pages back for it, and stays on the conversation if it never turns up.
   */
  const openMessageHit = (hit: MessageSearchHit) => {
    const target = lists.get().sessions.find((item) => item.id === hit.sessionId);
    if (!target) return;
    void selectSession(target, 'push', { messageId: hit.messageId, runId: hit.runId });
  };

  /**
   * Opens a 收藏 where it is now: the server re-locates the message (rewriting a stale anchor), and
   * the transcript is focused on it the way a search result is. A mark whose message is gone still
   * opens its conversation, since the conversation is the closest thing left to it.
   */
  const openMark = async (id: string, history: 'push' | 'replace' = 'push') => {
    const intent = nav.beginNavigationIntent();
    let location: MarkLocation;
    try { location = await api.locateMark(id, nav.navigationSignal()); }
    catch (error) { if (intent === nav.getNavigationRevision()) toast.error(errorMessage(error, t`无法定位这条收藏`)); return false; }
    if (intent !== nav.getNavigationRevision()) return false;
    const { mark } = location;
    const target = lists.get().sessions.find((item) => item.id === mark.sessionId);
    if (!target) { toast.info(t`原会话已不存在，只能查看收藏里保存的内容`); return false; }
    const focus = location.found ? { messageId: location.messageId, aliases: [mark.anchor.messageId, ...(mark.anchor.aliases ?? [])], ...(mark.quote ? { quote: mark.quote } : {}) } : undefined;
    const moved = await selectSession(target, history, focus);
    if (moved && !location.found) toast.info(t`原文已找不到，已打开所在会话`);
    return moved;
  };

  /** Opens a conversation the workbench launched on the reader's behalf (fork, handoff, attempt, template). */
  const openLaunched = useCallback((result: ForkSessionResult) => {
    const show = () => {
      if (result.project) lists.upsertProject(result.project);
      upsertSession(result.session);
      // The server marks the source handed off in the same request; reflect it before the next refresh.
      const origin = result.session.origin;
      if (origin?.kind === 'handoff' && origin.sessionId) lists.markHandedOff(origin.sessionId, result.session.id);
      if (result.run) ui.set({ nativeRunSeed: { sessionId: result.session.id, run: result.run } });
      void selectSession(result.session, 'push');
    };
    // Isolated templates create a new worktree project along with the session. Opening that
    // session before its project is loaded would render the no-project screen instead.
    if (result.project || lists.get().projects.some((item) => item.id === result.session.projectId)) show();
    else {
      const intent = nav.beginNavigationIntent();
      void loadBootstrap().then(() => { if (intent === nav.getNavigationRevision()) show(); })
        .catch((error) => toast.error(errorMessage(error, t`无法刷新项目列表`)));
    }
  }, [upsertSession, lists, ui, selectSession, nav, loadBootstrap, t]);

  const findSession = useCallback((id: string) => sessions.find((item) => item.id === id), [sessions]);
  const openResolvedSession = useCallback((target: Session, options?: { recordReturn?: boolean; split?: boolean; fromPaneId?: string; focus?: MessageFocus }) => {
    if (!options?.focus && options?.split && workspace.openSession(target.id, { split: true, ...(options.fromPaneId ? { fromPaneId: options.fromPaneId } : {}) })) {
      ui.setMobileSidebar(false);
      return Promise.resolve(true);
    }
    return selectSession(target, 'push', options?.focus, options);
  }, [workspace, ui, selectSession]);
  const openSessionById = useCallback(async (id: string, options?: {
    recordReturn?: boolean; split?: boolean; fromPaneId?: string; focus?: MessageFocus;
    signal?: AbortSignal; accepts?: (session: Session) => boolean;
  }) => {
    const open = (target: Session) => {
      if (options?.signal?.aborted) return false;
      if (options?.accepts && !options.accepts(target)) {
        toast.info(t`原消息已不可用`);
        return false;
      }
      return openResolvedSession(target, options);
    };
    const target = lists.get().sessions.find((item) => item.id === id);
    if (target) return open(target);
    const intent = nav.beginNavigationIntent();
    try {
      await loadBootstrap();
      if (options?.signal?.aborted || intent !== nav.getNavigationRevision()) return false;
      const found = lists.get().sessions.find((item) => item.id === id);
      if (found) return open(found);
      toast.info(t`该会话已不存在`);
    } catch (error) {
      if (!options?.signal?.aborted && intent === nav.getNavigationRevision()) toast.error(errorMessage(error, t`无法刷新会话列表`));
    }
    return false;
  }, [lists, nav, openResolvedSession, loadBootstrap, t]);

  /** An imported conversation may have created its project, so the lists reload before it opens. */
  const openImported = useCallback(async (imported: Session) => {
    upsertSession(imported);
    if (!lists.get().projects.some((item) => item.id === imported.projectId)) await loadBootstrap();
    handlers.selectSession(imported);
  }, [upsertSession, lists, loadBootstrap, handlers]);

  /** Each attempt lives in a new worktree project, so the lists reload before the group page opens. */
  const onAttemptsStarted = useCallback((group: AttemptGroup) => {
    const intent = nav.beginNavigationIntent();
    void loadBootstrap().then(() => { if (intent === nav.getNavigationRevision()) void nav.navigate(() => nav.openAttemptsGroup(group.id), { history: 'push' }); }).catch((error) => toast.error(errorMessage(error, t`无法刷新项目列表`)));
  }, [loadBootstrap, nav, t]);

  const assistantCreationConnection = (body: NativeSessionCreateInput) => {
    const origin = nav.get();
    if (body.workItemId || origin.sessionId || origin.projectId !== body.projectId) return;
    if (isAssistantProject(lists.get().projects.find(item => item.id === body.projectId))) return workbenchAppearanceConnection();
  };

  /** Native creation and first-message acceptance share one idempotent request. */
  /** `projectId` defaults to the selected project. */
  /**
   * `mode` absent takes the backend's saved default. `workItemId` starts that 任务; `follow: false`
   * keeps the reader where they are (the board) instead of opening the new conversation.
   */
  const createNative = async ({ projectId, projectless, title, prompt, attachments, context, mode, model, approval, toolGroups, extensionsOff, backendId, backendProfileId, workItemId, agentMemberId, chatConfig, follow = true, onAccepted, onStored }: { projectId?: string; projectless?: boolean; title?: string; prompt: string; attachments: Attachment[]; context: PromptContextReference[]; mode?: string; model?: string; approval?: string; toolGroups?: ToolGroupId[]; extensionsOff?: string[]; backendId?: NativeBackendId; backendProfileId?: string | null; workItemId?: string; agentMemberId?: string; chatConfig?: import('@contracts').ModelChatConfigPatch; follow?: boolean; onAccepted?: (session: Session) => void; onStored?: () => boolean }) => {
    const targetProjectId = projectless ? undefined : projectId ?? project?.id;
    if ((!targetProjectId && !projectless) || ui.get().creating) return false;
    const server = serverOfObject(workItemId ?? targetProjectId) ?? '';
    if (targetProjectId && (serverOfObject(targetProjectId) ?? '') !== server) return false;
    const currentLink = lists.captureServer(server);
    const targetBackendId = backendId ?? homeBackendId;
    // An explicit null starts without a profile, which is how the quick-chat backend runs.
    const targetProfileId = backendProfileId === null ? undefined : backendProfileId ?? (backendId ? undefined : homeProfileId);
    ui.set({ creating: true });
    try {
      const candidate: NativeSessionCreateInput = {
        clientSessionId: newId(),
        targetServerId: server,
        ...(targetProjectId ? { projectId: targetProjectId } : { projectless: true }),
        ...(title ? { title } : {}),
        backendId: targetBackendId,
        ...(targetProfileId ? { backendProfileId: targetProfileId } : {}),
        ...(mode ? { mode } : {}),
        ...(model ? { model } : {}),
        ...(approval ? { approval } : {}),
        ...(toolGroups ? { toolGroups } : {}),
        ...(extensionsOff ? { extensionsOff } : {}),
        ...(workItemId ? { workItemId } : {}),
        ...(agentMemberId ? { agentMemberId } : {}),
        ...(chatConfig ? { chatConfig } : {}),
        initialMessage: {
          commandId: newId(),
          text: prompt.trim(),
          ...(attachments.length ? { attachments: attachments.map(({ id }) => ({ id })) } : {}),
          ...messageContext(context),
        },
      };
      const prior = listNativeCreateRequests().filter(item => !item.rejected
        && creationServer(item) === server && item.projectId === candidate.projectId && item.agentMemberId === candidate.agentMemberId && item.workItemId === candidate.workItemId);
      const matching = prior.find((item) => nativeCreatePayloadKey(item) === nativeCreatePayloadKey(candidate));
      if (matching && nativeOutboxFailure(matching)) return false;
      if (prior.length && !matching) {
        toast.error(t`上一条消息尚未确认，请先检查状态`);
        return false;
      }
      const body = matching ?? candidate;
      saveNativeCreateRequest(body);
      const origin = nav.get();
      const navigationRevision = nav.getNavigationRevision();
      const defaultsRevision = settingsStore.revision();
      try {
        const connection = follow ? await assistantCreationConnection(body) : undefined;
        if (!currentLink()) { setPendingCreations(listNativeCreateRequests()); return false; }
        const result = await api.createNativeSession(body, connection);
        if (!currentLink()) { setPendingCreations(listNativeCreateRequests()); return false; }
        acceptedCreation.current = body;
        if (result.project) lists.upsertProject(result.project, server);
        // Persist the full accepted selector, including effort, even when the first turn used a catalog default.
        // A team member's choice belongs to that member, not the composer's global defaults.
        const targetProject = lists.get().projects.find((item) => item.id === targetProjectId);
        const ownerMemberId = agentMemberId
          ?? targetProject?.agentMemberId
          ?? (isAssistantProject(targetProject)
            ? lists.get().teamMembers.find((item) => !item.archivedAt && item.projectId === targetProjectId)?.id
            : undefined);
        if (!server && !matching && !isModelChatBackendId(targetBackendId) && body.model && ownerMemberId) {
          void api.updateTeamMember(ownerMemberId, {
            target: { backendId: targetBackendId, profileId: result.session.backendProfileId ?? targetProfileId ?? null, model: result.session.model ?? body.model },
          }).then((member) => lists.upsertTeamMember(member), () => undefined);
        }
        // A 任务's own model (and a linked server's own agent/provider) must not overwrite this server's composer defaults.
        else if (!matching && !workItemId && !server && !isModelChatBackendId(targetBackendId) && body.model && settingsStore.revision() === defaultsRevision) settingsStore.remember(targetBackendId, { model: result.session.model ?? body.model, profileId: result.session.backendProfileId ?? targetProfileId });
        upsertSession(result.session, server);
        ui.set({ nativeRunSeed: { sessionId: result.session.id, run: result.run } });
        onAccepted?.(result.session);
        // The reader may have moved on while the request was in flight; only follow it if not.
        const current = nav.get();
        if (follow && nav.getNavigationRevision() === navigationRevision && current.projectId === origin.projectId && current.sessionId === origin.sessionId) {
          void selectSession(result.session, 'push', undefined, { recordReturn: false });
        }
      } catch (error) {
        if (creationWasRejected(error, body)) {
          if (onStored || body.draftCleared) {
            const rejected = { ...body, rejected: true, failure: nativeSubmissionFailure(error) };
            saveNativeCreateRequest(rejected, true);
            if (onStored) {
              pendingCreation.current = rejected;
              if (!onStored()) pendingCreation.current = undefined;
            }
          } else {
            removeNativeCreateRequest(body.clientSessionId);
            toast.error(errorMessage(error, t`无法创建会话`));
          }
          setPendingCreations(listNativeCreateRequests());
          return false;
        }
        pendingCreation.current = body;
        setPendingCreations(listNativeCreateRequests());
        return true;
      }
      return true;
    } catch (error) {
      toast.error(errorMessage(error, t`无法创建会话`));
      return false;
    } finally { ui.set({ creating: false }); }
  };

  const recoverCreation = async (requested: NativeSessionCreateInput, retry: boolean | 'restore' = false) => {
    if (ui.get().creating) return;
    const pending = listNativeCreateRequests();
    const body = pending.find(item => item.clientSessionId === requested.clientSessionId);
    if (!body) { setPendingCreations(pending); return; }
    const navigationRevision = nav.getNavigationRevision();
    ui.set({ creating: true });
    try {
      const server = creationServer(body);
      const currentLink = lists.captureServer(server);
      const originalProject = () => lists.get().projects.find(item => item.id === body.projectId && !item.archivedAt && (serverOfObject(item.id) ?? '') === server);
      if (!currentLink() || (body.targetServerId === undefined && body.projectId && !originalProject())) throw new Error(t`服务器未连接`);
      if (retry === 'restore') {
        if (body.projectId && !originalProject()) throw new Error(t`找不到项目`);
        if (!body.rejected) throw new Error(t`暂时无法确认是否已发送，请先检查状态`);
        const files = await Promise.all((body.initialMessage.attachments ?? []).map(async ({ id }) => {
          try { return { attachment: await apiFor(server).attachmentMetadata(id, body.projectId) }; }
          catch (error) { return { missing: { key: `missing:${id}`, attachmentId: id, name: t`附件`, size: 0, image: false, error: error instanceof HttpError && error.status === 404 ? t`请重新选择文件` : t`无法读取附件` } }; }
        }));
        if (navigationRevision !== nav.getNavigationRevision() || !currentLink()) return;
        void nav.navigate(() => {
          if (!currentLink() || (body.projectId && !originalProject())) return;
          const projectId = body.projectId ?? '';
          setPickedServerId(server);
          if (nav.get().projectId !== projectId) clearContext(ui);
          nav.set({ projectId, memberId: body.agentMemberId ?? '', sessionId: '', ...NO_PAGE });
          setCreationRestore({ projectId: projectId || undefined, agentMemberId: body.agentMemberId, draft: {
            text: body.initialMessage.text,
            attachments: files.flatMap(item => item.attachment ? [item.attachment] : []),
            context: restoreNewSessionContext(body.initialMessage),
            missingAttachments: files.flatMap(item => item.missing ? [item.missing] : []),
            nonce: Date.now(),
            onPersisted: () => {
              removeNativeCreateRequest(body.clientSessionId);
              setPendingCreations(listNativeCreateRequests());
              setCreationRestore(undefined);
            },
          } });
        });
        return;
      }
      const blocked = nativeOutboxFailure(body);
      if (body.rejected || (retry && blocked)) return;
      let result: NativeSessionCreateResult | undefined;
      if (retry) {
        const connection = await assistantCreationConnection(body);
        if (!currentLink()) return;
        result = await api.createNativeSession(body, connection);
      } else {
        const found = (await apiFor(server).sessions()).find(item => item.id === body.clientSessionId);
        const run = found && currentLink() ? (await apiFor(server).runs(found.id, body.initialMessage.commandId)).find(item => item.sessionId === found.id && item.commandId === body.initialMessage.commandId) : undefined;
        if (found && run) result = { session: found, run };
      }
      if (!result || !currentLink()) return;
      if (blocked) {
        // This id has multiple saved payloads. A read can show the server's receipt, but it
        // cannot decide which copy of the input the browser should release.
        upsertSession(result.session, server);
        if (navigationRevision === nav.getNavigationRevision()) handlers.selectSession(result.session);
        return;
      }
      if (!body.draftCleared && !acknowledgeRecoveredCreationDraft(body)) throw new Error(t`草稿无法保存到浏览器，刷新后会丢失`);
      removeNativeCreateRequest(body.clientSessionId);
      if (result.project) lists.upsertProject(result.project, server);
      upsertSession(result.session, server);
      ui.set({ nativeRunSeed: { sessionId: result.session.id, run: result.run } });
      if (retry && navigationRevision === nav.getNavigationRevision()) handlers.selectSession(result.session);
    } catch (error) {
      if (retry === true && creationWasRejected(error, body)) {
        try { saveNativeCreateRequest({ ...body, rejected: true, failure: nativeSubmissionFailure(error) }, true); }
        catch (storageError) { toast.error(errorMessage(storageError, t`无法保存待发送消息，请检查浏览器存储空间`)); return; }
        return;
      }
      toast.error(errorMessage(error, t`无法检查状态，请稍后重试`));
    }
    finally { setPendingCreations(listNativeCreateRequests()); ui.set({ creating: false }); }
  };

  const reopenNative = async (target: Session) => {
    ui.set({ creating: true, startingNativeId: target.id });
    try {
      const opened = await api.startSession<TerminalInfo | { session: Session; terminal?: TerminalInfo }>(target.id);
      if ('session' in opened) { upsertSession(opened.session); if (opened.terminal) upsertTerminal(opened.terminal); }
      else { upsertTerminal(opened); upsertSession({ ...target, terminalId: opened.id, state: 'running' }); }
      ui.set({ startingNativeId: undefined });
      await loadBootstrap();
    }
    catch (error) { toast.error(errorMessage(error, t`无法重新打开终端`)); }
    finally { ui.set({ startingNativeId: undefined, creating: false }); }
  };

  const sessionAction = async (target: Session, action: SessionAction) => {
    try {
      if (action === 'pin') {
        upsertSession(await api.updateSession(target.id, { pinned: !target.pinnedAt }));
      } else if (action === 'listed') {
        upsertSession(await api.updateSession(target.id, { listed: !target.listed }));
      } else if (action === 'rename') {
        const shown = target.title, current = baseTitle(target);
        const title = await promptDialog({ title: t`重命名会话`, ...(titleShownByRule(target) ? { description: t`按标题规则显示为「${shown}」` } : {}), initial: current, confirmLabel: t`保存`, multiline: true });
        if (!title?.trim() || title.trim() === current) return;
        upsertSession(await api.updateSession(target.id, { title: title.trim() }));
      } else if (action === 'tags') {
        const value = await promptDialog({ title: t`会话标签`, description: t`多个标签用逗号分隔`, initial: (target.tags ?? []).join(', '), confirmLabel: t`保存` });
        if (value === null) return;
        upsertSession(await api.updateSession(target.id, { tags: parseTags(value) }));
      } else if (action === 'delete') {
        await requestSessionDeletion(target);
      } else if (action === 'work-item') {
        const serverId = serverOfObject(target.id);
        const currentLink = lists.captureServer(serverId);
        const result = await apiFor(serverId).setSessionWorkItem(target.id, { workItemId: 'new' });
        if (!currentLink()) return;
        lists.upsertSession(result.session, serverId);
        if (result.workItem) {
          const task = result.workItem;
          workItems.accept(task, serverId);
          toast.success(t`已转为任务 #${result.workItem.number}`, { action: { label: t`查看`, onClick: () => { void nav.navigate(() => nav.openTaskDetail(task.id), { history: 'push' }); } } });
        }
      } else {
        const archiving = !target.archivedAt;
        const wasSelected = nav.get().sessionId === target.id;
        if (archiving && wasSelected && !(await nav.navigate(() => {}))) return;
        const updated = await api.updateSession(target.id, { archived: archiving });
        upsertSession(updated);
        // Only if the reader is still on it: switching away while the request ran is not overruled.
        if (archiving && wasSelected && nav.get().sessionId === target.id) {
          // Any of the 助理's or a team member's conversations leaves you on its page: they are not listed.
          if (target.agentMemberId || isAssistantProject(lists.get().projects.find((item) => item.id === target.projectId))) {
            clearContext(ui);
            nav.set({ projectId: target.projectId, memberId: target.agentMemberId ?? nav.get().memberId, sessionId: '', ...NO_PAGE });
          } else {
            // Land on the neighbouring conversation, as the sidebar lists it, rather than an empty composer.
            const siblings = sortSessionsByActivity(lists.get().sessions.filter((item) => item.projectId === target.projectId && !item.agentMemberId && (item.id === target.id || !item.archivedAt)));
            const at = siblings.findIndex((item) => item.id === target.id);
            const neighbour = siblings[at + 1] ?? siblings[at - 1];
            if (neighbour) selectSession(neighbour); else newSession();
          }
        }
        const undo = async () => {
          try {
            const restored = await api.updateSession(target.id, { archived: false });
            upsertSession(restored);
            if (wasSelected) handlers.selectSession(restored);
          } catch (error) { toast.error(errorMessage(error, t`撤销失败`)); }
        };
        if (archiving) toast.success(t`已归档「${target.title}」`, { action: { label: t`撤销`, onClick: () => void undo() } });
      }
    } catch (error) { toast.error(errorMessage(error, t({ message: '操作失败', context: 'workbench-action-failed' }))); }
  };

  return { creationRestore, pendingCreations, recoverCreation, startNewSession, newSession, selectProject, selectNoProject, acknowledgeCreation: (recover = false) => {
    if (pendingCreation.current) {
      const pending = pendingCreation.current;
      if (recover && !acknowledgeRecoveredCreationDraft(pending)) return;
      saveNativeCreateRequest({ ...pending, draftCleared: true }, true);
      pendingCreation.current = undefined;
      setPendingCreations(listNativeCreateRequests());
      return;
    }
    const body = acceptedCreation.current;
    if (!body || (recover && !acknowledgeRecoveredCreationDraft(body))) return;
    removeNativeCreateRequest(body.clientSessionId);
    acceptedCreation.current = undefined;
  }, selectSession, openMessageHit, openMark, openLaunched, findSession, openSessionById, openImported, onAttemptsStarted, createNative, reopenNative, sessionAction };
}
