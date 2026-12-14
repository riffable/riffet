import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

const HISTORY_MARKER = 'riffet.navigation';

export interface PageHistoryEntry {
  id: string;
  index: number;
  payload?: unknown;
}

interface PageHistoryCallbacks {
  onTraverse: (entry: PageHistoryEntry, url: string) => void;
  onBeforeTraverse?: () => void;
  blockTraverse?: (entry: PageHistoryEntry) => boolean;
  confirmTraverse?: (entry: PageHistoryEntry) => Promise<boolean>;
}

type NavigationEntry = { version: 2; chain: string } & (
  | { role: 'base'; id: string; index: -1 }
  | ({ role: 'page' } & PageHistoryEntry)
);
type PageEntry = Extract<NavigationEntry, { role: 'page' }>;
type NavigationEvent = 'popstate' | 'pageshow' | 'pagehide' | 'pointerdown' | 'keydown';
type BrowserHistoryEntry = Pick<NavigationHistoryEntry, 'key' | 'index' | 'sameDocument'>;
interface BrowserNavigation extends Pick<EventTarget, 'addEventListener' | 'removeEventListener'> {
  readonly currentEntry: BrowserHistoryEntry | null;
  entries(): BrowserHistoryEntry[];
}
interface BrowserNavigateEvent extends Event {
  readonly navigationType: string;
  readonly destination: Pick<BrowserHistoryEntry, 'key' | 'sameDocument'>;
}

export interface OverlayNavigationHost {
  history: Pick<History, 'state' | 'replaceState' | 'pushState' | 'back' | 'forward' | 'go'>;
  location: Pick<Location, 'href'>;
  navigation?: BrowserNavigation;
  addEventListener(type: NavigationEvent, listener: (event: Event) => void): void;
  removeEventListener(type: NavigationEvent, listener: (event: Event) => void): void;
}

interface OverlayLayer {
  id: symbol;
  ancestors: readonly symbol[];
  dismiss: () => void;
  escapeOnly: boolean;
}

type Interception = { kind: 'overlay'; layer: OverlayLayer } | { kind: 'confirm'; target: PageEntry };
interface Traversal {
  source: PageEntry;
  target: NavigationEntry;
  phase: 'restoring' | 'confirming' | 'replaying';
  action: Interception;
  lastIndex: number;
}

function makeId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function boundary(chain: string): NavigationEntry {
  return { version: 2, chain, role: 'base', id: chain, index: -1 };
}

/** Browser history orders workbench visits. Overlay scopes handle temporary Back and Escape. */
export class OverlayBackNavigation {
  private readonly layers = new Map<symbol, OverlayLayer>();
  private readonly nativeEntries = new Map<string, NavigationEntry>();
  private started = false;
  private callbacks?: PageHistoryCallbacks;
  private current?: PageEntry;
  private currentUrl?: string;
  private pending?: Traversal;
  private leaving = false;
  private cached = false;

  constructor(private readonly host: OverlayNavigationHost) {}

