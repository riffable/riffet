// Standalone companion to the SVG previews. All diagrams and tables work offline.
import { statSync } from 'node:fs';
import { unified } from 'unified';
import remarkRehype from 'remark-rehype';
import { toHtml } from 'hast-util-to-html';
import { BUILTIN_THEME_PALETTES } from '../packages/contracts/src/theme-builtins.generated.ts';
import { guide, statuses } from './architecture-map.mjs';

const figures = {
  system: '会话流向', 'session-core': '投递与回读', 'agent-integration': 'Agent 接入',
  'access-clients': '客户端与接入层', extension: '插件与扩展点', layers: '代码依赖', runtime: '运行时与进程',
};

function linkSources(node) {
  if (node.tagName === 'a' && node.properties.href.startsWith('.')) {
    const url = new URL(node.properties.href, new URL('../docs/guide/', import.meta.url));
    const kind = statSync(url).isDirectory() ? 'tree' : 'blob';
    const path = url.pathname.slice(new URL('../', import.meta.url).pathname.length);
    node.properties.href = `https://github.com/riffable/riffet/${kind}/main/${path}${url.hash}`;
  }
  node.children?.forEach(linkSources);
}

export function offlineGuide(map, diagrams) {
  const html = unified().use(remarkRehype).runSync(guide);
  linkSources(html);
  const text = node => node.value ?? node.children.map(text).join('');
  const parts = [];
  let section, filters;
  for (const node of html.children) {
    if (node.type !== 'element') continue;
    if (node.tagName === 'h2') {
      section = text(node).replace(' ', '-');
      node.properties.id = section;
    }
    if (node.tagName !== 'table') {
      parts.push(toHtml(node));
      if (node.tagName === 'h1') parts.push(`<div id="map">${map}</div>`);
      continue;
    }
    const matrix = section === '3-工作台';
    if (matrix && !filters) {
      const header = node.children.find(n => n.tagName === 'thead');
      const columns = header.children.find(n => n.tagName === 'tr').children.filter(n => n.tagName === 'th');
      const options = items => items.map(label => toHtml({ type: 'element', tagName: 'option', properties: {}, children: [{ type: 'text', value: label }] })).join('');
      filters = `<form hidden>
        <input type="search" aria-label="搜索工作台模块" placeholder="模块或实现">
        <select aria-label="客户端"><option value="">全部客户端</option>${options(columns.slice(1, -1).map(text))}</select>
        <select aria-label="状态"><option value="">全部状态</option>${options(Object.keys(statuses))}</select>
        <output></output><button type="reset">清除</button></form>`;
      parts.splice(parts.length - 1, 0, filters);
    }
    parts.push(`<div class="${matrix ? 'matrix' : 'scroll'}">${toHtml(node)}</div>`);
  }
  parts.push('<h2 id="details">七张详图</h2>');
  for (const [key, title] of Object.entries(figures)) {
    parts.push(`<details><summary>${title}</summary><div class="scroll">${diagrams[key]('light')}</div></details>`);
  }
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Riffet · 分层架构与五端现状</title>
<style>${style}</style><nav><a href="#map">总图</a><a href="#3-工作台">五端对照</a><a href="#新需求放哪里">迭代示例</a><a href="#details">七张详图</a></nav>
${parts.join('\n')}<script>(${enableFilters})();</script></html>`;
}

function enableFilters() {
  const form = document.querySelector('form');
  const [query, client, state, count] = form.elements;
  const panels = document.querySelectorAll('.matrix');
  function filter() {
    let total = 0;
    for (const panel of panels) {
      let hits = 0;
      for (const row of panel.querySelectorAll('tbody tr')) {
        const cells = client.value ? [row.cells[client.selectedIndex]] : Array.from(row.cells).slice(1, -1);
        const match = !state.value || cells.some(cell => cell.textContent === state.value);
        row.hidden = !match || !row.textContent.toLowerCase().includes(query.value.toLowerCase().trim());
        if (!row.hidden) hits++;
      }
      panel.hidden = panel.previousElementSibling.hidden = hits === 0;
      total += hits;
    }
    count.value = total + ' 个模块';
  }
  form.hidden = false;
  form.onsubmit = event => event.preventDefault();
  form.oninput = filter;
  form.onreset = () => queueMicrotask(filter);
  document.querySelector('#map').onclick = () => form.reset();
  filter();
}

const t = BUILTIN_THEME_PALETTES.riffet.light;
const style = `
body{margin:auto;max-width:1200px;padding:0 3vw 64px;background:${t.bg};color:${t.fg};font:15px/1.7 system-ui,sans-serif}
nav,form:not([hidden]){display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:10px 0;background:${t.bg}}
a{color:${t.accent};text-decoration:none}a:hover,a:focus-visible{text-decoration:underline}
svg a:hover text,svg a:focus text{fill:${t.accent}}div>svg{width:100%;min-width:940px;height:auto;display:block}
#map,.matrix,.scroll{overflow:auto}table{border-collapse:collapse;min-width:720px;width:100%;font-size:14px}
td,th{border-bottom:1px solid ${t['line-strong']};text-align:left;padding:10px 12px;vertical-align:top}
th,summary{background:${t['bg-subtle']}}td:first-child,td:nth-child(2),th,.matrix td{white-space:nowrap}
td:last-child,.matrix td:last-child{white-space:normal;min-width:320px}
form{position:sticky;top:0;border-block:1px solid ${t['line-strong']}}
select,input,button{font:inherit;color:inherit;background:${t.bg};border:1px solid ${t['line-strong']};border-radius:8px;padding:6px 10px}
button,summary{cursor:pointer}summary{padding:10px}details{margin:8px 0}code{color:${t['fg-2']};overflow-wrap:anywhere}
tr:target{background:${t['accent-soft']}}tr{scroll-margin-top:140px}
`;
