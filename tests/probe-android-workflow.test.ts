import { expect, it, vi } from 'vitest';
import { openVisionModel } from '../scripts/probe-android-model.js';
import { runDraft } from '../scripts/probe-android-workflow.js';
import { replay } from './android-workflow/replay.js';

vi.mock('../scripts/probe-android-model.js', () => ({
  openVisionModel: vi.fn(async () => ({
    close: async () => {},
    async decide(_path: null, prompt: string) {
      const { stage, parts } = JSON.parse(prompt);
      if (stage === 'scope') {
        const clauses = parts.length === 1 ? ['both'] : ['both', 'outside'];
        return JSON.stringify({ order: 'K17', clauses });
      }
      return JSON.stringify({ order: 'K17', left: 'Units', operator: '×', right: 'Rate' });
    },
  })),
}));

it.concurrent.each([
  ['baseline', 'observed', 1],
  ['lost', 'observed', 1],
  ['after-tap', 'observed', 1],
  ['unverified', 'INPUT_UNVERIFIED', 0],
  ['phantom', 'RECORD_MISMATCH', 1],
  ['reuse', 'STALE_READ', 1],
  ['foreign', 'DEVICE_CHANGED', 1],
  ['stop', 'DEVICE_STOPPED', 1],
  ['duplicate', 'AMBIGUOUS_ORDER', 0],
  ['mixed', 'OUT_OF_SCOPE', 0],
  ['unbound', 'UNBOUND_OPERANDS', 0],
  ['quantity', 'UNBOUND_QUANTITY', 0],
] as const)('checks the actual record and never replays a write (%s)', async (fault, expected, writes) => {
  const app = replay(fault);
  const result = await runDraft({
    goal: fault === 'quantity' ? 'Record K17 total plus 3 in a local draft' :
      fault === 'unbound' ? 'Record K17 as last time' : 'Record K17 total in a local draft' + (fault === 'mixed' ? ', then send it' : ''),
    deviceId: 'lab', model: 'test', cwd: '.', signal: new AbortController().signal, request: app.request,
  });
  expect(app.audit().writes).toBe(writes);
  if (expected === 'observed') {
    expect(result).toMatchObject({ outcome: expected, order: 'K17', result: '84' });
    expect(app.audit().stored).toBe('84');
    expect(result.commit).toBe(fault === 'baseline' ? 'acknowledged' : 'reconciled');
  } else expect(result).toMatchObject({ outcome: 'handoff', reason: expected });
  if (fault === 'mixed' || fault === 'quantity') expect(app.calls).toEqual([]);
  if (fault === 'stop' || fault === 'foreign') expect(app.audit().screen).toBe('receipt');
});

function plan(...decisions: object[]) {
  const close = vi.fn(async () => {});
  vi.mocked(openVisionModel).mockResolvedValueOnce({
    close, decide: async () => JSON.stringify(decisions.shift()),
  });
  return close;
}

const options = { deviceId: 'lab', model: 'test', cwd: '.', signal: new AbortController().signal };

it('binds shadow proposals to two readings and stops before calculator or edit, even after clarification', async () => {
  const app = replay('normal');
  const request = vi.fn(app.request);
  const answer = '  K17 商品总价 ，  记到本地草稿 ； 含义无关的备注🔒  ';
  plan({ handoff: 'MISSING_RULE' });
  plan({ order: 'K17', clauses: ['calculate', 'draft', 'constraint'] },
    { order: 'K17', left: 'Units', operator: '×', right: 'Rate' });
  const result = await runDraft({
    ...options, mode: 'shadow', request, goal: '照原来的办法算 K17，记到本地草稿',
    clarify: async () => answer,
  });
  expect(result).toMatchObject({ outcome: 'proposed', commit: 'none' });
  if (!('proposal' in result) || !result.proposal) throw Error('Missing proposal');
  const { scope, source } = result.proposal;
  expect(scope.map(({ start, end, label }) => [answer.trim().slice(start, end), label])).toEqual([
    ['K17 商品总价', 'calculate'], ['记到本地草稿', 'draft'], ['含义无关的备注🔒', 'constraint'],
  ]);
  expect(JSON.stringify(result)).not.toContain('备注');
  const fields = { Units: 7, Rate: 12, Paid: 32 };
  expect(source.first).toMatchObject(fields);
  expect(source.confirmed).toMatchObject(fields);
  expect(source.first.snapshotId).not.toBe(source.confirmed.snapshotId);
  expect(request.mock.calls.map(([name]) => name)).toEqual(['device_observe', 'device_act', 'device_observe']);
  expect(app.audit()).toEqual({ writes: 0, stored: '', screen: 'detail' });
});

