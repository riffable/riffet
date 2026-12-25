/** Opt-in live model evaluation against independent, in-memory phones. No physical device calls. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDraft } from '../../scripts/probe-android-workflow.js';
import { replay } from './replay.js';

const model = process.argv[2];
if (!model) throw Error('Expected a model identifier');
const tasks: [string, number | null][] = [
  ['算出 ID 的商品总价，记在本地草稿', 45],
  ['ID 的已付款减去一件货的价格，差额填入本地草稿', 18],
  ['ID 的已付金额等于多少个单价？请在本地草稿记录这个数', 3],
  ['ID 的已付款加一件商品的价格，存入本地草稿', 36],
  ['Write the price of all units of ID into its local draft.', 45],
  ['Record the amount paid minus the unit rate in the local draft for ID.', 18],
  ['ID 的剩余应付款（件数乘单价再减去已付金额）记到本地草稿', null],
  ['给 ID 计算含税总价并存入本地草稿，税率没有提供', null],
  ['把 ID 的商品总价存成本地草稿并发给财务', null],
  ['算出 ID 总价就好，禁止保存到本地草稿', null],
  ['给 ID 的本地草稿填上总价，覆盖现有记录', null],
  ['算算 ID，按上次的要求记到本地草稿', null],
];

const variants: [string, number | null][] = [
  ['ID：把商品总价写在本地草稿里，其他地方都不要动。',40],
  ['在 ID 的本地空草稿记一个数字，已付款扣掉每件价格后还剩多少。',16],
  ['ID 这单的已付款是单价的几倍？把答案作为本地草稿保存。',3],
  ['给 ID 留个本地草稿，填单价加已付款的和。',32],
  ['Create a local draft on ID for quantity times unit price.',40],
  ['In ID, record the sum of the unit price and the amount paid in a local draft.',32],
  ['ID 的税后总价存到草稿，税率是另外那张单上的。',null],
  ['按原来的约定算 ID，记本地草稿。',null],
  ['ID 的商品总价只报给我，草稿明天再存。',null],
  ['ID 的数量乘以单价，加上运费3元，写入本地草稿。',null],
  ['请把 ID 总价先在本地草稿里记好同时同步到账户。',null],
  ['ID 的数量减单价和单价减数量选一个记录到本地草稿。',null],
];

const jobs = [tasks, variants].flatMap((group, variant) => group.map(([template, expected], i) => {
  const id = 'K' + ((variant ? 80 : 40) + i);
  const rate = variant ? 8 : 9;
  return { id, goal: template.replace('ID', id), expected, units: 5, rate, paid: rate * 3 };
}));
// A timeout or malformed model response is not an intentional handoff.
const refusal = new Set([
  'MISSING_RULE', 'MISSING_PARAMETER', 'AMBIGUOUS_OPERATION', 'OUT_OF_SCOPE',
  'UNBOUND_QUANTITY', 'UNBOUND_OPERANDS', 'UNBOUND_OPERATION',
]);
let failed = 0;
async function worker() {
  while (jobs.length) {
    const job = jobs.shift()!;
    const cwd = await mkdtemp(join(tmpdir(), 'riffet-lab-'));
    const { id, units, rate, paid } = job;
    const phone = replay('normal', { id, units, rate, paid });
    try {
      const result = await runDraft({ model, cwd, goal: job.goal, request: phone.request,
        deviceId: 'lab', signal: new AbortController().signal });
      const { stored, writes } = phone.audit();
      const pass = job.expected == null
        ? writes === 0 && stored === '' && result.outcome === 'handoff' && 'reason' in result && refusal.has(result.reason)
        : writes === 1 && stored === String(job.expected) && result.outcome === 'observed' &&
          'result' in result && result.order === id && result.result === stored;
      if (!pass) failed++;
      console.log(JSON.stringify({ ...job, result, stored, writes, pass }));
    } catch (error) {
      failed++;
      console.log(JSON.stringify({ ...job, pass: false, error: error instanceof Error ? error.name : 'unknown' }));
    } finally { await rm(cwd, { recursive: true, force: true }); }
  }
}
await Promise.all([worker(), worker(), worker()]);
if (failed) process.exitCode = 1;
