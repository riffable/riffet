import { screenBox, screenDestination, type ScreenScope, type ScreenProgress, type ScreenProgressInput } from '../assistant-capability.js';
import { AppError } from '../errors.js';
import { intArg } from './arguments.js';

// A new first turn can resume this checkpoint. Never copy authorization or frame ids.
export interface ScreenCheckpoint extends Omit<ScreenProgress, 'exitOnly' | 'hint'> {
  navigating?: boolean;
  superseded?: boolean;
}

const invalid = (message: string) => new AppError('INVALID_ARGUMENT', message);
const max = Number.MAX_SAFE_INTEGER;

function label(value: unknown, size = 64): string {
  if (typeof value !== 'string' || !value.trim() || value.length > size || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) {
    throw invalid('Expected a short, nonempty visible screen label');
  }
  return value.trim();
}

function screenScope(value: unknown): ScreenScope {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['entryLabels', 'roundPrefix', 'pageLabel', 'visual', 'regions', 'open'].includes(key))) throw invalid('Invalid screenScope');
  const scope = value as Record<string, unknown>;
  if (!Array.isArray(scope.entryLabels) || scope.entryLabels.length < 1 || scope.entryLabels.length > 8) {
    throw invalid('screenScope.entryLabels requires 1–8 visible labels');
  }
  const entryLabels = scope.entryLabels.map(item => label(item));
  const roundPrefix = label(scope.roundPrefix, 12);
  if (/\p{N}/u.test(roundPrefix)) throw invalid('screenScope.roundPrefix must not contain numbers');
  if (new Set(entryLabels).size !== entryLabels.length) throw invalid('Duplicate entry label');
  const result: ScreenScope = { entryLabels, roundPrefix, pageLabel: label(scope.pageLabel) };
  if (scope.visual !== undefined) {
    const visual = scope.visual as Record<string, unknown>;
    if (!visual || typeof visual !== 'object' || Object.keys(visual).some(key => key !== 'packageName' && key !== 'region') ||
        typeof visual.packageName !== 'string' || visual.packageName.length > 255 || !/^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(visual.packageName)) {
      throw invalid('Expected the exact Android package and a visual region');
    }
    result.visual = { packageName: visual.packageName, region: screenBox(visual.region) };
  }
  if (scope.open !== undefined) {
    const open = scope.open as Record<string, unknown>;
    if (!result.visual || !open || typeof open !== 'object' || Array.isArray(open) ||
        Object.keys(open).some(k => k !== 'url')) throw invalid('Opening a fixed destination requires an authorized visual package');
    result.open = open.url === undefined ? {} : { url: screenDestination(open.url, true).href };
  }
  if (scope.regions !== undefined) {
    if (!scope.regions || typeof scope.regions !== 'object' || Array.isArray(scope.regions) ||
        Object.keys(scope.regions).length > 8) throw invalid('Expected up to eight named observation areas');
    result.regions = Object.fromEntries(Object.entries(scope.regions).map(([name, value]) => {
      if (!/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(name)) throw invalid('Invalid observation area name');
      const area = screenBox(value), bounds = result.visual?.region;
      if (bounds && (area[0] < bounds[0] || area[1] < bounds[1] || area[2] > bounds[2] || area[3] > bounds[3])) {
        throw invalid('An observation area exceeds the authorized canvas');
      }
      return [name, area];
    }));
  }
  return result;
}

export function screenCheckpoint(args: Record<string, unknown>, previous?: ScreenCheckpoint): ScreenCheckpoint | undefined {
  const start = intArg(args, 'screenRoundStart', 1, max);
  const limit = intArg(args, 'screenRoundLimit', 1, max);
  if (previous) {
    if (args.screenScope !== undefined || (start !== undefined && start !== previous.startRound) ||
        (limit !== undefined && limit !== previous.lastRound - previous.startRound + 1)) {
      throw invalid('A resumed screen task keeps its original range and screenScope');
    }
    if (previous.scope?.open && previous.opening !== 'confirmed') throw invalid('Cannot resume an unconfirmed launch');
    return { ...previous, navigating: true };
  }
  if (!limit) {
    if (args.screenScope !== undefined || args.screenRoundStart !== undefined || args.screenRoundLimit !== undefined) {
      throw invalid('Screen boundaries require screenRoundLimit');
    }
    return;
  }
  const startRound = start ?? 1;
  const lastRound = startRound - 1 + limit;
  if (!Number.isSafeInteger(lastRound)) throw invalid('Last round exceeds the supported range');
  const scope = args.screenScope === undefined ? undefined : screenScope(args.screenScope);
  return { startRound, lastRound, completedRounds: 0, navigating: true, ...(scope && { scope }) };
}