  /** App starts history after removing login credentials and before mounting the workbench. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.host.addEventListener('popstate', this.onPopState);
    this.host.addEventListener('pageshow', this.onPageShow);
    this.host.addEventListener('pagehide', this.onPageHide);
    this.host.addEventListener('pointerdown', this.onInteraction);
    this.host.addEventListener('keydown', this.onKeyDown);
    this.host.navigation?.addEventListener('navigate', this.onNavigate);
    const entry = this.readEntry();
    if (entry?.role === 'page') this.adopt(entry);
    else if (entry?.role === 'base') this.host.history.forward();
    else this.installGuard();
  }

  install(callbacks: PageHistoryCallbacks): () => void {
    this.start();
    this.callbacks = callbacks;
    return () => {
      if (this.callbacks === callbacks) {
        this.callbacks = undefined;
        this.pending = undefined;
      }
    };
  }

  private readEntry(): NavigationEntry | undefined {
    const state: unknown = this.host.history.state;
    const value = state && typeof state === 'object' ? (state as Record<string, unknown>)[HISTORY_MARKER] : undefined;
    if (!value || typeof value !== 'object') return;
    const entry = value as { version?: number; id?: string; chain?: string; role?: string; index?: number };
    if (typeof entry.id !== 'string') return;
    if (entry.version === 1) {
      if (entry.role === 'base') return boundary(entry.id);
      if (entry.role === 'guard') return { version: 2, chain: entry.id, role: 'page', id: `${entry.id}/first`, index: 0 };
    }
    if (entry.version !== 2 || typeof entry.chain !== 'string') return;
    if (entry.role === 'base' && entry.index === -1) return entry as NavigationEntry;
    if (entry.role === 'page' && typeof entry.index === 'number' && Number.isInteger(entry.index) && entry.index >= 0) return entry as PageEntry;
  }

  private writeEntry(entry: NavigationEntry, url: string, mode: 'push' | 'replace'): void {
    const previous: unknown = this.host.history.state;
    const state = { ...(previous && typeof previous === 'object' ? previous : {}), [HISTORY_MARKER]: entry };
    if (mode === 'push') this.host.history.pushState(state, '', url);
    else this.host.history.replaceState(state, '', url);
  }

  private adopt(entry: PageEntry): void {
    this.current = entry;
    this.currentUrl = this.host.location.href;
    this.leaving = false;
    const api = this.host.navigation;
    const current = api?.currentEntry;
    if (!api || !current) return;
    this.nativeEntries.set(current.key, entry);
    const entries = api.entries();
    const keys = new Set(entries.map((native) => native.key));
    for (const key of this.nativeEntries.keys()) {
      if (!keys.has(key)) this.nativeEntries.delete(key);
    }
    // Reloads recover the boundary's native key as well as the active visit.
    const base = entries.find((native) => native.index === current.index - entry.index - 1 && native.sameDocument);
    if (base) this.nativeEntries.set(base.key, boundary(entry.chain));
  }

  private installGuard(chain = makeId()): void {
    const url = this.currentUrl ?? this.host.location.href;
    this.writeEntry(boundary(chain), url, 'replace');
    const entry = { version: 2, chain, role: 'page', id: makeId(), index: 0 } as const;
    this.writeEntry(entry, url, 'push');
    this.adopt(entry);
  }

  currentEntry(): PageHistoryEntry | undefined {
    return this.current;
  }

  isRestoring(): boolean {
    return this.pending?.phase === 'restoring';
  }

  commit(mode: 'push' | 'replace', url: string, payload?: unknown, options?: { preserveEntry?: boolean }): PageHistoryEntry {
    this.start();
    const browserEntry = this.readEntry();
    if (browserEntry?.role !== 'page') this.installGuard(browserEntry?.chain);
    const current = browserEntry?.role === 'page' ? browserEntry : this.current!;
    this.pending = undefined;
    const entry: PageEntry = {
      version: 2,
      chain: current.chain,
      role: 'page',
      id: mode === 'replace' && options?.preserveEntry ? current.id : makeId(),
      index: mode === 'push' ? current.index + 1 : current.index,
      payload,
    };
    this.writeEntry(entry, url, mode);
    this.adopt(entry);
    return entry;
  }

  backToPreviousPage(): boolean {
    if (this.isRestoring()) return true;
    if (!this.current || this.current.index === 0) return false;
    this.host.history.back();
    return true;
  }

  private interception(source: PageEntry, target: NavigationEntry): Interception | undefined {
    const top = target.index < source.index ? this.topLayer() : undefined;
    if (top) return { kind: 'overlay', layer: top };
    if (target.role === 'page' && this.callbacks?.blockTraverse?.(target))
      return { kind: 'confirm', target };
  }

  private onNavigate = (event: Event): void => {
    const navigation = event as BrowserNavigateEvent;
    const source = this.current;
    const current = this.host.navigation?.currentEntry;
    if (!source || this.pending || event.defaultPrevented || !event.cancelable || navigation.navigationType !== 'traverse'
      || !navigation.destination.sameDocument || !current || this.readEntry()?.id !== source.id) return;
    const target = this.nativeEntries.get(navigation.destination.key);
    if (!target || target.chain !== source.chain) return;
    const action = this.interception(source, target);
    if (!action) return;
    event.preventDefault();
    this.callbacks?.onBeforeTraverse?.();
    this.intercept(source, target, action);
  };

  private traverse(delta: number): void {
    if (delta === -1) this.host.history.back();
    else if (delta === 1) this.host.history.forward();
    else if (delta) this.host.history.go(delta);
  }

  private intercept(source: PageEntry, target: NavigationEntry, action: Interception): void {
    if (action.kind === 'overlay') {
      if (this.topLayer() === action.layer) action.layer.dismiss();
      return;
    }
    const pending: Traversal = { source, target, phase: 'confirming', action, lastIndex: source.index };
    this.pending = pending;
    const confirmation = this.callbacks?.confirmTraverse?.(action.target);
    void Promise.resolve(confirmation).then((allowed) => {
      if (this.pending !== pending) return;
      if (!allowed || this.readEntry()?.id !== source.id) {
        this.pending = undefined;
        return;
      }
      pending.phase = 'replaying';
      this.traverse(target.index - source.index);
    }, () => { if (this.pending === pending) this.pending = undefined; });
  }

  private onPopState = (): void => {
    const target = this.readEntry();
    const source = this.current;
    if (!target || (source && target.chain !== source.chain)) {
      this.pending = undefined;
      return;
    }
    if (!source) {
      if (target.role === 'page') this.publish(target);
      return;
    }
    const pending = this.pending;
    if (pending?.phase === 'restoring' && target.id === pending.source.id) {
      this.pending = undefined;
      this.intercept(pending.source, pending.target, pending.action);
      return;
    }
    if (pending?.phase === 'replaying' && target.id === pending.target.id && target.role === 'page') {
      this.pending = undefined;
      this.publish(target);
      return;
    }
    if (pending?.phase === 'restoring') {
      // A second toolbar Back can arrive before the corrective traversal. Recompute its remaining
      // distance once the browser begins moving back toward the published entry.
      const remaining = source.index - target.index;
      if (Math.abs(remaining) < Math.abs(source.index - pending.lastIndex)) this.traverse(remaining);
      pending.lastIndex = target.index;
      return;
    }
    if (target.id === source.id) {
      this.leaving = false;
      return;
    }
    this.callbacks?.onBeforeTraverse?.();
    const action = this.interception(source, target);
    if (action) {
      this.pending = { source, target, phase: 'restoring', action, lastIndex: target.index };
      this.traverse(source.index - target.index);
      return;
    }
    this.pending = undefined;
    if (target.role === 'page') this.publish(target);
    else {
      // The first visit still supplies the address if this tab has nowhere else to go back.
      if (source.index === 0 && this.currentUrl !== this.host.location.href)
        this.host.history.replaceState(this.host.history.state, '', this.currentUrl);
      this.leaving = true;
      this.host.history.back();
    }
  };

  private publish(target: PageEntry): void {
    this.adopt(target);
    flushSync(() => this.callbacks?.onTraverse(target, this.host.location.href));
  }

  private onPageHide = (): void => {
    this.cached = true;
    this.pending = undefined;
  };

  private onPageShow = (): void => {
    if (!this.cached) return;
    this.cached = false;
    const entry = this.readEntry();
    if (entry?.role === 'page') this.publish(entry);
    // Forward after leaving the workbench lands on its boundary. Continue to the first visit.
    else if (entry?.role === 'base') this.host.history.forward();
  };

  private onInteraction = (): void => {
    const entry = this.readEntry();
    if (this.leaving && entry?.role === 'base') {
      this.leaving = false;
      this.host.history.forward();
    }
  };

  private onKeyDown = (event: Event): void => {
    const key = event as KeyboardEvent;
    // Radix's document listener gets Escape first, so only a still-unhandled Escape goes here.
    if (key.defaultPrevented || key.isComposing) return;
    if (key.key === 'Escape') {
      const layer = this.topLayer(true);
      if (this.pending?.phase !== 'restoring' && layer) {
        key.preventDefault();
        layer.dismiss();
      }
      return;
    }
    this.onInteraction();
  };

  register(id: symbol, ancestors: readonly symbol[], dismiss: () => void, escapeOnly = false): () => void {
    const layer = { id, ancestors, dismiss, escapeOnly };
    this.layers.set(id, layer);
    return () => {
      if (this.layers.get(id) === layer) this.layers.delete(id);
    };
  }

  dispose(): void {
    this.layers.clear();
    this.host.removeEventListener('popstate', this.onPopState);
    this.host.removeEventListener('pageshow', this.onPageShow);
    this.host.removeEventListener('pagehide', this.onPageHide);
    this.host.removeEventListener('pointerdown', this.onInteraction);
    this.host.removeEventListener('keydown', this.onKeyDown);
    this.host.navigation?.removeEventListener('navigate', this.onNavigate);
    this.started = false;
    this.pending = undefined;
    this.nativeEntries.clear();
  }

  private topLayer(includeEscapeOnly = false): OverlayLayer | undefined {
    const layers = [...this.layers.values()].filter((layer) => includeEscapeOnly || !layer.escapeOnly);
    // React mounts child effects before parent effects. Ignore ancestors of any visible layer.
    return layers.filter((layer) => !layers.some((other) => other.ancestors.includes(layer.id))).at(-1);
  }
}

/** Whether a descendant sits inside a mounted modal `DialogContent`, whose `RemoveScroll` blocks scrolling in portalled non-modal popovers. */
export const ModalDialogContext = createContext(false);

export const OverlayScopeContext = createContext<readonly symbol[]>([]);
/** Whether the nearest overlay root is open. A surface outside one never freezes. */
export const OverlayOpenContext = createContext(true);

/**
 * A surface's children while it is open, and the children it last showed open while it plays its
 * exit. Choosing an item usually changes the state the surface is drawn from (the pick sorts first,
 * its check moves, a row it offered goes away, a label flips); the fading surface keeps showing the
 * one the reader chose from. State inside the content still updates; only the caller's re-renders stop.
 */
export function useClosingSnapshot<T>(children: T): T {
  const open = useContext(OverlayOpenContext);
  const shown = useRef(children);
  if (open) shown.current = children;
  return shown.current;
}

let navigation: OverlayBackNavigation | undefined;

function browserNavigation(): OverlayBackNavigation {
  return navigation ??= new OverlayBackNavigation(window);
}

export function startOverlayNavigation(): void {
  browserNavigation().start();
}

export function installHistory(callbacks: PageHistoryCallbacks): () => void {
  return browserNavigation().install(callbacks);
}

export function currentPageEntry(): PageHistoryEntry | undefined {
  return navigation?.currentEntry();
}

export function isPageHistoryRestoring(): boolean {
  return navigation?.isRestoring() ?? false;
}

export function commitPageUrl(mode: 'push' | 'replace', url: string, payload?: unknown, options?: { preserveEntry?: boolean }): PageHistoryEntry {
  return browserNavigation().commit(mode, url, payload, options);
}

export function backToPreviousPage(): boolean {
  return navigation?.backToPreviousPage() ?? false;
}

interface OverlayOpenProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** A browser Back may pop an internal page while an explicit Close still dismisses the root. */
  onBack?: () => void;
  /** Routed pages already handle browser Back through History. */
  escapeOnly?: boolean;
}

