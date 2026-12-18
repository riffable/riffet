import { expect, it } from 'vitest';
import { workflowDependencies, type WorkflowPlan, type WorkflowStep } from '@contracts';
import { connect, copySteps, deleteItems, ensurePositions, graphEdges, insertStep, messageChoices, moveSteps } from './graphOps';
import { flowCanvas, flowEditContext, flowEditPrompt, mergeFlowEdit } from './flowEdit';
import { portablePlan, readPlan } from './portable';

const step = (id: string, deps?: string[]): WorkflowStep => ({ id, title: id, prompt: id, dependsOn: deps });
const plan: WorkflowPlan = { name: 'Review', steps: [step('a'), step('b'), step('join', ['a', 'b'])] };

it('keeps message access explicit across edits, appended participants and duplicated branches', () => {
  const actor = (id: string, group?: string) => ({ ...step(id), agent: 'codex', group });
  const a = actor('a', 'fresh');
  const steps = [a, actor('b'), actor('c', 'old'), actor('d', 'old'), step('decision')];
  const choices = messageChoices(steps, a, false);
  expect(choices.map(c => c.members.map(m => m.id))).toEqual([['b'], ['c', 'd']]);
  expect(choices[0]!.change).toMatchObject({ id: 'b', group: 'fresh' });
  expect(choices[1]!.change).toMatchObject({ id: 'a', group: 'old' });
  expect(messageChoices(steps, a, true).map(c => c.change)).toEqual([choices[1]!.change]);
  const together = [a, choices[0]!.change, ...steps.slice(2)];
  const [remove, other] = messageChoices(together, a, false);
  expect(remove!.change).toMatchObject({ id: 'b', group: undefined });
  expect(other!.disabled).toBe(true);
  const copies = copySteps({ ...plan, steps: together }, ['a', 'b'])!.steps.slice(-2);
  expect(copies[0]!.group).toBeTruthy();
  expect(copies[0]!.group).not.toBe('fresh');
  expect(copies[1]!.group).toBe(copies[0]!.group);
});

it('inserts on just one branch, supports splicing it out and never commits a cyclic reconnection', () => {
  const initial = ensurePositions(plan);
  const edge = graphEdges(initial)[0]!;
  const inserted = insertStep(initial, step('audit'), { edge })!;
  expect(workflowDependencies(inserted.steps[2]!)).toEqual(['audit', 'b']);
  expect(workflowDependencies(inserted.steps[3]!)).toEqual(['a']);
  expect(connect(inserted, 'join', 'audit', graphEdges(inserted).find(e => e.target === 'audit'))).toBeUndefined();
  const restored = deleteItems(inserted, ['audit'], [], true)!;
  expect(workflowDependencies(restored.steps[2]!)).toEqual(['a', 'b']);
  expect(restored.steps.map(s => s.position)).toEqual(initial.steps.map(s => s.position));
  const moved = moveSteps(initial, new Map([['a', initial.steps[1]!.position!]]));
  expect(moved.steps[0]?.position).not.toEqual(moved.steps[1]?.position);
  expect(moved.steps[1]).toBe(initial.steps[1]);
  expect(workflowDependencies(moved.steps[2]!)).toEqual(['a', 'b']);
  expect(deleteItems(initial, ['join'], [], true)).toBeUndefined();
  expect(initial.steps[2]!.dependsOn).toEqual(['a', 'b']);
});

it('treats a condition and its dependency as one relation, preserving the verdict on a rewire', () => {
  const branch = { ...step('review', ['a']), when: { stepId: 'a', verdict: 'pass' as const } };
  const before = { ...plan, steps: [...plan.steps.slice(0, 2), branch] };
  const [edge] = graphEdges(before);
  expect(graphEdges(before)).toHaveLength(1);
  const changed = connect(before, 'b', 'review', edge)!;
  expect(changed.steps[2]?.when).toEqual({ stepId: 'b', verdict: 'pass' });
  expect(workflowDependencies(changed.steps[2]!)).toEqual(['b']);
  expect(deleteItems(before, ['review'], [], true)).toBeUndefined();
});

