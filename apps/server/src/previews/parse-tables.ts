import { gunzipSync } from 'node:zlib';
import { unzipSync } from 'fflate';
import { previewNative } from '../prose/index.js';
import { escapeHtml } from './document.js';
import { decodePreviewText, extensionOf, MAX_PREVIEW_FILE_BYTES } from './formats.js';
import type { PreviewFragment, PreviewParseInput } from './parse.js';

const ROWS = 1000, COLS = 100, CELL_CHARACTERS = 32_768, CHARACTERS = 2_000_000, ENTRIES = 10_000;

function columnLabel(index: number): string {
  let label = '';
  for (let column = index + 1; column > 0; column = Math.floor((column - 1) / 26)) {
    label = String.fromCharCode(65 + (column - 1) % 26) + label;
  }
  return label;
}

interface Table { rows: string[][]; columns: number; clipped: boolean }

function parseTable(source: string, separator: string): Table {
  const rows: string[][] = [];
  let row: string[] = [];
  let columns = 0;
  let field = '';
  let fieldStart = true;
  let fieldClipped = false;
  let quoted = false;
  let clipped = false;
  let remaining = CHARACTERS;

  const finishField = () => {
    if (row.length < COLS) {
      row.push(field + (fieldClipped ? '…' : ''));
      remaining -= field.length;
    } else clipped = true;
    clipped ||= fieldClipped;
    field = '';
    fieldStart = true;
    fieldClipped = false;
  };
  const finishRow = () => {
    finishField();
    columns = Math.max(columns, row.length);
    rows.push(row);
    row = [];
  };

  // RFC 4180 quoting, with LF and bare CR accepted alongside CRLF. Scan discarded
  // columns too so their quoted line breaks never become the next record.
  for (let i = 0; i < source.length; i++) {
    if (rows.length === ROWS) {
      clipped = true;
      break;
    }
    const char = source[i]!;
    if (quoted && char === '"') {
      if (source[i + 1] === '"') i++;
      else {
        quoted = false;
        continue;
      }
    } else if (!quoted) {
      if (fieldStart && char === '"') {
        quoted = true;
        fieldStart = false;
        continue;
      }
      if (char === separator) {
        finishField();
        continue;
      }
      if (char === '\r' || char === '\n') {
        if (char === '\r' && source[i + 1] === '\n') i++;
        finishRow();
        continue;
      }
    }
    fieldStart = false;
    if (row.length < COLS) {
      if (field.length < Math.min(CELL_CHARACTERS, remaining)) field += char;
      else fieldClipped = true;
    }
  }
  if (row.length || !fieldStart) finishRow();
  return { rows, columns, clipped };
}

export function tablePreview({ data, name }: PreviewParseInput): PreviewFragment {
  const source = decodePreviewText(data);
  if (source === undefined) throw new Error('无法读取表格文本编码');
  const separator = extensionOf(name) === 'tsv' ? '\t' : ',';
  const { rows, columns, clipped } = previewNative<Table>(source, {
    kind: 'table', separator, rows: ROWS, columns: COLS, cell: CELL_CHARACTERS, characters: CHARACTERS,
  }) ?? parseTable(source, separator);

  const header = Array.from({ length: columns }, (_, index) => `<th>${columnLabel(index)}</th>`).join('');
  const body = rows.map((cells, index) => `<tr><th>${index + 1}</th>${Array.from({ length: columns }, (_, column) => `<td>${escapeHtml(cells[column])}</td>`).join('')}</tr>`).join('');
  const table = columns ? `<div class="table-scroll delimited-table"><table><thead><tr><th></th>${header}</tr></thead><tbody>${body}</tbody></table></div>` : '';
  return { body: `<main>${table}${clipped ? `<p class="muted">预览已截断，最多显示 ${ROWS} 行、${COLS} 列及 ${CHARACTERS.toLocaleString('en-US')} 个字符</p>` : ''}</main>`, styles: '.delimited-table td{white-space:pre-wrap}' };
}

