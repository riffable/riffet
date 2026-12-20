import type { CodeOutlineItem } from './workspace.js';

export interface RevisionSymbols {
  before: Pick<CodeOutlineItem, 'name' | 'kind' | 'line'>[];
  after: Pick<CodeOutlineItem, 'name' | 'kind' | 'line'>[];
  truncated: boolean;
}

/** Read-only project history never shares an address space with task or workflow versions. */
export interface FileRevision {
  id: string;
  createdAt: string;
  sequence: number;
  parentId?: string | null;
  complete: boolean;
  meta?: { gap?: boolean; watchDegraded?: boolean };
}
/** Settings belong to one server. Only the active scope determines which projects are recorded. */
export interface FileHistorySettings {
  revision: number;
  available: boolean;
  enabled: boolean;
  scope: 'all' | 'selected';
  includedProjectIds: string[];
  excludedProjectIds: string[];
  retentionDays: number;
  storageBytes: number;
}

export interface FileHistory {
  /** Current workspace head, even when filtering history by path. */
  headId?: string | null;
  retentionBoundary?: number | null;
  interruptedUndo?: InterruptedUndo;
  watching: boolean;
  degraded: boolean;
  revisions: FileRevision[];
  nextCursor?: string | null;
}
export interface ChangedPath {
  reason?: string | null;
  renamedFrom?: string;
  complete?: boolean;
  path: string;
  status: 'created' | 'deleted' | 'modified';
  added?: number;
  removed?: number;
  binary?: boolean;
}
export interface RevisionPaths {
  files: ChangedPath[];
  total: number;
  nextCursor?: string | null;
  complete: boolean;
}
export interface UndoPreview {
  before: string;
  after: string;
  expectedHash: string;
  resultHash: string;
  mode: string;
}
export interface RevisionDiff extends ChangedPath {
  symbols?: RevisionSymbols;
  parentId?: string | null;
  gap?: boolean;
  hunks?: Array<{ beforeStart: number; beforeEnd: number; afterStart: number; afterEnd: number }>;
  before: string | null;
  after: string | null;
  complete: boolean;
  afterRef?: { hash: string; mode: string } | null;
  beforeRef?: { hash: string; mode: string } | null;
}

/** Only identified work and saved versions can supply content for a write. */
export type UndoSource =
  | { kind: 'revision'; revisionId: string; currentId: string; paths?: string[] }
  | { kind: 'turn'; sessionId: string; lane: import('./sync.js').SyncLane; turn: string }
  | { kind: 'submission'; workItemId: string; submissionId: string };
export interface UndoGroupPreview {
  files: Array<UndoPreview & { path: string }>;
  fingerprint: string;
}
export interface UndoGroupResult {
  checkpointId: string;
  count: number;
  recorded?: boolean;
}
export interface InterruptedUndo {
  checkpointId: string;
  count: number;
}
