import { answer, type Recording } from './input.js';

export interface Sample extends Recording {
  name: string;
  /** Each sample starts directly with the first useful sentence. */
  expected: string[];
}
const final = (at: number, text: string) => ({ at, rows: [answer(text, at, 'final_answer')] });
const first = 'Node.js v22.21.0 返回 3.14。';
const second = '构建通过。';

const finding = '三次构建都在编译阶段失败，';
const cause = '最近一次缺少依赖。';
export const samples: Sample[] = [
  {
    name: 'clauses',
    batches: [final(30, '三次构建'), final(120, finding), final(850, finding + cause), final(1150, finding + cause + '我会继续查另外两次。')],
    completedAt: 1300,
    expected: [finding + cause, '我会继续查另外两次。'],
  },
  {
    name: 'mixed',
    batches: [final(10, 'Node.js v22.'), final(80, first), final(250, first + '构建'), final(470, first + second)],
    completedAt: 600,
    expected: [first, second],
  },
  {
    name: 'measurements',
    batches: [
      final(10, '响应耗时 315 m'),
      final(60, '响应耗时 315 ms，'),
      final(240, '响应耗时 315 ms，内存占用 128 MB。'),
    ],
    completedAt: 300,
    expected: ['响应耗时 315毫秒，内存占用 128兆字节。'],
  },
  {
    name: 'draft',
    batches: [final(10, '这个方案可以……'), final(50, '这个方案可以排除。原因为'), final(160, '这个方案可以排除。证据还不够。')],
    completedAt: 320,
    expected: ['这个方案可以排除。', '证据还不够。'],
  },
  {
    name: 'unphased',
    batches: [{ at: 10, rows: [answer('先看日志。', 1, 'commentary')] }, { at: 50, rows: [answer('没有找到记录。', 2)] }],
    completedAt: 240,
    expected: ['没有找到记录。'],
  },
  {
    name: 'tool',
    batches: [
      { at: 10, rows: [{ ...answer('开始查询', 1, 'commentary'), key: 'progress' }] },
      { at: 35, rows: [{
        key: 'tool', kind: 'tool', turn: 'turn', rev: 1, pos: 2, seq: 2,
        event: { ...answer('', 1).event, type: 'tool_call' },
      }] },
      final(900, '最近一次构建失败。'), final(960, '最近一次构建失败。缺少依赖。'),
    ],
    completedAt: 1100,
    expected: ['最近一次构建失败。', '缺少依赖。'],
  },
];
