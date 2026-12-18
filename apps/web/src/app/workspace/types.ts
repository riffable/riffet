import type { TabNewMode, TabOpenMode, TabStyle } from '../tabs/tabsStore';

export type { TabNewMode, TabOpenMode, TabStyle };

export type DiffScope = 'session' | 'git';
export type FileTabMode = 'code' | 'diff';
export type SplitOrientation = 'auto' | 'horizontal' | 'vertical';
export type ResolvedSplitOrientation = 'horizontal' | 'vertical';

export type WorkspaceTab =
  | { id: string; kind: 'collaboration'; projectId: string; runId: string; preview: boolean }
  | {
      id: string;
      kind: 'session';
      sessionId: string;
      preview: boolean;
    }
  | {
      /** Unified document tab: one instance per `(projectId, path)` across the canvas, switching `code` / `diff` in place. */
      id: string;
      kind: 'file';
      projectId: string;
      path: string;
      view: FileTabMode;
      diffScope?: DiffScope;
      /** Optional session owning the net snapshot diff when opened from a conversation's outputs. */
      sessionId?: string;
      preferSession?: boolean;
      outsideProject?: boolean;
      line?: number;
      column?: number;
      /** Changes on every explicit line jump, including repeated jumps to the same line. */
      lineRequest?: number;
      preview: boolean;
    }
  | {
      /** Single canvas-wide Follow review tab that tracks the currently focused conversation's live outputs & diff. */
      id: string;
      kind: 'review';
      scope: DiffScope;
      path?: string;
      preview: boolean;
    };

export interface WorkspacePane {
  id: string;
  tabs: WorkspaceTab[];
  activeTabId: string;
  /** Relative size weight along the active split axis; normalized across visible panes. */
  weight: number;
  /** Last active session tab in this pane, used as fallback when closing file/review tabs. */
  anchorTabId?: string;
}

export interface CallSplit {
  callerId: string;
  calleeId: string;
  active: boolean;
}

export interface WorkspaceState {
  /** Only the first entry can own the visible split. Others are suspended until the caller returns. */
  callSplits: CallSplit[];
  tabStyle: TabStyle;
  openMode: TabOpenMode;
  newMode: TabNewMode;
  /** Split axis preference: `auto` follows canvas aspect ratio (vertical on portrait displays). */
  splitOrientation: SplitOrientation;
  panes: WorkspacePane[];
  activePaneId: string;
  /** Most recently focused pane containing an active session tab. */
  activeSessionPaneId: string;
  /** Per-session last viewed file path inside the Follow review tab (in-memory only). */
  lastDiffPathBySession: Record<string, string>;
}

export const sessionTabId = (sessionId: string) => `session:${sessionId}`;
export const fileTabId = (projectId: string, path: string) => `file:${projectId}:${path}`;
export const REVIEW_TAB_ID = 'review:follow';

export const collaborationTabId = (projectId: string, runId: string) => `collaboration:${projectId}:${runId}`;
