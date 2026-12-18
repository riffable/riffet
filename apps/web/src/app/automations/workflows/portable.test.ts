import { expect, it } from 'vitest';
import { portablePlan, readPlan } from './portable';

it('round-trips role identity without copying local grants, members, provider profiles or run data', () => {
  const plan = {
    scope: 'global' as const, name: 'Trial', allowedPlugins: ['private-plugin'], input: 'private-input',
    steps: ['member/local-member', 'codex/local-profile', 'member/local-member', '@mention/1', '@current'].map((agent, i) => ({
      id: String(i), title: 'Step', prompt: 'Test', agent, grant: 'private-grant', credential: 'private-credential',
    })),
  };
  const exported = portablePlan(plan);
  expect(exported.steps.map(s => s.agent)).toEqual(['@mention/2', 'codex', '@mention/2', '@mention/1', '@current']);
  expect(JSON.stringify(exported)).not.toMatch(/private-|local-/);
  const envelope = { format: 'riffet.agent-collaboration', version: 1, plan };
  expect(readPlan(envelope)).toEqual(exported);
  expect(readPlan(JSON.parse(JSON.stringify({ ...envelope, plan: exported })))).toEqual(exported);
  expect(readPlan({ ...envelope, plan: { name: 'invalid', steps: [null] } })).toBeUndefined();
});