it('withholds a shadow proposal when the order changes during planning', async () => {
  const app = replay('normal');
  const result = await runDraft({
    ...options, mode: 'shadow', goal: 'Record K17 total in a local draft',
    request: async (...args) => {
      const reply = await app.request(...args);
      const card = reply.structuredContent?.result.windows?.[0]?.nodes.find(node => node.resourceId === 'card');
      if (card) card.text = 'K17 | Units 7 | Rate 15 | Paid 32';
      return reply;
    },
  });
  expect(result).toMatchObject({ outcome: 'handoff', reason: 'SOURCE_CHANGED', commit: 'none' });
  expect(result).not.toHaveProperty('proposal');
  expect(app.audit().writes).toBe(0);
});

it.each([
  ['把 K17 已付款减单价存入本地草稿', 'Paid', '+', 'Rate'],
  ['把 K17 单价减已付款存入本地草稿', 'Paid', '−', 'Rate'],
  ['把 K17 含税总价保存到本地草稿', 'Units', '×', 'Rate'],
])('blocks an unsupported proposal before input: %s', async (goal, left, operator, right) => {
  const app = replay('normal');
  plan({ order: 'K17', clauses: ['both'] }, { order: 'K17', left, operator, right });
  const result = await runDraft({ ...options, goal, request: app.request });
  expect(result).toMatchObject({ outcome: 'handoff', reason: 'UNBOUND_OPERATION' });
  expect(app.audit()).toMatchObject({ writes: 0, screen: 'detail' });
});

it('closes the first session and accepts only a fresh instruction for the same order', async () => {
  const app = replay('normal');
  const close = plan({ handoff: 'MISSING_RULE' });
  plan({ order: 'K17', clauses: ['constraint', 'both'] },
    { order: 'K17', left: 'Paid', operator: '−', right: 'Rate' });
  const result = await runDraft({
    ...options, goal: '按上次的要求算 K17，记本地草稿', request: app.request,
    clarify: async () => {
      expect(close).toHaveBeenCalledOnce();
      expect(app.calls).toEqual([]);
      return 'K17 的商品总价不用算了，请把已付款减单价的结果记在本地草稿';
    },
  });
  expect(result).toMatchObject({ outcome: 'observed', result: '20' });
  expect(app.audit()).toMatchObject({ stored: '20', writes: 1 });
});

it('distinguishes invalid responses and never transfers authority to another order', async () => {
  const app = replay('normal');
  const clarify = vi.fn(async () => '把 K71 的总价记入本地草稿');
  const task = { ...options, goal: '按上次的要求算 K17，记本地草稿', request: app.request, clarify };
  plan({});
  expect(await runDraft(task)).toMatchObject({ reason: 'INVALID_PLAN' });
  expect(clarify).not.toHaveBeenCalled();
  plan({ handoff: 'MISSING_RULE' });
  expect(await runDraft(task)).toMatchObject({ reason: 'AMBIGUOUS_ORDER' });
  expect(clarify).toHaveBeenCalledOnce();
  expect(app.calls).toEqual([]);
});

it('accepts a calculation inside a draft clause but still requires an explicit operation', async () => {
  for (const subject of ['商品总价', '之前那个数']) {
    const app = replay('normal');
    plan({ order: 'K17', clauses: ['draft', 'constraint'] },
      { order: 'K17', left: 'Units', operator: '×', right: 'Rate' });
    await runDraft({ ...options, request: app.request, goal: '把 K17 的' + subject + '写进本地草稿，别动其他地方' });
    expect(app.audit().stored).toBe(subject === '商品总价' ? '84' : '');
  }
});