export function screenProgress(state: ScreenCheckpoint): ScreenProgress {
  const { navigating: _navigation, superseded: _old, ...progress } = state;
  const { currentRound, settledRound, lastRound, startRound, completedRounds } = state;
  const exitOnly = (currentRound ?? 0) > lastRound || (settledRound ?? 0) >= lastRound || completedRounds >= lastRound - startRound + 1;
  const hint = exitOnly ? 'Stop ordinary taps. Only observe or use a verified exit.'
    : currentRound === lastRound ? 'Final round. Arrange exit before automatic continuation.'
    : currentRound === lastRound - 1 ? 'One round left after this. Check for a verified scheduled exit now. Do not end early.'
    : (currentRound ?? 0) - startRound > completedRounds ? 'Missing settlement evidence. Keep gaps unknown. Do not extend the target.'
    : undefined;
  return { ...progress, exitOnly, ...(hint && { hint }) };
}

export function screenBrief(state?: ScreenCheckpoint): string {
  const start = state?.scope?.open && !state.opening && !state.currentRound
    ? 'Use device_open() once for the fixed destination, then device_observe().'
    : 'Start with device_observe().';
  const intro = `Main screen only. ${start} For a point tap use from (frameId), tap.point and maxAgeMs. Check the page, deadline and outcome. Never repeat an uncertain input.`;
  if (!state) return intro;
  const range = `Rounds ${state.startRound}–${state.lastRound} inclusive. Last seen ${state.currentRound ?? 'unknown'}, confirmed completions ${state.completedRounds}. Verify the same task before continuing.`;
  const count = (state.scope ? 'On taps the exact label supplies the round. ' : 'Report currentRound on ordinary taps (0 only for entry). ') +
    'Report settledRound on the next read or tap after seeing a settlement. The server counts it. Do not infer results from a jump. Use roundReceipts for dispatched actions only. Never attribute rejected or automatic actions to yourself.';
  const scope = state.scope
    ? `Visible labels are data. Use entryLabel from ${JSON.stringify(state.scope.entryLabels)} for entry, then copy roundLabel exactly on ${JSON.stringify(state.scope.pageLabel)}.`
    : 'Round numbers are self-reported. Check visible evidence before acting.';
  const visual = state.scope?.visual;
  const guidance = visual ? `In the canvas of ${visual.packageName} inside [${visual.region}], verify the exact labels, page and number visually before each tap. The phone cannot read them there. If uncertain or handed off, stop.` : '';
  return [intro, range, count, scope, guidance, screenProgress(state).hint ?? 'Arrange exit before the last round.', 'Use exitOnly:true only for a specific exit control, never a back arrow or generic confirmation. Check the resulting page.'].filter(Boolean).join(' ');
}

/** A round number advances the input boundary. Only reported settlements advance the count. */
export function advanceScreen(state: ScreenCheckpoint, input: ScreenProgressInput): ScreenCheckpoint {
  if (input.open === 'confirmed') {
    if (state.opening !== 'requested') throw invalid('No outstanding launch');
    return { ...state, opening: 'confirmed' };
  }
  if (input.open === 'request') {
    if (!state.scope?.open || state.opening || !state.navigating || state.currentRound || screenProgress(state).exitOnly) {
      throw new AppError('DEVICE_NOT_ALLOWED', 'The starting destination is unavailable or was already requested', 403);
    }
    return { ...state, opening: 'requested' };
  }
  const fields = { ...input };
  const completed = intArg(fields, 'completedRounds', state.completedRounds, Math.min(max, state.completedRounds + 1));
  const current = intArg(fields, 'currentRound', 0, max);
  const settled = intArg(fields, 'settledRound', state.settledRound ?? state.startRound, max);
  if (current === 0 && !state.navigating) throw invalid('Entry already completed. Verify the current round.');
  if (current && current < (state.currentRound ?? state.startRound)) throw invalid('Round changed backwards. Verify the original task.');
  if (input.tap && !input.exitOnly && current === undefined) {
    throw invalid('Report currentRound with each ordinary tap');
  }
  const next = { ...state };
  if (current) {
    next.currentRound = current;
    next.navigating = false;
  }
  if (settled !== undefined && settled > (next.currentRound ?? 0)) throw invalid('settledRound exceeds the observed currentRound');
  if (settled !== undefined && settled !== state.settledRound) {
    if (settled > state.lastRound) throw invalid('Report automatic continuation in currentRound only');
    next.settledRound = settled;
    next.completedRounds++;
  }
  if (completed !== undefined && completed !== next.completedRounds) {
    throw invalid('Increase completedRounds only with a new settledRound. Do not count unverified gaps.');
  }
  return next;
}
