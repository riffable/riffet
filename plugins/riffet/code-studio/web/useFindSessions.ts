import { useCallback, useEffect, useRef, useState } from 'react';
import type { CodeLocation, SearchResults } from '@contracts';
import type { CodeSymbolAt } from '@riffet/plugin-web';
import { findInFiles, type CodeApi, type TextOptions } from './data';
import type { Messages } from './messages';
import type { FindSession, Results } from './ResultsPanel';
import type { Place } from './SearchDialog';
import type { Spot } from './history';

const FIND_LIMIT = 200;
const MAX_FIND_SESSIONS = 8;
const HOVER_DISMISS_MS = 180;

export interface PeekState {
  word: string;
  locations: CodeLocation[];
  point: { x: number; y: number };
  from?: Spot;
}

export interface HoverState {
  path: string;
  at: CodeSymbolAt;
  point: { x: number; y: number };
}

interface SessionsState {
  sessions: FindSession[];
  activeId: string | undefined;
}

function upsertSessionsState(previous: SessionsState, session: FindSession): { next: SessionsState; removedIds: string[] } {
  const removedIds: string[] = [];
  // Reuse the latest unpinned session when one exists and is active, keeping pinned sessions intact.
  const replaceIdx = previous.sessions.findIndex((item) => item.id === previous.activeId && !item.pinned);
  if (replaceIdx >= 0) {
    removedIds.push(previous.sessions[replaceIdx]!.id);
    const sessions = [...previous.sessions];
    sessions[replaceIdx] = session;
    return { next: { sessions, activeId: session.id }, removedIds };
  }
  const sessions = [...previous.sessions, session];
  if (sessions.length > MAX_FIND_SESSIONS) {
    // Drop oldest unpinned session first; if all are pinned, drop the oldest overall.
    const evict = sessions.findIndex((item) => !item.pinned && item.id !== session.id);
    const evictIdx = evict >= 0 ? evict : 0;
    removedIds.push(sessions[evictIdx]!.id);
    sessions.splice(evictIdx, 1);
  }
  return { next: { sessions, activeId: session.id }, removedIds };
}

interface UseFindSessionsOptions {
  api: CodeApi | undefined;
  shown: boolean;
  messages: Messages;
  findOptions: TextOptions;
  indexReady: boolean;
  notifyError(error: unknown, fallback: string): void;
  errorText(error: unknown, fallback: string): string;
  openFindWindow(): void;
  jump(place: Place, from?: Spot): void;
}

/**
 * Manages Studio's code-navigation results: multi-tab Find sessions (pin/close/switch),
 * in-place multi-definition Peek popup, and ⌘/Ctrl+Hover symbol preview card.
 */