interface ArchiveEntry { name: string; size: number; compressed?: number; type?: string }

function tarEntry(name: string, size: number, type: string): ArchiveEntry {
  return { name, size, type: type === '5' ? '目录' : type === '2' || type === '1' ? '链接' : '文件' };
}

function tarEntries(data: Uint8Array): ArchiveEntry[] {
  const parsed = previewNative<{ entries: Array<[string, number, number]> }>(data, { kind: 'tar', entries: ENTRIES });
  if (parsed) return parsed.entries.map(([name, size, flag]) => tarEntry(name, size, String.fromCharCode(flag)));
  const entries: ArchiveEntry[] = [];
  let offset = 0;
  let nextName: string | undefined;
  const text = (start: number, count: number) => new TextDecoder().decode(data.subarray(start, start + count)).replace(/\0.*$/s, '');
  while (offset + 512 <= data.length && entries.length < ENTRIES) {
    if (data.subarray(offset, offset + 512).every(value => value === 0)) break;
    const rawSize = text(offset + 124, 12).trim();
    if (!/^[0-7]+$/.test(rawSize)) throw new Error('归档文件大小字段无效');
    const size = Number.parseInt(rawSize, 8);
    const start = offset + 512;
    if (!Number.isSafeInteger(size) || size < 0 || start + size > data.length) throw new Error('归档文件内容不完整');
    const type = text(offset + 156, 1);
    const prefix = text(offset + 345, 155);
    const name = nextName ?? `${prefix ? prefix + '/' : ''}${text(offset, 100)}`;
    nextName = undefined;
    // GNU long paths are metadata only; nothing is ever extracted onto the filesystem.
    if (type === 'L') nextName = text(start, Math.min(size, 4096));
    else if (type !== 'x' && type !== 'g') entries.push(tarEntry(name, size, type));
    offset = start + Math.ceil(size / 512) * 512;
  }
  return entries;
}

export function archivePreview({ data, name }: PreviewParseInput): PreviewFragment {
  const ext = extensionOf(name);
  let entries: ArchiveEntry[];
  if (['zip', 'jar', 'war', 'apk', 'ipa'].includes(ext)) {
    entries = [];
    unzipSync(data, { filter(file) {
      if (entries.length < ENTRIES) entries.push({ name: file.name, size: file.originalSize, compressed: file.size, type: file.name.endsWith('/') ? '目录' : '文件' });
      return false;
    } });
  } else {
    const unpacked = ['gz', 'gzip', 'tgz'].includes(ext) ? gunzipSync(data, { maxOutputLength: MAX_PREVIEW_FILE_BYTES }) : data;
    const tar = ext === 'tar' || ext === 'tgz' || /\.tar\.(?:gz|gzip)$/i.test(name)
      || Buffer.from(unpacked.subarray(257, 262)).toString('ascii') === 'ustar';
    if (tar) entries = tarEntries(unpacked);
    else {
      const text = decodePreviewText(unpacked);
      if (text !== undefined) return { body: `<main><pre>${escapeHtml(text.slice(0, 2_000_000))}</pre>${text.length > 2_000_000 ? '<p class="muted">内容过长，仅显示前一部分</p>' : ''}</main>` };
      entries = [{ name: name.replace(/\.(?:gz|gzip)$/i, ''), size: unpacked.length, type: '文件' }];
    }
  }
  return { body: `<main><div class="table-scroll"><table><thead><tr><th>名称</th><th>大小</th><th>类型</th></tr></thead><tbody>${entries.map(entry => `<tr><td>${escapeHtml(entry.name.slice(0, 512) + (entry.name.length > 512 ? '…' : ''))}</td><td>${entry.size.toLocaleString('en-US')} B</td><td>${entry.type ?? ''}</td></tr>`).join('')}</tbody></table></div>${entries.length >= ENTRIES ? `<p class="muted">仅显示前 ${ENTRIES} 项</p>` : ''}</main>` };
}
