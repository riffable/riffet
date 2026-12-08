import type { ClaudeScreenState } from './launch.js';
import type { ClaudeProcess } from './session-state.js';

type Surface = Pick<ClaudeScreenState, 'keyboard' | 'foreground' | 'background' | 'draft' | 'draftKind'>;
type RoutedSurface = Surface & Pick<ClaudeScreenState, 'kind'>;
type Reason = 'foreground_busy' | 'surface_unknown' | 'composer_draft' | 'live_background_work'
  | 'background_unknown' | 'interaction' | 'write_in_progress' | 'starting' | 'binding_changed';

export type AdmissionRejection = { allow: false; kind: 'busy' | 'interaction'; reason: Reason };
export type Admission = { allow: true; defer?: true } | AdmissionRejection;

type Facts =
  | { op: 'send'; stage: 'route'; routeBlocked: boolean }
  | { op: 'send'; stage: 'turn'; nativeTurnOpen: boolean; attention?: boolean }
  | { op: 'send'; stage: 'write'; writeInProgress: boolean }
  | { op: 'send'; stage: 'observed'; process: ClaudeProcess; surface?: Surface }
  | { op: 'send'; stage: 'paste'; frame: boolean; surface: RoutedSurface; routeBlocked: boolean }
  | { op: 'enter'; surface: Surface; nativeTurnOpen: boolean }
  | { op: 'reconfigure'; bindingChanged?: boolean; surface?: Surface; process?: ClaudeProcess; nativeTurnOpen?: boolean;
      interactionPending?: boolean; screenAttention?: boolean; writeInProgress?: boolean; backgroundCount?: number; endingBackground?: boolean }
  | { op: 'interrupt_key'; surface?: RoutedSurface; allowMainDialog: boolean }
  | { op: 'interrupt_idle'; stage: 'preflight'; interactionPending: boolean; screenAttention: boolean }
  | { op: 'interrupt_idle'; stage: 'screen'; surface: Surface }
  | { op: 'release_input'; stage: 'state'; interactionPending: boolean; writeInProgress: boolean; backgroundCount?: number }
  | { op: 'release_input'; stage: 'screen'; surface?: Surface }
  | { op: 'clear_input'; surface?: Surface };

const allowed = { allow: true } as const;
// The dispatcher can fall back to session state when the passive observation has no verdict.
const deferred = { allow: true, defer: true } as const;

function blocked(reason: Reason, kind: AdmissionRejection['kind'] = 'interaction'): AdmissionRejection {
  return { allow: false, reason, kind };
}

/** Decisions for a single operation at its current stage. Callers validate binding identity and own the writes. */
export function admit(facts: Facts): Admission {
  const surface = 'surface' in facts ? facts.surface : undefined;
  const mainComposer = surface?.keyboard === 'main_composer';
  const ready = mainComposer && surface?.foreground === 'ready';
  switch (facts.op) {
    case 'send':
      switch (facts.stage) {
        case 'route': return facts.routeBlocked ? blocked('interaction') : allowed;
        case 'turn':
          if (facts.attention) return blocked('interaction');
          return facts.nativeTurnOpen ? blocked('foreground_busy', 'busy') : allowed;
        case 'write': return facts.writeInProgress ? blocked('write_in_progress', 'busy') : allowed;
        case 'observed':
          if (!surface || facts.process !== 'alive') return ready ? allowed : deferred;
          if (surface.foreground === 'busy') return blocked('foreground_busy', 'busy');
          if (surface.keyboard === 'unknown' || surface.keyboard === 'dialog' || surface.keyboard === 'terminal_blocker') return blocked('surface_unknown');
          if (!mainComposer) return deferred;
          if (surface.draft) return blocked('composer_draft');
          return !ready || surface.draftKind === 'unknown' ? blocked('surface_unknown') : allowed;
        case 'paste':
          if (facts.frame && facts.surface.kind === 'composer' && ready && !surface?.draft
            && surface?.draftKind !== 'unknown' && !facts.routeBlocked) return allowed;
          if (surface?.draft) return blocked('composer_draft', facts.frame ? 'interaction' : 'busy');
          if (surface?.foreground === 'busy') return blocked('foreground_busy', 'busy');
          return blocked('surface_unknown', facts.frame ? 'interaction' : 'busy');
      }
    case 'enter':
      if (facts.nativeTurnOpen || surface?.foreground === 'busy') return blocked('foreground_busy', 'busy');
      if (!mainComposer) return blocked('surface_unknown');
      return surface?.draftKind === 'ownedDraft' || surface?.draftKind === 'foreignDraft' ? allowed : blocked('surface_unknown');
    case 'reconfigure':
      if (facts.bindingChanged) return blocked('binding_changed', 'busy');
      if (facts.interactionPending || facts.screenAttention || surface?.keyboard === 'dialog' || surface?.keyboard === 'terminal_blocker') return blocked('interaction');
      if (facts.writeInProgress) return blocked('write_in_progress', 'busy');
      if (surface?.foreground === 'busy' || facts.nativeTurnOpen) return blocked('foreground_busy', 'busy');
      if (facts.process === 'starting') return blocked('starting', 'busy');
      if (!ready || surface?.draftKind === 'unknown') return blocked('surface_unknown');
      if (surface?.draft) return blocked('composer_draft');
      if (!facts.endingBackground) {
        if (surface?.background === 'present' || facts.backgroundCount) return blocked('live_background_work', 'busy');
        if (surface?.background === 'unknown') return blocked('background_unknown');
      }
      return allowed;
    case 'interrupt_key':
      return mainComposer || (facts.allowMainDialog && (facts.surface?.kind === 'shared' || facts.surface?.kind === 'dialog'))
        ? allowed : blocked('surface_unknown');
    case 'interrupt_idle':
      if (facts.stage === 'preflight') return facts.interactionPending || facts.screenAttention ? blocked('interaction') : allowed;
      return ready ? allowed : blocked('surface_unknown');
    case 'release_input':
      if (facts.stage === 'state') {
        if (facts.interactionPending) return blocked('interaction');
        if (facts.writeInProgress) return blocked('write_in_progress', 'busy');
        return facts.backgroundCount ? blocked('live_background_work', 'busy') : allowed;
      }
      if (!ready || surface?.draftKind === 'unknown') return blocked('surface_unknown');
      if (surface?.background !== 'none') return surface?.background === 'present' ? blocked('live_background_work', 'busy') : blocked('background_unknown');
      return surface.draftKind === 'empty' || surface.draftKind === 'placeholder' ? allowed : blocked('composer_draft');
    case 'clear_input':
      return ready && surface?.draftKind !== 'unknown' ? allowed : blocked('surface_unknown');
  }
}
