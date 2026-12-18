import { graphlib, layout } from '@dagrejs/dagre';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import {
  WORKFLOW_BUDGET as limits, workflowDependencies, workflowDownstream, workflowTopologyIssue,
  type WorkflowPlan, type WorkflowStep, type WorkflowVerdict,
} from '@contracts';
import { newId } from '@/lib/utils';

export type Point = NonNullable<WorkflowStep['position']>;

/** Joining an existing group grants access to every member. Show them together and never merge two groups implicitly. */
export function messageChoices(steps: WorkflowStep[], step: WorkflowStep, appending: boolean) {
  const peers = steps.filter(s => s.id !== step.id && s.agent !== undefined);
  const joined = peers.some(s => s.group === step.group);
  return peers.flatMap(peer => {
    const checked = !!step.group && peer.group === step.group;
    if (appending && !peer.group) return [];
    if (peer.group && (!checked || appending)) {
      const members = peers.filter(s => s.group === peer.group);
      if (members[0] !== peer) return [];
      if (!appending && joined && members.length === 1) {
        return [{ members, checked, disabled: false, change: { ...peer, group: step.group } }];
      }
      return [{ members, checked, disabled: !checked && joined, change: { ...step, group: checked ? undefined : peer.group } }];
    }
    return [{ members: [peer], checked, disabled: false, change: { ...peer, group: checked ? undefined : step.group } }];
  });
}

export const NODE_WIDTH = 228;
export const NODE_HEIGHT = 84;
const ROW = NODE_HEIGHT + 108;
export const COLUMN = NODE_WIDTH + 52;

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: 'dependency' | 'condition' | 'repeat';
  label?: string;
}

function verdict(value: WorkflowVerdict) {
  if (value === 'pass') return i18n._(msg`通过`);
  if (value === 'fail') return i18n._(msg`不通过`);
  return i18n._(msg`无法判断`);
}

/** The plan remains authoritative. A condition already supplies its own dependency. */
export function graphEdges(plan: WorkflowPlan): GraphEdge[] {
  const result: GraphEdge[] = [];
  const add = (kind: GraphEdge['kind'], source: string, target: string, label?: string) =>
    result.push({ id: JSON.stringify([kind, source, target]), source, target, kind, label });
  for (const step of plan.steps) {
    for (const id of workflowDependencies(step)) {
      if (id === step.when?.stepId) add('condition', id, step.id, verdict(step.when.verdict));
      else add('dependency', id, step.id);
    }
    if (step.repeat) add('repeat', step.id, step.repeat.from, verdict(step.repeat.verdict) + ' × ' + step.repeat.limit);
  }
  return result;
}

export function graphIssue(plan: WorkflowPlan): string | undefined {
  switch (workflowTopologyIssue(plan)) {
    case 'duplicate': return i18n._(msg`步骤标识重复。`);
    case 'reserved': return i18n._(msg`步骤标识不能用 owner。`);
    case 'cycle': return i18n._(msg`步骤不能互相等待。需要循环时，请设置重复条件。`);
    case 'unknown': return i18n._(msg`找不到前置步骤。`);
    case 'repeatSource': return i18n._(msg`只能从当前步骤或上游步骤开始重复。`);
    case 'repeatJoin': return i18n._(msg`重复执行前，请先汇合并行分支。`);
  }
}

/** Full layout runs only on request or when opening a plan without coordinates. */
export function layoutPlan(plan: WorkflowPlan): WorkflowPlan {
  if (!plan.steps.length) return plan;
  const graph = new graphlib.Graph().setGraph({ rankdir: 'TB', nodesep: COLUMN - NODE_WIDTH, ranksep: ROW - NODE_HEIGHT });
  // Use local ordinals so imported ids never collide with graphlib's internal names.
  const keys = new Map(plan.steps.map(({ id }, index) => [id, String(index)]));
  for (const key of keys.values()) graph.setNode(key, { width: NODE_WIDTH, height: NODE_HEIGHT });
  for (const step of plan.steps) {
    for (const id of workflowDependencies(step)) {
      if (keys.has(id)) graph.setEdge(keys.get(id)!, keys.get(step.id)!, {});
    }
  }
  layout(graph, { disableOptimalOrderHeuristic: true });
  return { ...plan, steps: plan.steps.map(step => {
    const { x, y } = graph.node(keys.get(step.id)!);
    return { ...step, position: { x: Math.round(x - NODE_WIDTH / 2), y: Math.round(y - NODE_HEIGHT / 2) } };
  }) };
}

