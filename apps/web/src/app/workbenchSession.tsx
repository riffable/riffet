import { SETTING_DEFAULTS, type AppSettings, type AttemptGroup, type ModelChatPinnedDoc, type ModelInfo, type NativeBackendCatalogEntry, type NativeBackendId, type NativeProfileContinuation, type Run, type Session, type TerminalInfo } from '@contracts';
import type { ReactNode } from 'react';
import type { ForkSessionResult, ProjectRecord, PromptContextReference } from '@/lib/api';
import { isShellTerminal, sessionBackend } from '@/lib/backends';
import { serverOfObject } from '@/lib/server-routing';
import type { HeaderSlots } from './Header';
import { ModelChatSession } from './model-chat/ModelChatSession';
import type { MessageFocus } from './session/focus-message';
import type { SessionOutput } from './session/sessionAsideModel';
import { SessionFrame } from './session/sessionFrame';
import type { SessionView } from './state/navStore';
import { NativeSession } from './terminal/NativeSession';
import type { CustomPanelChrome } from './WorkbenchPanels';

/**
 * What every conversation the workbench mounts takes the same way, whether it fills the page or one
 * pane of the workspace canvas. Built once per render of the shell.
 */
export interface WorkbenchSessionShared {
  settings: AppSettings;
  sessions: Session[];
  projects: ProjectRecord[];
  terminals: TerminalInfo[];
  sessionReferences: boolean;
  focusMessage: { sessionId: string; focus: MessageFocus } | undefined;
  nativeRunSeed: { sessionId: string; run: Run } | undefined;
  startingNativeId: string | undefined;
  sessionView: { sessionId: string; view: SessionView } | undefined;
  panelChrome: CustomPanelChrome | undefined;
  onSessionChanged: (session: Session) => void;
  onTerminalChanged: (terminal: TerminalInfo) => void;
  /** Saves the model last picked in a local conversation as its agent's (and provider's) default. */
  rememberModel: (backendId: NativeBackendId, patch: { profileId?: string; model?: string }) => void;
  onReopen: (session: Session) => void;
  onLaunched: (result: ForkSessionResult) => void;
  findSession: (id: string) => Session | undefined;
  onOpenSession: (id: string, options?: { recordReturn?: boolean }) => void;
  onAttemptAdopted: (result: { originProjectId: string; removedWorktree: boolean }) => void;
  onOpenAttemptGroup: (group: AttemptGroup) => void;
  onPromoteToAgent: (draft: { prompt: string; title?: string; docs?: ModelChatPinnedDoc[] }) => void;
  onViewChange: (sessionId: string, view: SessionView) => void;
  onError: (message: string) => void;
}

/** The model catalog one conversation's pickers read, already resolved by its entry. */
export interface WorkbenchSessionCatalog {
  backend: NativeBackendCatalogEntry | undefined;
  models: ModelInfo[];
  continuations: NativeProfileContinuation[] | undefined;
  loading: boolean;
  error: string;
  retry: () => void;
}

/**
 * What differs between the page's conversation and a workspace pane's: which catalog it reads,
 * where its references and opened files go, its header, and whether its pane holds focus.
 */
export interface WorkbenchSessionTarget {
  session: Session;
  /** Each entry keeps its own rule for which conversations are model chats. */
  modelChat: boolean;
  root: string | undefined;
  catalog: WorkbenchSessionCatalog;
  backends: NativeBackendCatalogEntry[];
  references: PromptContextReference[];
  onReferencesChange: (references: PromptContextReference[]) => void;
  onOpenPath: (path: string, line?: number) => void;
  onOpenOutputDiff?: ((output: SessionOutput) => void) | undefined;
  onOpenFollowDiff?: (() => void) | undefined;
  /** Opens a called Agent conversation (`agent_call`), splitting beside this pane when the canvas has room. */
  onOpenCall?: ((id: string) => void) | undefined;
  /** The conversation currently visible in the adjacent split pane, if any. */
  siblingSessionId?: string;
  renderHeader: (slots: HeaderSlots) => ReactNode;
  /** Only in the workspace canvas; a full-page conversation leaves it to the session's default. */
  paneActive?: boolean;
  panelSlot: HTMLDivElement | null;
}

