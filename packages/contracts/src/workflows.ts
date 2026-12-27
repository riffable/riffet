import type { RevisionSymbols } from './changes.js';
import type { SessionReferenceInput } from './session.js';

/** A definition describes reusable rules. A run owns a snapshot, never the grants of a previous run. */
export type WorkflowVerdict = 'pass' | 'fail' | 'unclear';
export interface WorkflowAttachmentInput { id: string }
export interface WorkflowContextInput { path: string; line?: number }
export interface WorkflowEvent {
  projectId: string;
  runId?: string;
  sessionId?: string;
  kind: 'run' | 'definition' | 'draft' | 'message';
}
export interface WorkflowWorktreeEntry {
  attemptId: string;
  stepId: string;
  worktreeProjectId: string;
  branch?: string;
  path: string;
  status: WorkflowAttempt['status'];
  dirty?: boolean;
  commits?: number;
  error?: string;
  worktreeBase?: string;
  delivery?: WorkflowDelivery;
  deliveries?: WorkflowDelivery[];
  deliveryError?: string;
  active?: boolean;
  archived?: boolean;
}
export interface WorkflowDeliveryIdentity {
  base: string;
  branch: string;
  head: string;
  indexTree: string;
  indexHash: string;
  tree: string;
  pending: boolean;
}
export interface WorkflowDelivery extends WorkflowDeliveryIdentity {
  versionId: string;
  createdAt: string;
  captureRequestId?: string;
  automatic?: boolean;
  files: number;
  complete: boolean;
}
export interface WorkflowDeliveryImage {
  path: string;
  before: string | null;
  after: string | null;
  beforeBase64?: string;
  afterBase64?: string;
  mode?: string;
}
export interface WorkflowDeliveryCapture {
  identity: WorkflowDeliveryIdentity;
  files: WorkflowDeliveryImage[];
  count: number;
  complete: boolean;
}
export interface WorkflowDeliveryFile {
  reason?: string | null;
  path: string;
  status: 'created' | 'modified' | 'deleted';
  added?: number;
  removed?: number;
  binary?: boolean;
  renamedFrom?: string;
  complete?: boolean;
}
export interface WorkflowDeliveryList {
  /** Commands observed in the producing turn, on the first page of an automatic delivery. */
  commands?: import('./work-items.js').WorkItemCommand[];
  complete?: boolean;
  delivery: WorkflowDelivery;
  files: WorkflowDeliveryFile[];
  total: number;
}
export interface WorkflowDeliveryDiff {
  symbols?: RevisionSymbols;
  path: string;
  before: string | null;
  after: string | null;
  binary: boolean;
  complete?: boolean;
}
export interface WorkflowWorktreeCleanupItem {
  attemptId: string;
  stepId: string;
  worktreeProjectId: string;
  branch?: string;
  path?: string;
  removed: boolean;
  reason?: string;
}
export interface WorkflowWorktreeCleanupResult {
  removed: WorkflowWorktreeCleanupItem[];
  skipped: WorkflowWorktreeCleanupItem[];
}
export interface WorkflowStep {
  id: string;
  /** Top left in canvas coordinates. Dragging a node never reorders execution. */
  position?: { x: number; y: number };
  title: string;
  /** Omit agent for an owner decision. Targets use agent_call's backend[/profile] or member/id. */
  agent?: string;
  model?: string;
  mode?: 'consult' | 'work';
  worktree?: boolean;
  /** Optional wall-clock timeout in milliseconds for this step attempt. */
  timeoutMs?: number;
  prompt: string;
  dependsOn?: string[];
  when?: { stepId: string; verdict: WorkflowVerdict };
  /** A bounded review loop, from an ancestor through this step. */
  repeat?: { from: string; verdict: WorkflowVerdict; limit: number };
  /** Only these steps can exchange messages. Both must opt in. */
  group?: string;
  /** Propose additional work within this run. */
  dynamic?: boolean;
}
export interface WorkflowParticipant { agent: string; model?: string }
export interface WorkflowPlan {
  /** Global definitions are reusable on this server. Each execution still belongs to one project. */
  scope?: 'project' | 'global';
  allowedPlugins?: string[];
  /** Subset of allowedPlugins explicitly authorized to read automatic worktree deliveries. */
  deliveryPlugins?: string[];
  name: string;
  steps: WorkflowStep[];
  parallel?: number;
}
export interface WorkflowSave {
  id?: string; projectId: string; plan: WorkflowPlan; version?: number;
  /** Consume this exact conversation draft when saving a definition or revision. */
  sourceDraft?: { sessionId: string; createdAt: string };
  /** On first save, move the editing conversations of this draft to the new definition. */
  editorSessionId?: string;
}
export interface WorkflowDefinition { id: string; version: number; projectId: string; plan: WorkflowPlan; createdAt: string }
export interface WorkflowStart {
  requestId: string;
  projectId: string;
  sessionId?: string;
  workItemId?: string;
  definitionId?: string;
  version?: number;
  plan?: WorkflowPlan;
  input: string;
  attachments?: WorkflowAttachmentInput[];
  context?: WorkflowContextInput[];
  references?: SessionReferenceInput[];
}
export type WorkflowStatus = 'running' | 'paused' | 'waiting' | 'completed' | 'failed' | 'cancelled';
export interface WorkflowAttempt {
  id: string;
  stepId: string;
  sessionId: string;
  commandId: string;
  runId?: string;
  agent?: string;
  model?: string;
  status: 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'skipped';
  createdAt: string;
  finishedAt?: string;
  output?: string;
  error?: string;
  tokens?: number;
  verdict?: WorkflowVerdict;
  /** Structured verdict reported by the participant via `workflow_report`. */
  reportedVerdict?: WorkflowVerdict;
  /** Optional summary accompanying `reportedVerdict`. */
  reportedSummary?: string;
  /** True when the attempt was stopped and failed due to exceeding its step timeout. */
  timedOut?: boolean;
  reusedFrom?: string;
  /** Evidence origin retained across branches for deletion, never a native dispatch target. */
  sourceSessionId?: string;
  supersededAt?: string;
  pendingStop?: boolean;
  inputRequired?: boolean;
  outputTruncated?: boolean;
  worktreeProjectId?: string;
  /** Git branch created for this step's worktree, if any. */
  worktreeBranch?: string;
  /** The commit actually checked out when this attempt's worktree was created. */
  worktreeBase?: string;
  preparingWorktree?: boolean;
  capturingDelivery?: boolean;
  deliveryCapture?: Omit<WorkflowDelivery, 'versionId'>;
  delivery?: WorkflowDelivery;
  deliveries?: WorkflowDelivery[];
  deliveryError?: string;
  inputDeliveries?: Array<{ attemptId: string; workspaceId: string; sessionId: string; delivery: WorkflowDelivery }>;
  /** The input versions actually read by this attempt. */
  reviewedVersionIds?: string[];
}
export interface WorkflowRun extends Omit<WorkflowStart, 'plan'> {
  id: string;
  plan: WorkflowPlan;
  status: WorkflowStatus;
  attempts: WorkflowAttempt[];
  createdAt: string;
  updatedAt: string;
  forkedFrom?: string;
}
export type WorkflowAction =
  | { kind: 'pause' | 'resume' | 'cancel' }
  | { kind: 'stop'; stepId: string; attemptId: string }
  | { kind: 'retry'; stepId: string; attemptId: string; agent?: string; model?: string }
  | { kind: 'decide'; stepId: string; attemptId: string; verdict: WorkflowVerdict; output?: string }
  | { kind: 'append'; steps: WorkflowStep[] }
  | { kind: 'fork'; stepId: string; requestId: string };