const overlaps = (a: Point, b: Point) =>
  Math.abs(a.x - b.x) < NODE_WIDTH + 16 && Math.abs(a.y - b.y) < NODE_HEIGHT + 16;

/** Stop a group at the nearest free edge. Only the cards being dragged may move. */
export function moveSteps(plan: WorkflowPlan, positions: ReadonlyMap<string, Point>): WorkflowPlan {
  const fixed = plan.steps.flatMap(s => !positions.has(s.id) && s.position ? [s.position] : []);
  const moving = [...positions.values()];
  const fits = (delta: Point) => moving.every(p => {
    const at = { x: p.x + delta.x, y: p.y + delta.y };
    return Math.abs(at.x) <= limits.canvasExtent && Math.abs(at.y) <= limits.canvasExtent && !fixed.some(q => overlaps(at, q));
  });
  let offset: Point | undefined = { x: 0, y: 0 };
  if (!fits(offset)) {
    const offsets: Point[] = [];
    for (const p of moving) for (const q of fixed) {
      for (const sign of [1, -1]) {
        offsets.push({ x: q.x - p.x + sign * (NODE_WIDTH + 16), y: 0 },
          { x: 0, y: q.y - p.y + sign * (NODE_HEIGHT + 24) });
      }
    }
    offset = offsets.sort((a, b) => Math.abs(a.x + a.y) - Math.abs(b.x + b.y)).find(fits);
  }
  if (!offset) return plan;
  const steps = plan.steps.map(step => {
    const p = positions.get(step.id);
    if (!p) return step;
    const x = p.x + offset.x, y = p.y + offset.y;
    return step.position?.x === x && step.position.y === y ? step : { ...step, position: { x, y } };
  });
  return steps.some((s, i) => s !== plan.steps[i]) ? { ...plan, steps } : plan;
}

function available(point: Point, placed: Point[]): Point {
  const clamp = (n: number) => Math.max(-limits.canvasExtent, Math.min(limits.canvasExtent, n));
  const at = { x: clamp(point.x), y: clamp(point.y) };
  const fits = (at: Point) => !placed.some(p => overlaps(at, p));
  if (fits(at)) return at;
  for (let i = 1; i <= placed.length; i++) {
    for (const x of [at.x + i * COLUMN, at.x - i * COLUMN]) {
      if (Math.abs(x) <= limits.canvasExtent && fits({ x, y: at.y })) return { x, y: at.y };
    }
  }
  return at;
}

const centerX = (points: Point[]) => Math.round(points.reduce((sum, p) => sum + p.x, 0) / points.length);

/** Place new or dynamically appended work near its neighbors without rearranging existing steps. */
export function ensurePositions(plan: WorkflowPlan): WorkflowPlan {
  if (plan.steps.every(step => step.position)) return plan;
  const positions = new Map(plan.steps.flatMap(step => step.position ? [[step.id, step.position] as const] : []));
  const suggested = layoutPlan(plan);
  if (!positions.size) return suggested;
  const steps = plan.steps.map((step, index) => {
    if (step.position) return step;
    const parents = workflowDependencies(step).flatMap(id => positions.get(id) ?? []);
    const children = plan.steps.flatMap(s => workflowDependencies(s).includes(step.id) ? positions.get(s.id) ?? [] : []);
    const point = parents.length ? { x: centerX(parents), y: Math.max(...parents.map(p => p.y)) + ROW }
      : children.length ? { x: centerX(children), y: Math.min(...children.map(p => p.y)) - ROW }
        : suggested.steps[index]!.position!;
    const position = available(point, [...positions.values()]);
    positions.set(step.id, position);
    return { ...step, position };
  });
  return { ...plan, steps };
}

const valid = (plan: WorkflowPlan) => workflowTopologyIssue(plan) ? undefined : plan;
const find = (plan: WorkflowPlan, id: string) => plan.steps.find(step => step.id === id);

/** Keep the order in which upstream results are fed into the downstream prompt. */
function substitute(step: WorkflowStep, from: string, to: string): WorkflowStep {
  return { ...step, dependsOn: [...new Set(step.dependsOn!.map(id => id === from ? to : id))] };
}

/** Drop all representations of a visible edge, including an explicit duplicate of a condition. */
function unlink(plan: WorkflowPlan, edge: GraphEdge): WorkflowPlan {
  const { source, target, kind } = edge;
  return { ...plan, steps: plan.steps.map(step => {
    if (kind === 'repeat') return step.id === source && step.repeat?.from === target ? { ...step, repeat: undefined } : step;
    if (step.id !== target) return step;
    return {
      ...step, dependsOn: step.dependsOn?.filter(id => id !== source),
      when: step.when?.stepId === source ? undefined : step.when,
    };
  }) };
}

