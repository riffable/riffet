import { BROWSER_PLUGIN_BUDGET as budget } from '@contracts';
import type { PluginHost } from '@riffet/plugin-api';
import type { Locator } from 'playwright-core';
import { agentUrl } from './library.js';

export const formats = ['table', 'list', 'links', 'form', 'article'] as const;

export async function readArticle(target: Locator, scoped: boolean, signal?: AbortSignal) {
  const article = await target.evaluate((element, scoped) => {
    const root = scoped ? element : element.querySelector('article') ?? element.querySelector('main, [role="main"]') ?? document.body;
    if (!root) return { text: '', links: [] };
    const links: string[] = [];
    // Keep inline links in paragraphs and list items. Skip the chrome around the selected article.
    const markdown = {
      render(node: Node): string {
        if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? '').replace(/\s+/g, ' ');
        if (!(node instanceof HTMLElement) || node.matches('script,style,noscript,nav,aside,footer,template,iframe,[hidden],[aria-hidden="true"],header[role="banner"]')) return '';
        if (node.tagName === 'PRE') return '\n```\n' + node.innerText + '\n```\n';
        if (node.tagName === 'BR') return '\n';
        const body = Array.from(node.childNodes, child => this.render(child)).join('');
        if (node instanceof HTMLAnchorElement && /^https?:/.test(node.href)) return `[${body.trim()}](\u0000${links.push(node.href) - 1}\u0000)`;
        if (/^H[1-6]$/.test(node.tagName)) return '\n' + '#'.repeat(Number(node.tagName[1])) + ' ' + body.trim() + '\n';
        if (node.tagName === 'LI') return '\n- ' + body.trim() + '\n';
        if (node.tagName === 'BLOCKQUOTE') return '\n> ' + body.trim() + '\n';
        if (node.matches('td,th')) return body.trim() + ' | ';
        if (node.matches('p,tr,div,section,article')) return '\n' + body.trim() + '\n';
        return body;
      },
    };
    return { text: markdown.render(root).replace(/\n{3,}/g, '\n\n').trim(), links };
  }, scoped, { timeout: 10_000, signal });
  return article.text.replace(/\u0000(\d+)\u0000/g, (_, index) => agentUrl(article.links[Number(index)] ?? ''));
}

interface Extraction {
  format?: unknown;
  columns?: unknown;
  query?: string;
  offset: number;
  limit: number;
}