it('keeps a repeat anchored to an ancestor and duplicates a branch with its own ids only', () => {
  const review = { ...step('review', ['edit']), repeat: { from: 'edit', verdict: 'fail' as const, limit: 2 } };
  const loop = { ...plan, steps: [step('edit'), review] };
  expect(deleteItems(loop, [], graphEdges(loop).filter(e => e.kind === 'dependency'), false)).toBeUndefined();
  expect(insertStep(loop, step('side'), { after: ['edit'] })).toBeUndefined();
  const copies = copySteps(loop, ['edit', 'review'])!.steps.slice(2);
  expect(copies[0]?.id).not.toBe('edit');
  expect(copies[1]?.dependsOn).toEqual([copies[0]?.id]);
  expect(copies[1]?.repeat?.from).toBe(copies[0]?.id);
});

it('persists coordinates through portable plans but discards untrusted extra fields and rejects invalid numbers', () => {
  const original = { ...plan, steps: [{ ...step('a'), position: { x: -1, y: 3.5, private: 'hidden' } }] };
  const exported = portablePlan(original);
  const envelope = { format: 'riffet.agent-collaboration', version: 1, plan: exported };
  expect(readPlan(envelope)?.steps[0]?.position).toEqual({ x: -1, y: 3.5 });
  exported.steps[0]!.position!.x = Infinity;
  expect(readPlan(envelope)).toBeUndefined();
});

it('keeps private grants out of the conversation and limits a proposed edit to the selected steps', () => {
  const original = ensurePositions({ ...plan, scope: 'project', allowedPlugins: ['private.plugin'] });
  const scope = { original, base: original, selection: ['join'] };
  expect(flowEditPrompt('revise', flowEditContext(scope.base, scope.selection, []), 'Flow')).not.toMatch(/private\.plugin|"position"/);
  const proposal: WorkflowPlan = {
    name: 'Replacement', scope: 'global', allowedPlugins: ['other.plugin'],
    steps: [step('extra'), { ...step('a'), mode: 'work' }, { ...step('join'), prompt: 'Cite sources' }],
  };
  const merged = mergeFlowEdit(scope, proposal)!;
  expect(merged).toEqual({ ...original, steps: [...original.steps.slice(0, 2),
    { ...proposal.steps[2], position: original.steps[2]!.position }] });
  expect(mergeFlowEdit(scope, { ...proposal, steps: [step('a')] })).toBeUndefined();
});

it('sends rules once and only resyncs what changed since the last message or proposal', () => {
  const members = [{ agent: 'codex' }];
  const start = flowEditContext(plan, ['a', 'b'], members);
  const initial = flowEditPrompt('edit', start, 'Flow');
  expect(initial).toContain('workflow_draft');
  expect(initial).toContain(start.canvas);
  expect(initial).toContain(start.participants);
  const moved = flowEditContext(ensurePositions(plan), ['b', 'a'], members);
  expect(flowEditPrompt('why?', moved, 'Flow', start)).toBe('why?');
  const proposed = { ...plan, name: 'New' };
  const known = { ...start, canvas: flowCanvas(proposed) };
  expect(flowEditPrompt('why?', flowEditContext(proposed, ['a', 'b'], members), 'Flow', known)).toBe('why?');
  const discarded = flowEditPrompt('undo', start, 'Flow', known);
  expect(discarded).toContain(start.canvas);
  expect(discarded).not.toMatch(/workflow_draft|participants/);
  const cleared = flowEditContext(plan, undefined, members);
  const reset = flowEditPrompt('edit', cleared, 'Flow', start);
  expect(reset).not.toBe('edit');
  expect(reset).not.toMatch(/workflow_draft|participants|"steps"/);
  const removed = flowEditPrompt('edit', flowEditContext(plan, undefined, []), 'Flow', cleared);
  expect(removed).toContain('"participants":[]');
  expect(removed).not.toContain('"steps"');
  const restored = flowEditPrompt('continue', start, 'Flow', null);
  expect(restored).toContain(start.canvas);
  expect(restored).not.toContain('workflow_draft');
});