export function connect(plan: WorkflowPlan, source: string, target: string, replace?: GraphEdge): WorkflowPlan | undefined {
  if (!find(plan, source) || !find(plan, target)) return;
  if (replace && replace.source === source && replace.target === target) return plan;
  const draft = replace ? unlink(plan, replace) : plan;
  const destination = find(draft, target)!;
  if (replace?.kind === 'repeat') {
    const repeat = find(plan, replace.source)?.repeat;
    if (!repeat || repeat.from !== replace.target || find(draft, source)?.repeat) return;
    return valid({ ...draft, steps: draft.steps.map(step => step.id === source
      ? { ...step, repeat: { ...repeat, from: target } } : step) });
  }
  if (source === target || workflowDependencies(destination).includes(source)) return;
  const when = replace?.kind === 'condition' ? find(plan, replace.target)?.when : undefined;
  if (replace?.kind === 'condition' && (when?.stepId !== replace.source || destination.when)) return;
  const previous = replace && find(plan, replace.target);
  if (replace?.kind === 'dependency' && (!previous?.dependsOn?.includes(replace.source) || previous.when?.stepId === replace.source)) return;
  const patched = when ? { ...destination, when: { ...when, stepId: source } }
    : replace && replace.target === target ? substitute(previous!, replace.source, source)
      : { ...destination, dependsOn: [...(destination.dependsOn ?? []), source] };
  return valid({ ...draft, steps: draft.steps.map(step => step === destination ? patched : step) });
}

interface InsertOptions {
  at?: Point;
  after?: string[];
  before?: string[];
  edge?: GraphEdge;
}

/** Shift only the affected downstream branch when a new step needs space. */
function makeRoom(plan: WorkflowPlan, before: string[], y: number): WorkflowPlan {
  const moved = new Set(before.flatMap(id => [...workflowDownstream(plan, id)]));
  const offset = y + ROW - Math.min(...before.map(id => find(plan, id)!.position!.y));
  if (offset <= 0) return plan;
  const placed = plan.steps.filter(step => !moved.has(step.id)).map(step => step.position!);
  return { ...plan, steps: plan.steps.map(step => {
    if (!moved.has(step.id)) return step;
    const position = available({ x: step.position!.x, y: step.position!.y + offset }, placed);
    placed.push(position);
    return { ...step, position };
  }) };
}

/** Direct insertion and dropping an isolated node onto an edge are single, validated mutations. */
export function insertStep(plan: WorkflowPlan, step: WorkflowStep, options: InsertOptions = {}): WorkflowPlan | undefined {
  const { edge, at } = options;
  const existing = find(plan, step.id);
  if (existing && (!edge || existing.repeat || workflowDependencies(existing).length ||
    plan.steps.some(s => s.repeat?.from === step.id || workflowDependencies(s).includes(step.id)))) return;
  if (!existing && plan.steps.length >= limits.steps) return;
  const after = edge ? [edge.source] : options.after ?? [];
  const before = edge ? [edge.target] : options.before ?? [];
  if ([...after, ...before].some(id => !find(plan, id))) return;
  if (edge && (edge.kind !== 'dependency' || !find(plan, edge.target)?.dependsOn?.includes(edge.source)
    || find(plan, edge.target)?.when?.stepId === edge.source)) return;
  let draft = ensurePositions(plan);
  const incoming = after.map(id => find(draft, id)!.position!);
  const outgoing = before.map(id => find(draft, id)!.position!);
  const top = Math.max(...incoming.map(p => p.y));
  const bottom = Math.min(...outgoing.map(p => p.y));
  const neighbors = [...incoming, ...outgoing];
  let desired = at ?? step.position ?? { x: 0, y: 0 };
  if (incoming.length && outgoing.length && bottom > top) {
    desired = { x: centerX(neighbors), y: top + Math.max(ROW, (bottom - top) / 2) };
    draft = makeRoom(draft, before, desired.y);
  } else if (!at && neighbors.length) {
    desired = { x: centerX(neighbors), y: incoming.length ? top + ROW : bottom - ROW };
  }
  const position = available(desired, draft.steps.filter(s => s.id !== step.id).map(s => s.position!));
  const insert = {
    ...(existing ?? step), position,
    dependsOn: [...new Set([...(step.dependsOn ?? []), ...after])],
  };
  const steps = draft.steps.map(s => {
    if (s.id === step.id) return insert;
    if (edge?.target === s.id) return substitute(s, edge.source, step.id);
    if (before.includes(s.id)) return { ...s, dependsOn: [...(s.dependsOn ?? []), step.id] };
    return s;
  });
  if (!existing) steps.push(insert);
  return valid({ ...draft, steps });
}

