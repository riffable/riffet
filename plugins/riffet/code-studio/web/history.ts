import { useCallback, useMemo, useRef, useState } from 'react';

/** A place in a file, as the reader was at it. */
export interface Spot { path: string; line: number; column?: number }

/** Places kept each way. */
export const MAX_NAV_HISTORY = 50;
/** A move within this many lines of the last place in the same file replaces it rather than adding one. */
export const NEAR_LINES = 10;

export interface NavHistoryState {
  back: Spot[];
  forward: Spot[];
}

export const createNavHistory = (): NavHistoryState => ({ back: [], forward: [] });

/** True only when both spots are in the same file and within `NEAR_LINES` of each other. */
export const isNearSpot = (a: Spot | undefined, b: Spot | undefined): boolean =>
  a !== undefined && b !== undefined && a.path === b.path && Math.abs(a.line - b.line) <= NEAR_LINES;

const copySpot = (spot: Spot): Spot => (spot.column !== undefined ? { path: spot.path, line: spot.line, column: spot.column } : { path: spot.path, line: spot.line });

/**
 * Records leaving `from` for somewhere else: pushes it onto `back` unless the top is in the same file
 * within `NEAR_LINES`, in which case the top is refreshed to the exact line/column being left.
 */
export function navLeave(state: NavHistoryState, from: Spot | undefined): boolean {
  if (!from) return false;
  const spot = copySpot(from);
  const top = state.back.at(-1);
  if (!isNearSpot(top, spot)) {
    state.back.push(spot);
    if (state.back.length > MAX_NAV_HISTORY) state.back.shift();
  } else {
    state.back[state.back.length - 1] = spot;
  }
  state.forward = [];
  return true;
}

/**
 * Steps Back from `here`, pushing `here` onto `forward`.
 * Cross-file entries (`to.path !== here.path`) are never skipped as `near`, even when line numbers are close.
 */
export function navBack(state: NavHistoryState, here: Spot | undefined): Spot | undefined {
  let to = state.back.pop();
  while (to && here && isNearSpot(to, here) && state.back.length > 0) to = state.back.pop();
  if (!to || (here && isNearSpot(to, here))) {
    if (to) state.back.push(to);
    return undefined;
  }
  if (here) {
    state.forward.push(copySpot(here));
    if (state.forward.length > MAX_NAV_HISTORY) state.forward.shift();
  }
  return to;
}

/** Steps Forward from `here`, pushing `here` onto `back`. */
export function navForward(state: NavHistoryState, here: Spot | undefined): Spot | undefined {
  let to = state.forward.pop();
  while (to && here && isNearSpot(to, here) && state.forward.length > 0) to = state.forward.pop();
  if (!to || (here && isNearSpot(to, here))) {
    if (to) state.forward.push(to);
    return undefined;
  }
  if (here) {
    const spot = copySpot(here);
    if (!isNearSpot(state.back.at(-1), spot)) {
      state.back.push(spot);
      if (state.back.length > MAX_NAV_HISTORY) state.back.shift();
    } else {
      state.back[state.back.length - 1] = spot;
    }
  }
  return to;
}

/** Clears both stacks (for switching projects). */
export function navClear(state: NavHistoryState): void {
  state.back = [];
  state.forward = [];
}

/**
 * Back and forward through the places the reader went, as the IDE's ⌘[ and ⌘] do: each jump (a
 * declaration, a search result, a tab, a tree click) records where the reader was. Small moves in one
 * file do not pile up.
 */
export function useNavHistory() {
  const state = useRef<NavHistoryState>(createNavHistory());
  const [version, setVersion] = useState(0);
  const changed = () => setVersion((value) => value + 1);

  /** Leaving `from` for somewhere else: it becomes the place Back returns to. */
  const leave = useCallback((from: Spot | undefined) => {
    if (navLeave(state.current, from)) changed();
  }, []);

  /** Where Back goes from `here`, recording `here` for Forward; `undefined` with nowhere to go. */
  const goBack = useCallback((here: Spot | undefined): Spot | undefined => {
    const to = navBack(state.current, here);
    if (to) changed();
    return to;
  }, []);

  const goForward = useCallback((here: Spot | undefined): Spot | undefined => {
    const to = navForward(state.current, here);
    if (to) changed();
    return to;
  }, []);

  /** Starts over, for another project. */
  const clear = useCallback(() => {
    navClear(state.current);
    changed();
  }, []);

  return useMemo(() => {
    void version;
    return {
      leave,
      goBack,
      goForward,
      clear,
      canBack: state.current.back.length > 0,
      canForward: state.current.forward.length > 0,
    };
  }, [leave, goBack, goForward, clear, version]);
}