export function sessionTerminal(session: Session, terminals: readonly TerminalInfo[]): TerminalInfo | undefined {
  if (session.kind !== 'native') return undefined;
  return terminals.find((item) => item.id === session.terminalId) ?? terminals.find((item) => item.sessionId === session.id && !isShellTerminal(item));
}

/**
 * One conversation under its `SessionFrame`. A plain render function, not a component, so the
 * element tree (and with it each conversation's mount) is what it was when each entry built its own.
 */
export function renderWorkbenchSession(shared: WorkbenchSessionShared, target: WorkbenchSessionTarget): ReactNode {
  const { session, catalog } = target;
  const paneActive = target.paneActive === undefined ? {} : { paneActive: target.paneActive };
  const siblingSessionId = target.siblingSessionId === undefined ? {} : { siblingSessionId: target.siblingSessionId };
  if (target.modelChat) {
    return (
      <SessionFrame sessionId={session.id}>
        <ModelChatSession
          session={session}
          catalog={catalog.backend}
          catalogLoading={catalog.loading}
          catalogError={catalog.error}
          onRetryCatalog={catalog.retry}
          onSessionChanged={shared.onSessionChanged}
          onPromoteToAgent={shared.onPromoteToAgent}
          onError={shared.onError}
          renderHeader={target.renderHeader}
          {...paneActive}
          {...siblingSessionId}
          onOpenSession={shared.onOpenSession}
          enterBehavior={shared.settings.composerEnterBehavior}
          panelSlot={target.panelSlot}
          panelChrome={shared.panelChrome}
        />
      </SessionFrame>
    );
  }
  const { settings, focusMessage, nativeRunSeed, sessionView } = shared;
  // The frame stays across conversations; `SessionFrame` mounts each one afresh under its id.
  return (
    <SessionFrame sessionId={session.id}>
      <NativeSession
        session={session}
        {...(focusMessage?.sessionId === session.id ? { focus: focusMessage.focus } : {})}
        initialRun={nativeRunSeed?.sessionId === session.id ? nativeRunSeed.run : undefined}
        terminal={sessionTerminal(session, shared.terminals)}
        root={target.root}
        reopening={shared.startingNativeId === session.id}
        sendingInitial={false}
        catalog={catalog.models}
        {...(catalog.continuations ? { continuations: catalog.continuations } : {})}
        {...(catalog.backend?.profiles ? { catalogProfiles: catalog.backend.profiles } : {})}
        backendCapabilities={catalog.backend?.capabilities}
        catalogLoading={catalog.loading}
        catalogError={catalog.error}
        onRetryCatalog={catalog.retry}
        onReopen={() => shared.onReopen(session)}
        onTerminalChanged={shared.onTerminalChanged}
        onSessionChanged={shared.onSessionChanged}
        {...(serverOfObject(session.id) ? {} : { onRememberModel: (model: string) => shared.rememberModel(sessionBackend(session), { model, ...(session.backendProfileId ? { profileId: session.backendProfileId } : {}) }) })}
        onError={shared.onError}
        notificationsEnabled={settings.notifications === true}
        enterBehavior={settings.composerEnterBehavior}
        runningBehavior={settings.composerRunningBehavior}
        sendLaterEnabled={settings.composerSendLater ?? SETTING_DEFAULTS.composerSendLater}
        sessionReferences={shared.sessionReferences}
        referenceSessions={shared.sessions}
        referenceProjects={shared.projects}
        references={target.references}
        onReferencesChange={target.onReferencesChange}
        onOpenPath={target.onOpenPath}
        {...(target.onOpenOutputDiff ? { onOpenOutputDiff: target.onOpenOutputDiff } : {})}
        {...(target.onOpenFollowDiff ? { onOpenFollowDiff: target.onOpenFollowDiff } : {})}
        {...(target.onOpenCall ? { onOpenCall: target.onOpenCall } : {})}
        {...paneActive}
        {...siblingSessionId}
        renderHeader={target.renderHeader}
        onLaunched={shared.onLaunched}
        backends={target.backends}
        findSession={shared.findSession}
        onOpenSession={shared.onOpenSession}
        onAttemptAdopted={shared.onAttemptAdopted}
        onOpenAttemptGroup={shared.onOpenAttemptGroup}
        {...(sessionView?.sessionId === session.id ? { initialView: sessionView.view } : {})}
        onViewChange={(view) => shared.onViewChange(session.id, view)}
      />
    </SessionFrame>
  );
}