export function deleteItems(plan: WorkflowPlan, nodeIds: string[], edges: GraphEdge[], bridge: boolean): WorkflowPlan | undefined {
  const removed = new Set(nodeIds);
  const cuts = edges.filter(edge => !removed.has(edge.source) && !removed.has(edge.target));
  const draft = cuts.reduce(unlink, plan);
  let splice: { source: string; target: string } | undefined;
  if (bridge) {
    if (removed.size !== 1 || cuts.length) return;
    const node = find(plan, nodeIds[0]!);
    if (!node || node.when || node.repeat || node.dependsOn?.length !== 1) return;
    const next = plan.steps.filter(s => s.dependsOn?.includes(node.id));
    if (next.length !== 1 || plan.steps.some(s => s.when?.stepId === node.id || s.repeat?.from === node.id)) return;
    splice = { source: node.dependsOn[0]!, target: next[0]!.id };
  }
  const steps = draft.steps.filter(step => !removed.has(step.id)).map(step => {
    if (splice && step.id === splice.target) return substitute(step, nodeIds[0]!, splice.source);
    const when = step.when && removed.has(step.when.stepId) ? undefined : step.when;
    const repeat = step.repeat && removed.has(step.repeat.from) ? undefined : step.repeat;
    const dependsOn = step.dependsOn?.filter(id => !removed.has(id));
    return { ...step, when, repeat, dependsOn };
  });
  const next = valid({ ...draft, steps });
  if (!next || !splice) return next;
  // Reverse the space made by insertion only for adjacent standard rows. Preserve manual spacing
  // and do not pull a join above an independent dependency.
  const removedAt = find(draft, nodeIds[0]!)?.position;
  const above = find(next, splice.source)?.position, below = find(next, splice.target)?.position;
  if (!removedAt || !above || !below || removedAt.y - above.y !== ROW || below.y - removedAt.y !== ROW) return next;
  const branch = workflowDownstream(next, splice.target);
  const fixed = steps.filter(s => !branch.has(s.id));
  const shifted = new Map<string, Point>();
  for (const step of steps) {
    if (!branch.has(step.id) || !step.position) continue;
    const at = { x: step.position.x, y: step.position.y - ROW };
    const inputs = workflowDependencies(step);
    if (fixed.some(s => s.position && (overlaps(at, s.position) || (inputs.includes(s.id) && s.position.y + NODE_HEIGHT >= at.y)))) return next;
    shifted.set(step.id, at);
  }
  return moveSteps(next, shifted);
}

/** Duplicate a selection as one group, without adding links to the original branch. */
export function copySteps(plan: WorkflowPlan, ids: string[]): WorkflowPlan | undefined {
  const draft = ensurePositions(plan);
  const selected = draft.steps.filter(step => ids.includes(step.id));
  if (!selected.length || selected.length + plan.steps.length > limits.steps) return;
  const keys = new Map(selected.map(step => [step.id, newId()]));
  const groups = new Map<string, string>();
  for (const { group } of selected) if (group && !groups.has(group)) groups.set(group, newId());
  const right = Math.max(...draft.steps.map(step => step.position!.x));
  const left = Math.min(...selected.map(step => step.position!.x));
  const width = Math.max(...selected.map(step => step.position!.x)) - left;
  const start = right + COLUMN + width <= limits.canvasExtent ? right + COLUMN
    : Math.min(...draft.steps.map(step => step.position!.x)) - COLUMN - width;
  if (start < -limits.canvasExtent) return;
  const copies = selected.map(step => ({
    ...step, id: keys.get(step.id)!, group: step.group && groups.get(step.group),
    position: { x: step.position!.x - left + start, y: step.position!.y },
    dependsOn: step.dependsOn?.flatMap(id => keys.get(id) ?? []),
    when: step.when && keys.has(step.when.stepId) ? { ...step.when, stepId: keys.get(step.when.stepId)! } : undefined,
    repeat: step.repeat && keys.has(step.repeat.from) ? { ...step.repeat, from: keys.get(step.repeat.from)! } : undefined,
  }));
  return valid({ ...draft, steps: [...draft.steps, ...copies] });
}
