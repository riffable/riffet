import type { IncomingHttpHeaders } from 'node:http';
import { SERVER_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import type { Session } from '../../../../packages/contracts/src/index.js';
import type { SessionLock } from '../agent-host/session-lock.js';
import type { NativeBackendService } from '../backends/service.js';
import { AppError, sessionInTerminal } from '../errors.js';
import type { SessionCommands } from '../orchestration/session-commands.js';
import type { Store } from '../store.js';
import { recordTerminalAppearance } from '../terminal/appearance.js';
import type { NativeDispatcher } from './dispatch.js';

export interface NativeConfigurePatch { model?: string; mode?: string; approval?: string; backendProfileId?: string }

export interface ConfigureNativeDeps {
  store: Store;
  dispatch: NativeDispatcher;
  sessionLock: SessionLock;
  sessionCommands: SessionCommands;
  nativeBackends: NativeBackendService;
}

/** Changes a conversation's model, mode, permission or profile; shared by the Web route and the channels. */
export async function configureNative(deps: ConfigureNativeDeps, id: string, patch: NativeConfigurePatch, headers?: IncomingHttpHeaders): Promise<Session> {
  const { store, nativeBackends } = deps;
  return withNativeConfiguration(deps, id, async () => {
    const session = recordTerminalAppearance(store, id, headers), capabilities = await nativeBackends.capabilities(session);
    if (patch.model !== undefined && !capabilities.supportsModelSelection) throw new AppError('NATIVE_MODEL_UNSUPPORTED', 'This backend does not support model selection', 409);
    if (patch.mode !== undefined && (!capabilities.supportsModeSelection || !capabilities.modes.some(item => item.id === patch.mode))) throw new AppError('INVALID_MODE', 'Choose a mode supported by this backend');
    if (patch.approval !== undefined && (!capabilities.supportsPermissionSelection || !capabilities.permissions.some(item => item.id === patch.approval))) throw new AppError('INVALID_APPROVAL_MODE', 'Choose a permission setting supported by this backend');
    return nativeBackends.configure(session, patch);
  });
}

export async function discardPendingNativeConfig(deps: ConfigureNativeDeps, id: string, revision: string): Promise<Session> {
  return withNativeConfiguration(deps, id, () => {
    const session = deps.store.getSession(id);
    if (session.kind !== 'native' || session.archivedAt || !session.configPending) {
      throw new AppError('RUNTIME_CONTROL_UNAVAILABLE', 'The change is no longer pending', 409);
    }
    if (revision !== String(session.configRevision ?? 0) && revision !== deps.nativeBackends.status(id).runtimeControl?.revision) {
      throw new AppError('NATIVE_CONFIG_CHANGED', 'The conversation settings changed; submit again', 409);
    }
    return deps.nativeBackends.discardPendingConfig(session);
  });
}

async function withNativeConfiguration(deps: ConfigureNativeDeps, id: string, change: () => Promise<Session> | Session): Promise<Session> {
  const { store, dispatch, sessionLock, sessionCommands } = deps;
  // A terminal drives the conversation; a new model or mode here would reach the thread under it (Codex) or wait for a launch that is refused.
  if (store.getSession(id).terminalHold) throw sessionInTerminal();
  // Configuration can relaunch an idle CLI. Reserve synchronously before waiting on its lock;
  // shared reservations preserve the existing ordered queue of same-session setting changes.
  const release = dispatch.reserveSessionStart(id, { shared: true });
  try {
    return await sessionLock.withSession(id, async () => {
      // Again under the lock: a hold taken while this waited is the terminal's conversation now.
      if (store.getSession(id).terminalHold) throw sessionInTerminal();
      const configured = sessionCommands.beginConfigure(id);
      try { return await change(); } finally { configured(); }
    }, {
      timeoutMs: SERVER_BUDGET.nativeStopBindMs,
      onTimeout: () => new AppError('NATIVE_SESSION_BUSY', 'The conversation is busy with another operation; try again shortly', 409),
    });
  } finally { release(); dispatch.kick(id); }
}
