import type { Session } from '@contracts';
import type { AgentSessionView } from '@riffet/plugin-api/experimental/agent';
import type { CursorPort } from '../host-port.js';
import type { CursorConfigSwitch } from './config-switch.js';
import { adoptableApproval } from './configure-gate.js';
import { captureCursorPane, cursorComposerEmpty, inspectCursorSurface } from './screen.js';
import { stateForPhase, subviewPhase, type Watch, type WatchMessage } from './watch.js';

export interface LifecycleDeps {
  port: CursorPort;
  configs: CursorConfigSwitch;
  /** Whether a watch currently follows this conversation. */
  watched(sessionId: string): boolean;
  /** Start a short-lived passive watch, so an idle parent's background subagents are accounted for. */
  watchPassively(sessionId: string): void;
}

/** What a watch announces after the session record changed; the host's own listeners read the record again. */
export const sessionMessage = (session: AgentSessionView): WatchMessage => ({ type: 'session', session: session as Session });

/**
 * Keeps the state of conversations nobody is watching fresh.
 *
 * Watching stops when a conversation is closed, but its CLI carries on: one that finishes its
 * turn while another conversation is open would keep looking busy, so the sidebar would spin
 * forever. The CLI's own footer is read once it has been painted. Before marking an idle parent
 * finished, start a passive transcript watch so background subagents are accounted for too.
 */
export async function sweepUnwatched(deps: LifecycleDeps): Promise<void> {
  const { port, configs } = deps;
  for (const session of port.listSessions()) {
    if (session.archivedAt || deps.watched(session.id)) continue;
    if (!['running', 'starting', 'waiting'].includes(session.state)) continue;
    const info = session.terminalId ? port.findTerminal(session.terminalId) : undefined;
    if (!info || info.kind !== 'cursor' || info.state === 'exited') {
      configs.endBoot(session.id);
      if (session.state === 'waiting' && (!info || info.kind === 'cursor')) await recoverOfflineWaiting(deps, session);
      continue;
    }
    const frame = await captureCursorPane(port.terminals, info);
    if (!frame) continue;
    if (configs.restarting(session.id) || deps.watched(session.id)) continue;
    let currentSession: AgentSessionView;
    try { currentSession = port.getSession(session.id); } catch { continue; }
    if (currentSession.archivedAt || currentSession.terminalId !== info.id) continue;
    const latestTerminal = port.findTerminal(info.id);
    if (!latestTerminal || latestTerminal.state === 'exited' || latestTerminal.epoch !== info.epoch) {
      if (!latestTerminal || latestTerminal.state === 'exited') configs.endBoot(session.id);
      continue;
    }
    const surface = inspectCursorSurface(frame);
    const { footer, subview, ...parsed } = surface.state;
    const configBoot = configs.booting(session.id, info.id);
    if (subview) {
      if (configBoot) configs.endBoot(session.id);
      const state = stateForPhase(subviewPhase({ working: subview.working, previous: currentSession.state === 'running' ? 'busy' : 'offline' }));
      if (state && state !== currentSession.state) port.updateSession(session.id, { state });
      continue;
    }
    if (!footer || parsed.phase === 'attention') {
      deps.watchPassively(session.id);
      continue;
    }
    if (configBoot) {
      if (parsed.phase !== 'idle' || !cursorComposerEmpty(surface)) continue;
      configs.endBoot(session.id);
    }
    const state = stateForPhase(parsed.phase);
    if (state === 'idle' && currentSession.nativeSessionId) deps.watchPassively(session.id);
    else if (state && state !== currentSession.state) port.updateSession(session.id, { state });
    // Nobody subscribes to this conversation, so this pane is the only witness to a mode the user
    // changed in the CLI — and the next `restart` re-applies what the record says, which would
    // silently undo it. Follow it here for the same reason a watched conversation follows its
    // footer, counter included (see `followApproval`).
    const approval = adoptableApproval(footer, parsed.permission);
    const current = port.getSession(session.id);
    if (!current.configPending && current.approval !== 'dontAsk' && approval && approval !== current.approval) {
      port.bumpConfig(session.id, { approval });
    }
    // Nobody subscribes to this conversation, so this sweep is the only thing that will notice
    // its CLI going idle — a switch deferred mid-turn has to be applied from here.
    configs.schedulePending(port.getSession(session.id));
  }
}

/**
 * Recovers a conversation left stuck in `waiting` after its CLI terminal is already gone.
 * Terminal states like `failed` / `interrupted` are never touched; active interactions or
 * unfinished runs also prevent clearing it.
 */
export async function recoverOfflineWaiting(deps: LifecycleDeps, session: AgentSessionView, watch?: Watch): Promise<void> {
  const { port, configs } = deps;
  if (watch?.closed || configs.restarting(session.id)) return;
  let current: AgentSessionView;
  try { current = port.getSession(session.id); } catch { return; }
  if (current.archivedAt || current.state !== 'waiting') return;
  const terminal = current.terminalId ? port.findTerminal(current.terminalId) : undefined;
  if (terminal && (terminal.kind !== 'cursor' || terminal.state !== 'exited')) return;
  if (watch?.status.interaction || (current.terminalId && port.dialogs.isResponding(current.terminalId))) return;
  const unfinished = await port.unfinishedRuns(session.id).catch(() => undefined);
  if (unfinished === undefined || unfinished.some(run => !run.queueReleasedAt)) return;
  const interaction = terminal ? await port.dialogs.current(session.id).catch(() => undefined) : null;
  if (interaction !== null) return;
  if (watch?.closed || (!watch && deps.watched(session.id)) || configs.restarting(session.id)) return;
  let after: AgentSessionView;
  try { after = port.getSession(session.id); } catch { return; }
  if (after.archivedAt || after.state !== 'waiting' || after.terminalId !== current.terminalId) return;
  const afterTerminal = after.terminalId ? port.findTerminal(after.terminalId) : undefined;
  if (afterTerminal && (afterTerminal.kind !== 'cursor' || afterTerminal.state !== 'exited')) return;
  if (watch?.status.interaction || (after.terminalId && port.dialogs.isResponding(after.terminalId))) return;
  const updated = port.updateSession(session.id, { state: 'idle' });
  watch?.emit(sessionMessage(updated));
}
