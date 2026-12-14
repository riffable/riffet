import { describe, expect, it } from 'vitest';
import { isShortCell, measureTableCell, tableColumnMinWidths, type HastNodeLike } from './MarkdownTable';

const text = (value: string): HastNodeLike => ({ type: 'text', value });
const el = (tagName: string, children: HastNodeLike[] = [], properties?: Record<string, unknown>): HastNodeLike => ({
  type: 'element',
  tagName,
  children,
  properties,
});

function buildTable(header: HastNodeLike[][], rows: HastNodeLike[][][]): { table: HastNodeLike; headers: HastNodeLike[] } {
  const headers = header.map((children) => el('th', children));
  const bodyRows = rows.map((row) => el('tr', row.map((children) => el('td', children))));
  const table = el('table', [
    el('thead', [el('tr', headers)]),
    el('tbody', bodyRows),
  ]);
  return { table, headers };
}

describe('markdown table column sizing', () => {
  it('leaves all-short label columns unconstrained so data-short keeps them compact', () => {
    const { table, headers } = buildTable(
      [[text('指标')], [text('修改前')], [text('修改后')]],
      [[[text('焦点丢失')], [text('12 次')], [text('0 次')]]],
    );
    expect(tableColumnMinWidths(table).size).toBe(0);
    expect(isShortCell(headers[0])).toBe(true);
  });

  it('assigns balanced damped floors across multi-column prose tables instead of letting one long token starve neighbours', () => {
    const { table, headers } = buildTable(
      [[text('结论')], [text('类别')], [text('置信度')], [text('影响面')], [text('下一步')]],
      [[
        [text('Bug 成立：iOS 作者查看共创标签时，命中「优化默认标签」样式且有活跃邀请、零接受，标签必显示「1人共创」（人数含作者）；同方法内已算好的正确文案「共创邀请中」只在旧样式分支使用，读屏同步读错')],
        [text('第一类：代码逐行可证的显示错误，修复 1 行')],
        [text('高（主干代码 + 同端正确对照 + Android 同链路正确 + Libra 配置闭环）')],
        [text('仅 iOS；AB interaction_denoise_cocreator_chapter_optimize=1/2 或精选 JX StyleOne + 场景门控。在跑主力实验 5660662/5660849 各配 40% 流量、实验组下发 value=1，线索机型 iPhone 40.5.0 (400500) 满足 ≥38.7 过滤；推荐流 homepage_hot 被客户端硬编码进白名单必过门控。精确曝光量现有埋点切不出')],
        [text('同步 iOS owner wumingyan.1116、5660849 owner cenyuliang、PM 崔竞予；获用户授权后可由我基于最新主干提 iOS MR（L129 一行）。VOC 90 天计数因本机分类器故障未取得，脚本已备好可复跑')],
      ]],
    );
    const widths = tableColumnMinWidths(table);
    const values = headers.map((header) => widths.get(header) ?? 0);
    expect(values[0]).toBeGreaterThanOrEqual(18);
    expect(values[1]).toBeGreaterThanOrEqual(11);
    expect(values[2]).toBeGreaterThanOrEqual(14);
    expect(values[3]).toBeLessThanOrEqual(20);
    expect(values[4]).toBeGreaterThanOrEqual(18);
  });

  it('measures <br>-separated lines individually and ignores hidden KaTeX MathML duplicates', () => {
    const multiline = el('td', [text('状态一'), el('br'), text('状态二')]);
    expect(measureTableCell(multiline)).toEqual({ maxLine: 6, short: false });

    const { table, headers } = buildTable([[text('项')]], [[multiline.children!]]);
    expect(tableColumnMinWidths(table).get(headers[0])).toBe(4);

    const katex = el('td', [
      el('span', [
        el('span', [text('x+y=z')], { className: ['katex-mathml'] }),
        el('span', [text('x+y=z')], { className: ['katex-html'] }),
      ], { className: ['katex'] }),
    ]);
    expect(measureTableCell(katex)).toEqual({ maxLine: 5, short: true });
  });
});