export interface WorkflowMessage { id: string; from: string; to?: string; text: string; createdAt: string }

/** A condition consumes the source result even if it isn't listed explicitly. */
export function workflowDependencies(step: WorkflowStep): string[] {
  return [...new Set([...(step.dependsOn ?? []), ...(step.when ? [step.when.stepId] : [])])];
}

/** The selected step and every step whose input would change on retry. */
export function workflowDownstream(plan: WorkflowPlan, id: string): Set<string> {
  const affected = new Set([id]);
  for (const from of affected) {
    for (const step of plan.steps) if (workflowDependencies(step).includes(from)) affected.add(step.id);
  }
  return affected;
}

/** Shared by the editor (including unfinished assignments) and the server. Only explicit repeats can loop. */
export function workflowTopologyIssue(plan: WorkflowPlan) {
  const byId = new Map(plan.steps.map(step => [step.id, step]));
  if (byId.size !== plan.steps.length) return 'duplicate';
  if (byId.has('owner')) return 'reserved';
  const visiting = new Set<string>();
  const ancestors = new Map<string, Set<string>>();
  function visit(step: WorkflowStep): 'cycle' | 'unknown' | undefined {
    if (ancestors.has(step.id)) return;
    if (visiting.has(step.id)) return 'cycle';
    visiting.add(step.id);
    const inputs = new Set([step.id]);
    for (const dep of workflowDependencies(step)) {
      const upstream = byId.get(dep);
      if (!upstream) return 'unknown';
      const issue = visit(upstream);
      if (issue) return issue;
      for (const id of ancestors.get(dep)!) inputs.add(id);
    }
    visiting.delete(step.id);
    ancestors.set(step.id, inputs);
  }
  for (const step of plan.steps) {
    const issue = visit(step);
    if (issue) return issue;
  }
  // A repeat must rejoin every side branch it could invalidate.
  for (const step of plan.steps) {
    if (!step.repeat) continue;
    const inputs = ancestors.get(step.id)!;
    if (!inputs.has(step.repeat.from)) return 'repeatSource';
    for (const [id, branch] of ancestors) {
      if (branch.has(step.repeat.from) && !inputs.has(id) && !branch.has(step.id)) return 'repeatJoin';
    }
  }
}