export async function extract(target: Locator, options: Extraction, error: PluginHost['error'], signal?: AbortSignal) {
  const { format = 'table', columns, offset, limit, query } = options;
  if (!formats.some(value => value === format)) throw error('INVALID_ARGUMENT', 'Invalid extraction format');
  if (columns !== undefined && (format !== 'table' || !Array.isArray(columns) || !columns.length || columns.length > budget.snapshotRows || columns.some(name => typeof name !== 'string' || !name || name.length > 500))) {
    throw error('INVALID_ARGUMENT', 'columns must be an array of table heading names');
  }
  // Only fixed readers run inside the page. Never transfer field values, raw HTML or an unbounded set of rows.
  const result = await target.evaluate((root, { format, columns, offset, limit, query, maxChars, maxColumns }) => {
    const read = {
      text(el: Element) {
        return ((el as HTMLElement).innerText ?? el.textContent ?? '').trim().replace(/\s+/g, ' ');
      },
      links(el: Element) {
        return Array.from(el.querySelectorAll<HTMLAnchorElement>('a[href]'), a => a.href).filter(href => /^https?:/.test(href));
      },
      all(selector: string) {
        return root.matches(selector) ? [root] : root.querySelectorAll(selector);
      },
    };
    const rows: Record<string, unknown>[] = [];
    let matched = 0;
    let chars = 0;
    let hasMore = false;
    const output = {
      add(row: Record<string, unknown>): boolean {
        const json = JSON.stringify(row);
        if (query && !json.toLowerCase().includes(query)) return true;
        if (matched++ < offset) return true;
        if (rows.length >= limit || chars + json.length > maxChars) {
          hasMore = true;
          return false;
        }
        chars += json.length;
        rows.push(row);
        return true;
      },
    };
    let headings: string[] | undefined;
    if (format === 'table') {
      const selector = 'table,[role="table"],[role="grid"]';
      const table = root.matches(selector) ? root : root.querySelector(selector);
      if (!table) return { problem: 'No table found in the requested scope' };
      const cellSelector = 'td,th,[role="cell"],[role="gridcell"],[role="columnheader"],[role="rowheader"]';
      // Expand merged cells before selecting columns, so row headers cannot shift a later value into the wrong field.
      const spans = new Map<number, { until: number; cell: Element }>();
      let rowIndex = 0;
      let group: Element | null = null;
      for (const tr of table.querySelectorAll('tr,[role="row"]')) {
        if (tr.closest(selector) !== table) continue;
        if (tr.parentElement !== group) {
          group = tr.parentElement;
          spans.clear();
        }
        rowIndex++;
        const cells: Element[] = [];
        for (const [column, span] of spans) {
          cells[column] = span.cell;
          if (rowIndex >= span.until) spans.delete(column);
        }
        let column = 0;
        for (const cell of tr.querySelectorAll(cellSelector)) {
          if (cell.closest('tr,[role="row"]') !== tr) continue;
          const width = Number(cell.getAttribute('colspan') ?? cell.getAttribute('aria-colspan') ?? 1);
          const height = Number(cell.getAttribute('rowspan') ?? cell.getAttribute('aria-rowspan') ?? 1);
          while (cells[column]) column++;
          if (!Number.isSafeInteger(width) || width <= 0 || column + width > maxColumns) return { problem: 'Invalid or excessive table width' };
          for (let i = 0; i < width; i++, column++) {
            cells[column] = cell;
            if (height > 1 || height === 0) spans.set(column, { cell, until: height ? rowIndex + height - 1 : Infinity });
          }
        }
        if (!cells.length) continue;
        const header = !!tr.closest('thead') || !headings && cells.every(cell => cell.matches('th:not([scope=row]),[role="columnheader"]'));
        if (!headings || header) {
          const names = new Set<string>();
          headings = Array.from(cells, (cell, i) => {
            const title = header && cell && read.text(cell) || `column${i + 1}`;
            let name = title;
            let n = 2;
            while (names.has(name)) name = `${title} (${n++})`;
            names.add(name);
            return name;
          });
          chars = JSON.stringify(headings).length;
          if (chars > maxChars) return { problem: 'Table headers exceed the extraction budget' };
          if (header) continue;
        }
        if (columns?.some(name => !headings!.includes(name))) return { problem: 'Unknown heading. Read the table without columns first.' };
        const row: Record<string, unknown> = Object.create(null);
        for (const [i, name] of headings.entries()) {
          if (columns && !columns.includes(name)) continue;
          const cell = cells[i];
          if (!cell) { row[name] = null; continue; }
          const links = read.links(cell);
          const text = read.text(cell);
          row[name] = links.length ? { text, links } : text;
        }
        if (!output.add(row)) break;
      }
    } else if (format === 'links') {
      for (const anchor of read.all('a[href]')) {
        const href = (anchor as HTMLAnchorElement).href;
        if (/^https?:/.test(href) && !output.add({ text: read.text(anchor), href })) break;
      }
    } else if (format === 'form') {
      const form = root.matches('form,[role="form"]') ? root : root.querySelector('form,[role="form"]');
      const fields = 'input:not([type="hidden"]),textarea,select,button';
      for (const field of form ? form.querySelectorAll(fields) : read.all(fields)) {
        const control = field as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement;
        const label = field.getAttribute('aria-label') ?? Array.from(control.labels ?? [], read.text).join(' ');
        if (!output.add({ label: label || (field.tagName === 'BUTTON' ? read.text(field) : ''), name: control.name, type: control.type, disabled: control.disabled, required: control.hasAttribute('required') })) break;
      }
    } else {
      const article = root.matches('article,main,[role="main"]') ? root : root.querySelector('article') ?? root.querySelector('main,[role="main"]') ?? root;
      const items = format === 'list' ? read.all('li,[role="listitem"]') : article.querySelectorAll('h1,h2,h3,h4,h5,h6,p,pre,blockquote,li');
      for (const item of items) {
        if (!output.add({ tag: item.localName, text: read.text(item), links: read.links(item) })) break;
      }
    }
    if (hasMore && !rows.length) return { problem: 'Row exceeds the extraction budget. Request fewer columns or a narrower scope.' };
    return { rows, headings, hasMore };
  }, { format, columns: columns as string[] | undefined, offset, limit, query, maxChars: budget.snapshotChars, maxColumns: budget.snapshotRows }, { timeout: 10_000, signal });
  if (result.problem) throw error('INVALID_ARGUMENT', result.problem);
  const rows = result.rows ?? [];
  for (const row of rows) {
    if (format === 'links' && typeof row.href === 'string') row.href = agentUrl(row.href);
    const cells = format === 'table' ? Object.values(row) : [row];
    for (const cell of cells) {
      if (cell && typeof cell === 'object' && 'links' in cell && Array.isArray(cell.links)) cell.links = cell.links.map(agentUrl);
    }
  }
  return { format, ...(result.headings ? { columns: columns ?? result.headings } : {}), rows, hasMore: !!result.hasMore, ...(result.hasMore ? { nextOffset: offset + rows.length } : {}) };
}
