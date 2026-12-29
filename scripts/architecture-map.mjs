// The guide owns both the layer inventory and the five client columns.
import { readFileSync } from 'node:fs';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';

const source = new URL('../docs/guide/system-map.md', import.meta.url);
export const guide = unified().use(remarkParse).use(remarkGfm).parse(readFileSync(source, 'utf8'));
const content = node => node.value ?? node.children.map(content).join('');
const layers = [];
const targets = new Map();
export const statuses = { 已有: '●', 部分: '◐', 网页: '↗', 待补: '＋', 未见: '?', 无关: '–' };
let group;
for (const node of guide.children) {
  if (node.type === 'heading' && node.depth === 2) {
    if (!/^\d+ /.test(content(node))) break;
    layers.push({ name: content(node), tables: [] });
    group = undefined;
  } else if (node.type === 'heading' && node.depth === 3) {
    group = content(node);
  } else if (node.type === 'table') {
    const [header, ...rows] = node.children.map(row => row.children.map(content));
    if (rows.some(row => row.length !== header.length)) throw new Error(`Check columns in ${group ?? layers.at(-1).name}`);
    rows.forEach((row, index) => {
      const id = 'module-' + targets.size;
      node.children[index + 1].data = { hProperties: { id } };
      targets.set(row, id);
    });
    layers.at(-1).tables.push({ group, header, rows });
  }
}

export function drawMap(p, c, linked = false) {
  const moduleName = (row, x, y, style) => {
    if (linked) p.add(`<a href="#${targets.get(row)}">`);
    p.text(x, y, row[0], style);
    if (linked) p.add('</a>');
  };
  const width = 1200;
  const inset = 24, gap = 12, grid = width - inset * 2;
  const center = { anchor: 'middle' };
  const flows = {
    1: 'Web 使用 TypeScript    /    Mac、iOS、Android、Windows 共用 Kotlin 客户端核心',
    2: '客户端 → 入口服务器 → 对象所在服务器     ·     每台服务器独立鉴权',
    4: '发送 → 排队 → 驱动     /     驱动 → 日志 → 时间线 → 客户端     /     日志 → 投递回执',
    5: '驱动连接 Agent 与模型     ·     Agent 通过 MCP 调用工具     ·     插件按授权扩展工作台',
    6: '每台服务器独立存储     ·     终端和项目任务由独立进程托管',
  };
  const status = (x, y, value) => {
    if (!statuses[value]) throw new Error(`Unknown platform status: ${value}`);
    p.text(x, y, statuses[value], { ...center, size: 15, weight: 600, fill: value === '已有' ? c.blue : c.fg2 });
  };
  p.titleBlock(width, '分层架构与五端现状', 'SYSTEM MAP');
  let y = 64;
  for (const { name, tables } of layers) {
    const [id, title] = name.split(' ');
    p.text(inset, y + 22, id.padStart(2, '0'), { size: 14, fill: c.blue, weight: 600, mono: true });
    p.text(inset + 31, y + 22, title, { size: 17, weight: 600 });
    if (tables[0].group) {
      Object.keys(statuses).forEach((value, i) => {
        const x = width - inset - (Object.keys(statuses).length - i) * 76 + 12;
        status(x, y + 22, value);
        p.text(x + 14, y + 22, value, { size: 13, fill: c.fg2 });
      });
      y += 36;
      const w = (grid - gap * 2) / 3;
      for (let i = 0; i < tables.length; i += 3) {
        const line = tables.slice(i, i + 3);
        const height = 52 + Math.max(...line.map(t => t.rows.length)) * 25;
        line.forEach(({ group, header, rows }, col) => {
          const x = inset + col * (w + gap);
          const platforms = header.slice(1, -1);
          const column = j => x + 148 + j * (w - 188) / (platforms.length - 1);
          p.rect(x, y, w, height, { fill: c.card, stroke: c.hair, r: 9 });
          p.text(x + 14, y + 25, group, { size: 15, weight: 600 });
          platforms.forEach((label, j) => p.text(column(j), y + 25, label === 'Windows' ? 'Win' : label, { ...center, size: 11.5, fill: c.fg2 }));
          p.path(`M${x + 14} ${y + 37}h${w - 28}`, c.hair);
          rows.forEach((cells, row) => {
            const baseline = y + 57 + row * 25;
            moduleName(cells, x + 14, baseline, { size: 13.5 });
            platforms.forEach((_, j) => status(column(j), baseline, cells[j + 1]));
          });
        });
        y += height + gap;
      }
    } else {
      p.text(width - inset, y + 22, flows[id], { anchor: 'end', size: 13, fill: c.fg2 });
      const { rows } = tables[0];
      const w = (grid + gap) / rows.length - gap;
      y += 34;
      rows.forEach((row, j) => {
        const x = inset + j * (w + gap);
        p.rect(x, y, w, 62, { fill: c.host, r: 8 });
        moduleName(row, x + w / 2, y + 25, { ...center, size: 15, weight: 600 });
        p.text(x + w / 2, y + 46, row[1], { ...center, size: 13, fill: c.fg2 });
      });
      y += 72;
    }
  }
  return p.svg(width, y + 12, 'Riffet 分层架构与五端现状');
}