/** Preserve Radix's controlled/uncontrolled contract while registering only actually open roots. */
export function useOverlayState({ open: controlledOpen, defaultOpen = false, onOpenChange, onBack, escapeOnly }: OverlayOpenProps) {
  const [localOpen, setLocalOpen] = useState(defaultOpen);
  const controlled = useRef(controlledOpen !== undefined);
  const callback = useRef(onOpenChange);
  const backCallback = useRef(onBack);
  controlled.current = controlledOpen !== undefined;
  callback.current = onOpenChange;
  backCallback.current = onBack;
  const open = controlledOpen ?? localOpen;
  const id = useRef(Symbol('overlay'));
  const ancestors = useContext(OverlayScopeContext);
  const scope = useMemo(() => [...ancestors, id.current], [ancestors]);
  const changeOpen = useCallback((next: boolean) => {
    if (!controlled.current) setLocalOpen(next);
    callback.current?.(next);
  }, []);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    return browserNavigation().register(id.current, ancestors, () => {
      // Browser callbacks run outside React. Commit the close before another Back chooses a layer.
      flushSync(() => backCallback.current ? backCallback.current() : changeOpen(false));
    }, escapeOnly);
  }, [open, ancestors, changeOpen, escapeOnly]);

  return { open, onOpenChange: changeOpen, scope };
}
