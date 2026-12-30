/**
 * What the side panel's tabs hold, as the strings the panel state stores. A view tab is the view's
 * id; the start page and shell terminals use keys no view id can take (view ids never start with `@`).
 */
export const START_TAB = '@start';
const TERMINAL_PREFIX = '@terminal:';

export const terminalTab = (terminalId: string) => `${TERMINAL_PREFIX}${terminalId}`;
/** The shell a tab shows, or undefined for a view or the start page. */
export const terminalOfTab = (key: string) => (key.startsWith(TERMINAL_PREFIX) ? key.slice(TERMINAL_PREFIX.length) : undefined);

/**
 * Panel home scope key for the new-session / project home page (when no session is active):
 * regular projects use `projectId`; team members get their own scope so home state never bleeds
 * across same-directory members and regular home pages.
 */
export const panelScopeKey = (projectId: string, memberId?: string) => (
  projectId ? (memberId ? `member:${memberId}:${projectId}` : projectId) : ''
);

/**
 * Panel state key: every conversation has its own isolated panel state (`session:<sessionId>`),
 * while the new-session / project home page (no active session) gets a separate home bucket.
 */
export const panelContextKey = (projectScope: string, sessionId?: string) => (
  sessionId ? `session:${sessionId}` : (projectScope ? `home:${projectScope}` : 'home')
);

/** Where the panel sits: docked beside the conversation, docked under it, or floating over it. */
export type PanelPlacement = 'right' | 'bottom' | 'float';
/** The window's shape, by which the placement is remembered: a portrait window gets its own. */
export type PanelOrientation = 'landscape' | 'portrait';
export type PanelPlacements = Partial<Record<PanelOrientation, PanelPlacement>>;

/**
 * The placement the panel takes: the reader's choice for this orientation, else beside the
 * conversation in a landscape window and under it in a portrait one. A window too narrow to dock
 * beside the conversation docks the panel under it instead.
 */
export function resolvePlacement(chosen: PanelPlacements, orientation: PanelOrientation, canDockRight: boolean): PanelPlacement {
  const placement = chosen[orientation] ?? (orientation === 'portrait' ? 'bottom' : 'right');
  return placement === 'right' && !canDockRight ? 'bottom' : placement;
}
