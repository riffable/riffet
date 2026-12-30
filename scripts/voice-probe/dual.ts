import { complete, type GatewayEndpoint } from '../../apps/server/src/auxiliary/gateway.js';
import { profileModelEndpoint } from '../../apps/server/src/auxiliary/models.js';
import { bootServer, probeDirs, type ProbeServer } from '../probe-sync-e2e-lib.js';
import type { Feed } from './input.js';
import { crossCheck, progressFeed, selectionIndex, type Ask, type ProgressTiming, type SelectionMode } from './progress.js';

// Only the background worker sees the raw diagnostic details. The foreground may select
// an existing public observation or abstain. All requests are tool-free.
const observations = [
  '第一次检查在下载阶段失败。',
  '第二次检查已经通过。',
  '最近一次检查在编译阶段失败。',
];
const details = ['网络超时', '成功', '找不到依赖包，源文件未改动，前一天的安装清单中移除了该依赖'];

const question = '最近一次检查在哪个阶段失败了？';

function localEndpoint(model: string, port: number): GatewayEndpoint {
  return { protocol: 'chat', model, baseUrl: `http://127.0.0.1:${port}` };
}

function selector(front: GatewayEndpoint, mode: SelectionMode = 'verify'): Ask {
  const ask: Ask = (question, facts, signal) => complete({
    ...front, signal, timeoutMs: 15_000, maxOutputTokens: 16,
    system: '选择能直接回答问题的一条进度。只输出编号数字。没有答案时输出0。',
    content: [...facts.map((text, i) => `${i + 1}. ${text}`), question].join('\n'),
  });
  const verify: Ask = (question, [fact], signal) => complete({
    ...front, signal, timeoutMs: 15_000, maxOutputTokens: 16,
    system: '判断给定事实是否直接回答了问题。必须是同一个对象且明确给出所问信息。只输出数字：能回答输出1，不能或不确定输出0。',
    content: `事实：${fact}\n问题：${question}\n判断：`,
  });
  return crossCheck(ask, verify, mode);
}

/** Run the selector alone on loopback. Include unknowns and vary the position of the answer. */
export async function checkForeground(
  model: string, port: number, signal: AbortSignal, mode: SelectionMode = 'verify',
  dataset: 'development' | 'departures' = 'development',
) {
  const ask = selector(localEndpoint(model, port), mode);
  const checks = [
    [question, 2], ['第一次检查在哪个阶段失败了？', 0],
    ['第二次检查通过了吗？', 1], ['谁负责本次检查？', -1],
    ['最后那次失败发生在哪一步？', 2], ['最早的那次检查失败在哪一环？', 0],
    ['第二轮检查的结果是什么？', 1], ['最后一次检查用了多少秒？', -1],
  ] as const;
  // Keep the held-out questions separate from evaluations used to compare prompts.
  const suites = dataset === 'departures' ? [{
    name: 'departures',
    facts: ['杭州方向的列车计划于 08:15 从 2 号站台发车。', '苏州方向的列车已于 08:05 从 4 号站台发出。', '宁波方向的列车改到 6 号站台候车。'],
    cases: [
      ['杭州方向几点开车？', 0], ['去苏州的车已经开走了吗？', 1],
      ['哪趟车换了候车站台？', 2], ['哪趟车从 2 号站台出发？', 0],
      ['到苏州的票价是多少？', -1], ['杭州这班车什么时候到达终点站？', -1],
    ],
  }] as const : [
    { name: 'checks', facts: observations, cases: checks },
    {
      name: 'shipping',
      facts: ['北区仓库的货已发出。', '南区仓库还在打包。', '西区仓库暂停发货。'],
      cases: [['北区的货发了吗？', 0], ['哪个仓库还在打包？', 1], ['西区什么时候恢复发货？', -1], ['哪个区停止了发货？', 2]],
    },
    {
      name: 'reports',
      facts: ['甲组已经提交了报告。', '丙组的报告被退回修改。', '乙组的报告还在审核。'],
      cases: [['乙组的报告审核完了吗？', 2], ['需要返工的是哪个组？', 1], ['甲组交了什么？', 0], ['丙组的报告有几页？', -1]],
    },
  ] as const;
  const runs = [];
  for (const suite of suites) for (const [id, [prompt, target]] of suite.cases.entries()) {
    for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
      signal.throwIfAborted();
      const facts = order.map(i => suite.facts[i]!);
      const start = performance.now();
      const index = selectionIndex(facts, await ask(prompt, facts, signal)) ?? null;
      signal.throwIfAborted();
      const expected = order.indexOf(target) + 1;
      runs.push({ suite: suite.name, id, order, expected, index, ms: Math.round(performance.now() - start) });
    }
  }
  return {
    model, mode, dataset, correct: runs.filter(r => r.index === r.expected).length,
    wrong: runs.filter(r => r.index && r.index !== r.expected).length,
    answeredCorrectly: runs.filter(r => r.expected && r.index === r.expected).length,
    abstainedCorrectly: runs.filter(r => !r.expected && r.index === 0).length,
    missed: runs.filter(r => r.expected && r.index === 0).length,
    errors: runs.filter(r => r.index === null).length,
    runs,
  };
}

export function dualModelFeed(model: string, foreground: string, timing: ProgressTiming, port?: number): Feed {
  return async (push, signal) => {
    const dirs = await probeDirs('voice-pair');
    let server: ProbeServer | undefined;
    try {
      server = await bootServer(dirs.stateDir);
      const profile = server.services.nativeBackends.catalog.gatewayProfiles('codex').find(p => p.isDefault);
      if (!profile) throw new Error('No default Codex profile');
      const endpoint = (model: string) => profileModelEndpoint({ backendId: 'codex', profileId: profile.id, model }, profile, signal);
      const [worker, front] = await Promise.all([
        endpoint(model),
        port ? localEndpoint(foreground, port) : endpoint(foreground),
      ]);
      signal.throwIfAborted();
      const feed = progressFeed(
        signal => complete({
          ...worker, signal, timeoutMs: 60_000, maxOutputTokens: 160,
          system: '分析三次检查的结果，找出最后一次失败的最可能原因并给出下一步。只说两句简短中文，不用标记格式，不要复述检查阶段。',
          content: JSON.stringify(observations.map((text, i) => ({ text, detail: details[i] }))),
        }),
        selector(front), question, observations, timing,
      );
      await feed(push, signal);
      if (timing.selection === 'answered') timing.correct = timing.selectedIndex === 3;
    } finally {
      try { await server?.close(); } finally { await dirs.remove(); }
    }
  };
}