export function useFindSessions({
  api, shown, messages: m, findOptions, indexReady, notifyError, errorText, openFindWindow, jump,
}: UseFindSessionsOptions) {
  const [state, setState] = useState<SessionsState>({ sessions: [], activeId: undefined });
  const [peek, setPeek] = useState<PeekState>();
  const [hover, setHoverState] = useState<HoverState>();

  const stateRef = useRef(state);
  stateRef.current = state;
  const callbacks = useRef({ notifyError, errorText, openFindWindow, jump });
  callbacks.current = { notifyError, errorText, openFindWindow, jump };

  const nextId = useRef(1);
  const definitionLookup = useRef<AbortController>(undefined);
  const sessionControllers = useRef(new Map<string, AbortController>());
  const pausedControllers = useRef(new WeakSet<AbortController>());
  const rerun = useRef<{ id: string; run: () => void }>(undefined);
  const stopped = useRef<() => void>(undefined);
  const hoverTimer = useRef<number | undefined>(undefined);

  const clearHoverTimer = useCallback(() => {
    if (hoverTimer.current !== undefined) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = undefined;
    }
  }, []);

  const keepHoverOpen = clearHoverTimer;

  const scheduleHoverDismiss = useCallback(() => {
    clearHoverTimer();
    hoverTimer.current = window.setTimeout(() => {
      hoverTimer.current = undefined;
      setHoverState(undefined);
    }, HOVER_DISMISS_MS);
  }, [clearHoverTimer]);

  const setHover = useCallback((next: HoverState | undefined) => {
    clearHoverTimer();
    setHoverState(next);
  }, [clearHoverTimer]);

  const abortSession = useCallback((id: string) => {
    const controller = sessionControllers.current.get(id);
    if (controller) {
      sessionControllers.current.delete(id);
      controller.abort();
    }
    if (rerun.current?.id === id) rerun.current = undefined;
  }, []);

  useEffect(() => {
    if (shown) {
      const run = stopped.current;
      stopped.current = undefined;
      run?.();
      return;
    }
    const paused = rerun.current;
    rerun.current = undefined;
    const pausedSession = paused ? stateRef.current.sessions.find((item) => item.id === paused.id) : undefined;
    const canResumeInPlace = Boolean(pausedSession && !pausedSession.pinned);
    stopped.current = canResumeInPlace ? paused?.run : undefined;
    definitionLookup.current?.abort();
    definitionLookup.current = undefined;
    for (const [id, controller] of sessionControllers.current) {
      if (canResumeInPlace && id === paused?.id) pausedControllers.current.add(controller);
      controller.abort();
    }
    sessionControllers.current.clear();
    clearHoverTimer();
    setHoverState(undefined);
    setPeek(undefined);
  }, [shown, clearHoverTimer]);

  useEffect(() => {
    const alive = new Set(state.sessions.map((item) => item.id));
    for (const id of [...sessionControllers.current.keys()]) {
      if (!alive.has(id)) abortSession(id);
    }
  }, [state.sessions, abortSession]);

  useEffect(() => () => {
    definitionLookup.current?.abort();
    for (const controller of sessionControllers.current.values()) controller.abort();
    sessionControllers.current.clear();
    if (hoverTimer.current !== undefined) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = undefined;
    }
  }, []);

  const activeSession = state.sessions.find((session) => session.id === state.activeId) ?? state.sessions.at(-1);

  const setActiveId = useCallback((id: string | undefined) => {
    setState((previous) => (previous.activeId === id ? previous : { ...previous, activeId: id }));
  }, []);

  const upsertSession = useCallback((session: FindSession) => {
    const { removedIds } = upsertSessionsState(stateRef.current, session);
    for (const removedId of removedIds) abortSession(removedId);
    setState((previous) => upsertSessionsState(previous, session).next);
  }, [abortSession]);

  const patchSession = useCallback((id: string, results: Results) => {
    setState((previous) => {
      if (!previous.sessions.some((item) => item.id === id)) return previous;
      return {
        ...previous,
        sessions: previous.sessions.map((item) => (item.id === id ? { ...item, results } : item)),
      };
    });
  }, []);

  const finishSessionLoading = useCallback((id: string) => {
    setState((previous) => {
      if (!previous.sessions.some((item) => item.id === id && item.results.loading)) return previous;
      return {
        ...previous,
        sessions: previous.sessions.map((item) => (item.id === id ? { ...item, results: { ...item.results, loading: false } } : item)),
      };
    });
  }, []);

  const clear = useCallback(() => {
    definitionLookup.current?.abort();
    definitionLookup.current = undefined;
    for (const controller of sessionControllers.current.values()) controller.abort();
    sessionControllers.current.clear();
    rerun.current = undefined;
    stopped.current = undefined;
    clearHoverTimer();
    setState({ sessions: [], activeId: undefined });
    setPeek(undefined);
    setHoverState(undefined);
  }, [clearHoverTimer]);

  const closeSession = useCallback((id: string) => {
    abortSession(id);
    setState((previous) => {
      const idx = previous.sessions.findIndex((item) => item.id === id);
      if (idx < 0) return previous;
      const sessions = previous.sessions.filter((item) => item.id !== id);
      const activeId = previous.activeId === id
        ? (sessions[Math.max(0, idx - 1)]?.id ?? sessions[0]?.id)
        : previous.activeId;
      return { sessions, activeId };
    });
  }, [abortSession]);

  const togglePinSession = useCallback((id: string) => {
    setState((previous) => ({
      ...previous,
      sessions: previous.sessions.map((item) => (item.id === id ? { ...item, pinned: !item.pinned } : item)),
    }));
  }, []);

  const findUsages = useCallback((path: string, word: string, scopeOf: 'module' | 'project') => {
    if (!api) return;
    definitionLookup.current?.abort();
    definitionLookup.current = undefined;
    setPeek(undefined);
    clearHoverTimer();
    setHoverState(undefined);
    const id = `find-${nextId.current++}`;
    const controller = new AbortController();
    const base: Results = {
      title: m.usages(word),
      locations: [],
      loading: true,
      complete: false,
      scope: scopeOf,
      match: { text: word, atColumn: true, matchCase: true },
    };
    upsertSession({ id, results: base, query: { kind: 'usages', path, word } });
    sessionControllers.current.set(id, controller);
    callbacks.current.openFindWindow();
    rerun.current = { id, run: () => findUsages(path, word, scopeOf) };
    api.references({ path, word, scope: scopeOf }, controller.signal).then(
      (found) => {
        if (controller.signal.aborted) return;
        sessionControllers.current.delete(id);
        if (rerun.current?.id === id) rerun.current = undefined;
        patchSession(id, { ...base, locations: found.locations, complete: found.complete, loading: false });
      },
      (error: unknown) => {
        sessionControllers.current.delete(id);
        if (controller.signal.aborted) {
          if (!pausedControllers.current.has(controller)) {
            if (rerun.current?.id === id) rerun.current = undefined;
            finishSessionLoading(id);
          }
          return;
        }
        if (rerun.current?.id === id) rerun.current = undefined;
        patchSession(id, { ...base, loading: false, error: callbacks.current.errorText(error, m.loadFailed) });
      },
    );
  }, [api, m, upsertSession, patchSession, finishSessionLoading, clearHoverTimer]);

  const goToDeclaration = useCallback((path: string, at: CodeSymbolAt, point?: { x: number; y: number }) => {
    if (!api) return;
    definitionLookup.current?.abort();
    clearHoverTimer();
    setHoverState(undefined);
    const origin: Spot = { path, line: at.line, column: at.column };
    const controller = definitionLookup.current = new AbortController();
    api.definition({ path, ...at }, controller.signal).then(({ locations }) => {
      if (controller.signal.aborted) return;
      if (definitionLookup.current === controller) definitionLookup.current = undefined;
      if (!locations.length) {
        const id = `find-${nextId.current++}`;
        upsertSession({ id, results: { title: m.noDefinition(at.word), locations: [], loading: false, complete: true } });
        callbacks.current.openFindWindow();
        return;
      }
      // F12 or ⌘-click on a declaration itself lists its usages, as Studio does.
      if (locations.length === 1 && locations[0]!.path === path && locations[0]!.line === at.line) {
        findUsages(path, at.word, 'project');
        return;
      }
      if (locations.length === 1) {
        setPeek(undefined);
        callbacks.current.jump(locations[0]!, origin);
        return;
      }
      // Multiple declarations: show an in-place Peek popup near the caret/pointer when coordinates are available.
      if (point) {
        setPeek({ word: at.word, locations, point, from: origin });
        return;
      }
      const id = `find-${nextId.current++}`;
      upsertSession({
        id,
        results: { title: m.definitions(at.word), locations, loading: false, complete: true, match: { text: at.word, atColumn: true, matchCase: true } },
      });
      callbacks.current.openFindWindow();
    }, (error: unknown) => {
      if (definitionLookup.current === controller) definitionLookup.current = undefined;
      if (!controller.signal.aborted) callbacks.current.notifyError(error, m.loadFailed);
    });
  }, [api, m, findUsages, upsertSession, clearHoverTimer]);

  const openPeekInFind = useCallback(() => {
    if (!peek) return;
    const id = `find-${nextId.current++}`;
    upsertSession({
      id,
      results: {
        title: m.definitions(peek.word),
        locations: peek.locations,
        loading: false,
        complete: true,
        match: { text: peek.word, atColumn: true, matchCase: true },
      },
    });
    setPeek(undefined);
    callbacks.current.openFindWindow();
  }, [peek, m, upsertSession]);

  const textSearch = useCallback((query: string, within: string | undefined) => {
    if (!api) return;
    definitionLookup.current?.abort();
    definitionLookup.current = undefined;
    setPeek(undefined);
    clearHoverTimer();
    setHoverState(undefined);
    const id = `find-${nextId.current++}`;
    const controller = new AbortController();
    const base: Results = {
      title: m.textResults(query),
      locations: [],
      loading: true,
      complete: false,
      match: { text: query, matchCase: findOptions.matchCase, regex: findOptions.regex },
    };
    upsertSession({ id, results: base, query: { kind: 'text', query } });
    sessionControllers.current.set(id, controller);
    callbacks.current.openFindWindow();
    rerun.current = { id, run: () => textSearch(query, within) };
    const located = (found: SearchResults) => found.hits.map((hit) => ({ path: hit.path, line: hit.line, column: 1, text: hit.text }));
    findInFiles(
      api,
      query,
      findOptions,
      within,
      FIND_LIMIT,
      controller.signal,
      (part) => { if (!controller.signal.aborted) patchSession(id, { ...base, locations: located(part) }); },
      indexReady,
    ).then(
      (found) => {
        if (controller.signal.aborted) return;
        sessionControllers.current.delete(id);
        if (rerun.current?.id === id) rerun.current = undefined;
        patchSession(id, { ...base, loading: false, complete: !found.more && !found.incomplete, locations: located(found) });
      },
      (error: unknown) => {
        sessionControllers.current.delete(id);
        if (controller.signal.aborted) {
          if (!pausedControllers.current.has(controller)) {
            if (rerun.current?.id === id) rerun.current = undefined;
            finishSessionLoading(id);
          }
          return;
        }
        if (rerun.current?.id === id) rerun.current = undefined;
        patchSession(id, { ...base, loading: false, error: callbacks.current.errorText(error, m.loadFailed) });
      },
    );
  }, [api, m, findOptions, indexReady, upsertSession, patchSession, finishSessionLoading, clearHoverTimer]);

  const widenActiveScope = useCallback((nextScope: 'module' | 'project') => {
    const query = activeSession?.query;
    if (!query || query.kind !== 'usages') return;
    findUsages(query.path, query.word, nextScope);
  }, [activeSession, findUsages]);

  const onSymbolHover = useCallback((path: string, at: CodeSymbolAt | null, point: { x: number; y: number }) => {
    if (!at) {
      clearHoverTimer();
      hoverTimer.current = window.setTimeout(() => {
        hoverTimer.current = undefined;
        setHoverState((current) => (current?.path === path ? undefined : current));
      }, HOVER_DISMISS_MS);
      return;
    }
    clearHoverTimer();
    setHoverState({ path, at, point });
  }, [clearHoverTimer]);

  return {
    sessions: state.sessions,
    activeSession,
    activeId: activeSession?.id,
    setActiveId,
    closeSession,
    togglePinSession,
    clear,
    findUsages,
    goToDeclaration,
    textSearch,
    widenActiveScope,
    peek,
    setPeek,
    openPeekInFind,
    hover,
    setHover,
    onSymbolHover,
    keepHoverOpen,
    scheduleHoverDismiss,
  };
}
