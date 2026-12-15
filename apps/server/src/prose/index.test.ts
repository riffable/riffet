import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CODE_THEME_ROLES } from '../../../../packages/contracts/src/code-theme.js';
import {
  INLINE_STYLE,
  PROSE_FLAGS,
  syntaxRoleName,
  type DisplayBlock,
  type InlineRun,
} from '../../../../packages/timeline/src/prose/index.js';
import {
  excerptNative,
  highlightCodeNative,
  mathLayoutNative,
  nativeProseAvailable,
  parseProse,
  proseBinaryInfo,
  proseBuildHash,
  sliceSelectionNative,
  visibleTextNative,
} from './index.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const proseBinDir = join(repoRoot, 'bin/prose');
const wasmPath = join(proseBinDir, 'riffet_prose.wasm');
const tag = `${process.platform}-${process.arch}`;
const musl = process.platform === 'linux'
  && existsSync(join(proseBinDir, `riffet-prose-${tag}-musl.node`))
  && !(process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime;
const addonPath = join(proseBinDir, `riffet-prose-${tag}${musl ? '-musl' : ''}.node`);

interface RawNativeAddon {
  buildHash: string;
  parse(markdown: string, flags?: number): Buffer;
  highlight(lang: string, code: string): Buffer;
  mathLayout(tex: string, display?: boolean): Buffer;
  visibleText(markdown: string): string;
  excerpt(markdown: string, maxVisible?: number, maxRaw?: number): string;
  sliceSelection(markdown: string, startUtf16: number, endUtf16: number): string;
}

interface WasmProseExports {
  memory: WebAssembly.Memory;
  riffet_prose_alloc(len: number): number;
  riffet_prose_dealloc(ptr: number, len: number): void;
  riffet_prose_build_hash(): number;
  riffet_prose_build_hash_len(): number;
  riffet_prose_wasm_result_ptr(): number;
  riffet_prose_wasm_result_len(): number;
  riffet_prose_wasm_parse(ptr: number, len: number, flags: number): number;
  riffet_prose_wasm_highlight(langPtr: number, langLen: number, codePtr: number, codeLen: number): number;
  riffet_prose_wasm_math_layout(texPtr: number, texLen: number, displayMode: number): number;
  riffet_prose_wasm_visible_text(ptr: number, len: number): number;
  riffet_prose_wasm_excerpt(ptr: number, len: number, maxVis: number, maxRaw: number): number;
  riffet_prose_wasm_slice_selection(ptr: number, len: number, start: number, end: number): number;
}

function loadWasmProse() {
  const bytes = readFileSync(wasmPath);
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes));
  const exports = instance.exports as unknown as WasmProseExports;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8');

  const withUtf8 = <T>(text: string, fn: (ptr: number, len: number) => T): T => {
    const encoded = encoder.encode(text);
    const len = encoded.byteLength;
    const ptr = exports.riffet_prose_alloc(len);
    try {
      if (len > 0) new Uint8Array(exports.memory.buffer, ptr, len).set(encoded);
      return fn(ptr, len);
    } finally {
      exports.riffet_prose_dealloc(ptr, len);
    }
  };

  const readLastResult = (len: number): Uint8Array => {
    const ptr = exports.riffet_prose_wasm_result_ptr();
    const reportedLen = exports.riffet_prose_wasm_result_len();
    expect(reportedLen).toBe(len);
    return new Uint8Array(exports.memory.buffer.slice(ptr, ptr + len));
  };

  return {
    buildHash(): string {
      const ptr = exports.riffet_prose_build_hash();
      const len = exports.riffet_prose_build_hash_len();
      return decoder.decode(new Uint8Array(exports.memory.buffer, ptr, len));
    },
    parse(md: string, flags: number): Uint8Array {
      return withUtf8(md, (ptr, len) => readLastResult(exports.riffet_prose_wasm_parse(ptr, len, flags >>> 0)));
    },
    highlight(lang: string, code: string): Uint8Array {
      return withUtf8(lang, (lPtr, lLen) =>
        withUtf8(code, (cPtr, cLen) => readLastResult(exports.riffet_prose_wasm_highlight(lPtr, lLen, cPtr, cLen))),
      );
    },
    mathLayout(tex: string, display: boolean): Uint8Array {
      return withUtf8(tex, (ptr, len) => readLastResult(exports.riffet_prose_wasm_math_layout(ptr, len, display ? 1 : 0)));
    },
    visibleText(md: string): Uint8Array {
      return withUtf8(md, (ptr, len) => readLastResult(exports.riffet_prose_wasm_visible_text(ptr, len)));
    },
    excerpt(md: string, maxVis: number, maxRaw: number): Uint8Array {
      return withUtf8(md, (ptr, len) => readLastResult(exports.riffet_prose_wasm_excerpt(ptr, len, maxVis >>> 0, maxRaw >>> 0)));
    },
    sliceSelection(md: string, start: number, end: number): Uint8Array {
      return withUtf8(md, (ptr, len) => readLastResult(exports.riffet_prose_wasm_slice_selection(ptr, len, start >>> 0, end >>> 0)));
    },
  };
}

function collectBlockKinds(blocks: readonly DisplayBlock[], out = new Set<DisplayBlock['kind']>()): Set<DisplayBlock['kind']> {
  for (const block of blocks) {
    out.add(block.kind);
    if (block.kind === 'callout' || block.kind === 'details') collectBlockKinds(block.blocks, out);
    else if (block.kind === 'tabs') for (const tab of block.tabs) collectBlockKinds(tab.blocks, out);
  }
  return out;
}

function collectInlineRuns(blocks: readonly DisplayBlock[], out: InlineRun[] = []): InlineRun[] {
  for (const block of blocks) {
    if (block.kind === 'prose' || block.kind === 'heading' || block.kind === 'quoteChip') out.push(...block.runs);
    else if (block.kind === 'table') for (const row of block.rows) for (const cell of row) out.push(...cell.runs);
    else if (block.kind === 'callout') collectInlineRuns(block.blocks, out);
    else if (block.kind === 'details') { out.push(...block.summary); collectInlineRuns(block.blocks, out); }
    else if (block.kind === 'tabs') for (const tab of block.tabs) collectInlineRuns(tab.blocks, out);
    else if (block.kind === 'steps') for (const item of block.items) out.push(...item.detail);
    else if (block.kind === 'footnoteSection') for (const item of block.items) out.push(...item.runs);
  }
  return out;
}

const COMPREHENSIVE_MARKDOWN = [
  '> Quoted prompt line 1',
  '> Quoted prompt line 2',
  '',
  '# Architecture Overview',
  '',
  '这是**负担。**后面，保留 foo_bar_baz 下划线，约 ~1.18 GiB 到 ~2.4 GiB 而非 ~~旧方案~~。',
  '预算 $5 到 $10 之间，但 $x^2 + 1$ 是行内公式，访问 https://example.com/docs_(v1). 以及参考[[^cite:c1|RFC 9110|https://httpwg.org/specs/rfc9110.html]]和脚注[^1]。',
  '',
  '- List item with aligned fence',
  '```ts',
  'export const answer: number = 42;',
  '```',
  '- Next item',
  '',
  '```12:40:apps/server/src/app.ts',
  'export function createApp() {',
  '  return true;',
  '}',
  '```',
  '',
  '```diff',
  '--- a/src/config.ts',
  '+++ b/src/config.ts',
  '@@ -10,3 +10,3 @@',
  ' const host = "127.0.0.1";',
  '-const port = 3000;',
  '+const port = 8080;',
  '```',
  '',
  '| ID | Description |',
  '| -: | :--- |',
  '| 1 | A deliberately long descriptive explanation of damped column width allocation in SmartTable layout |',
  '| 2 | Another substantial technical description to keep the wide column well above the short threshold |',
  '',
  '$$',
  '\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}',
  '$$',
  '',
  '```mermaid',
  'graph LR',
  '  A[Markdown] --> B[RPRS]',
  '```',
  '',
  '![Architecture Diagram](https://example.com/arch.png "System")',
  '',
  '> [!WARNING]',
  '> Watch out for non-monotonic offsets.',
  '',
  ':::callout[tip] Fast Path',
  'Use the native addon when available.',
  ':::',
  '',
  ':::details[Expanded Details] open',
  'Inside details body with `inline_code`.',
  ':::',
  '',
  ':::tabs',
  ':::tab[Rust]',
  '```rust',
  'fn main() {}',
  '```',
  ':::tab[TypeScript]',
  '```ts',
  'export const ok = true;',
  '```',
  ':::',
  '',
  '```riffet:metrics',
  'title: Latency',
  'P50 | 12ms | -8% | success',
  'Errors: 0',
  '```',
  '',
  '```riffet:steps',
  '[done] Build :: run `cargo check`',
  '[active] Verify :: run parity suite',
  '[pending] Ship :: publish artifacts',
  '```',
  '',
  'visualize{"path":"charts/perf.html","title":"Latency Chart","mode":"wide"}',
  '',
  '---',
  '',
  '[^1]: Canonical wire decoder reference.',
].join('\n');

describe('server native riffet-prose integration', () => {
  it('loads the real native addon with a valid 64-hex build hash and non-stale binary info', () => {
    expect(existsSync(addonPath)).toBe(true);
    expect(nativeProseAvailable).toBe(true);
    expect(proseBuildHash).toMatch(/^[0-9a-f]{64}$/);

    const info = proseBinaryInfo();
    expect(info).toMatchObject({
      nativeAvailable: true,
      addonInstalled: true,
      stale: false,
      buildHash: proseBuildHash,
    });
    if (info.metaSourceHash) {
      expect(info.metaSourceHash).toBe(proseBuildHash);
    }
  });

  it('decodes all 17 DisplayBlock kinds and verifies canonical Markdown & rich-directive semantics', () => {
    const flags = PROSE_FLAGS.DEFAULT | PROSE_FLAGS.USER_QUOTE_CHIP;
    const doc = parseProse(COMPREHENSIVE_MARKDOWN, flags);
    expect(doc).toBeDefined();

    const kinds = collectBlockKinds(doc!.blocks);
    const all17Kinds: ReadonlyArray<DisplayBlock['kind']> = [
      'prose',
      'heading',
      'code',
      'diff',
      'table',
      'mathBlock',
      'diagram',
      'image',
      'callout',
      'details',
      'tabs',
      'metrics',
      'steps',
      'artifact',
      'quoteChip',
      'rule',
      'footnoteSection',
    ];
    for (const kind of all17Kinds) {
      expect(kinds.has(kind), `expected DisplayBlock kind "${kind}"`).toBe(true);
    }
    expect(kinds.size).toBe(17);

    // QuoteChip from leading user blockquote
    const quoteChip = doc!.blocks.find(block => block.kind === 'quoteChip');
    expect(quoteChip).toMatchObject({ kind: 'quoteChip', fullText: 'Quoted prompt line 1\nQuoted prompt line 2' });

    // Heading entry and slug
    expect(doc!.headings).toEqual([
      expect.objectContaining({ level: 1, title: 'Architecture Overview', slug: 'architecture-overview' }),
    ]);

    const runs = collectInlineRuns(doc!.blocks);

    // CJK emphasis (`**负担。**`) and relaxed underscore (`foo_bar_baz`)
    const cjkBold = runs.find(run => run.kind === 'text' && run.text.includes('负担。'));
    expect(cjkBold).toBeDefined();
    expect(cjkBold!.style & INLINE_STYLE.STRONG).not.toBe(0);
    const relaxedUnderscore = runs.find(run => run.kind === 'text' && run.text.includes('foo_bar_baz'));
    expect(relaxedUnderscore).toBeDefined();
    expect(relaxedUnderscore!.style & INLINE_STYLE.EMPHASIS).toBe(0);

    // Single tilde protection (`~1.18 GiB`, `~2.4 GiB`) vs GFM strikethrough (`~~旧方案~~`)
    const approxRun = runs.find(run => run.kind === 'text' && run.text.includes('~1.18 GiB') && run.text.includes('~2.4 GiB'));
    expect(approxRun).toBeDefined();
    expect(approxRun!.style & INLINE_STYLE.STRIKETHROUGH).toBe(0);
    const strikeRun = runs.find(run => run.kind === 'text' && run.text.includes('旧方案'));
    expect(strikeRun).toBeDefined();
    expect(strikeRun!.style & INLINE_STYLE.STRIKETHROUGH).not.toBe(0);

    // Currency `$5`/`$10` preserved as text while `$x^2 + 1$` becomes inline math
    const currencyRun = runs.find(run => run.kind === 'text' && run.text.includes('$5') && run.text.includes('$10'));
    expect(currencyRun).toBeDefined();
    const inlineMath = runs.find(run => run.kind === 'mathInline' && run.tex === 'x^2 + 1');
    expect(inlineMath).toBeDefined();
    expect(inlineMath!.kind === 'mathInline' && inlineMath!.scene?.supported).toBe(true);

    // Bare URL autolink without swallowing trailing period
    const bareUrl = runs.find(run => run.kind === 'link' && run.href === 'https://example.com/docs_(v1)');
    expect(bareUrl).toMatchObject({ kind: 'link', linkKind: 'web', href: 'https://example.com/docs_(v1)' });

    // Citation zero visible width + non-copyable style
    const citation = runs.find(run => run.kind === 'citation');
    expect(citation).toMatchObject({
      kind: 'citation',
      id: 'c1',
      label: 'RFC 9110',
      url: 'https://httpwg.org/specs/rfc9110.html',
    });
    expect(citation!.style & INLINE_STYLE.NON_COPYABLE).not.toBe(0);
    expect(citation!.visUtf16Start).toBe(citation!.visUtf16End);
    expect(doc!.visibleText).not.toContain('RFC 9110');

    // alignListFences keeps flush-left code fence inside the list item
    const alignedCode = doc!.blocks.find(block => block.kind === 'code' && block.code.includes('answer: number = 42'));
    expect(alignedCode).toBeDefined();
    expect(alignedCode!.listDepth).toBeGreaterThanOrEqual(1);

    // Cursor `12:40:path` citation fence
    const cursorCite = doc!.blocks.find(block => block.kind === 'code' && block.citePath === 'apps/server/src/app.ts');
    expect(cursorCite).toMatchObject({
      kind: 'code',
      citePath: 'apps/server/src/app.ts',
      citeStart: 12,
      citeEnd: 40,
    });

    // CodeDiff with word-level spans
    const diff = doc!.blocks.find(block => block.kind === 'diff');
    expect(diff).toMatchObject({ kind: 'diff', added: 1, removed: 1 });
    if (diff?.kind === 'diff') {
      const delLine = diff.lines.find(line => line.kind === 'delete');
      const addLine = diff.lines.find(line => line.kind === 'add');
      expect(delLine?.wordSpans.length).toBeGreaterThan(0);
      expect(addLine?.wordSpans.length).toBeGreaterThan(0);
    }

    // SmartTable damped column widths
    const table = doc!.blocks.find(block => block.kind === 'table');
    expect(table).toBeDefined();
    if (table?.kind === 'table') {
      expect(table.columns).toHaveLength(2);
      expect(table.columns[0]).toMatchObject({ align: 'right', isShort: true, minEmX10: 0 });
      expect(table.columns[1]!.align).toBe('left');
      expect(table.columns[1]!.isShort).toBe(false);
      expect(table.columns[1]!.minEmX10).toBeGreaterThanOrEqual(100);
    }

    // GFM Alerts + :::callout directives
    const callouts = doc!.blocks.filter(block => block.kind === 'callout');
    expect(callouts.some(block => block.tone === 'warning')).toBe(true);
    expect(callouts.some(block => block.tone === 'tip' && block.title === 'Fast Path')).toBe(true);

    // Details, Tabs, Metrics, Steps, Artifact, Footnotes
    const details = doc!.blocks.find(block => block.kind === 'details');
    expect(details).toMatchObject({ kind: 'details', openDefault: true });
    const tabs = doc!.blocks.find(block => block.kind === 'tabs');
    expect(tabs?.kind === 'tabs' ? tabs.tabs.map(tab => tab.label) : []).toEqual(['Rust', 'TypeScript']);
    const metrics = doc!.blocks.find(block => block.kind === 'metrics');
    expect(metrics).toMatchObject({
      kind: 'metrics',
      title: 'Latency',
      items: [
        { label: 'P50', value: '12ms', delta: '-8%', tone: 'success' },
        { label: 'Errors', value: '0', delta: '', tone: 'neutral' },
      ],
    });
    const steps = doc!.blocks.find(block => block.kind === 'steps');
    expect(steps?.kind === 'steps' ? steps.items.map(item => [item.status, item.title]) : []).toEqual([
      ['done', 'Build'],
      ['active', 'Verify'],
      ['pending', 'Ship'],
    ]);
    const artifact = doc!.blocks.find(block => block.kind === 'artifact');
    expect(artifact).toMatchObject({
      kind: 'artifact',
      path: 'charts/perf.html',
      title: 'Latency Chart',
      wide: true,
    });
    expect(doc!.footnotes).toEqual([
      expect.objectContaining({ index: 1, label: '1' }),
    ]);
  });

  it('highlights all 14 semantic syntax roles with strict UTF-8 byte-length conservation', () => {
    const samples: Array<{ lang: string; code: string }> = [
      {
        lang: 'typescript',
        code: [
          '// 中文注释 & comment',
          'import { readFile } from "node:fs";',
          '@sealed',
          'export class DemoService {',
          '  readonly count: number = 42;',
          '  private readonly enabled = true;',
          '  run(input: string): string {',
          '    return `hello\\n${this.count}:${input}`;',
          '  }',
          '}',
        ].join('\n'),
      },
      {
        lang: 'rust',
        code: [
          '#[derive(Debug)]',
          'use std::collections::HashMap;',
          'const MAX_ITEMS: usize = 16;',
          'pub fn build(map: &HashMap<String, i32>) -> usize {',
          '    println!("行\\t{}", map.len());',
          '    MAX_ITEMS',
          '}',
        ].join('\n'),
      },
      {
        lang: 'html',
        code: '<!-- note --><div data-id="panel" class="card">内容</div>',
      },
      {
        lang: 'markdown',
        code: '# Section Heading\n- item with [ref](https://example.com)',
      },
    ];

    const seenRoles = new Set<string>();
    for (const sample of samples) {
      const highlighted = highlightCodeNative(sample.lang, sample.code);
      expect(highlighted).toBeDefined();
      const rawLines = sample.code.split('\n');
      expect(highlighted!.lines).toHaveLength(rawLines.length);
      for (let i = 0; i < rawLines.length; i++) {
        const lineBytes = Buffer.byteLength(rawLines[i]!, 'utf8');
        const tokenBytes = highlighted!.lines[i]!.reduce((sum, token) => sum + token.byteLen, 0);
        expect(tokenBytes, `${sample.lang} line ${i + 1}`).toBe(lineBytes);
        for (const token of highlighted!.lines[i]!) {
          seenRoles.add(syntaxRoleName(token.role));
        }
      }
    }

    for (const role of CODE_THEME_ROLES) {
      expect(seenRoles.has(role), `expected syntax role "${role}" to be emitted`).toBe(true);
    }
  });

  it('lays out supported LaTeX scenes and flags exotic macros as unsupported', () => {
    const supported = mathLayoutNative('\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}', true);
    expect(supported).toBeDefined();
    expect(supported!.supported).toBe(true);
    expect(supported!.width).toBeGreaterThan(0);
    expect(supported!.ascent).toBeGreaterThan(0);
    expect(supported!.descent).toBeGreaterThan(0);
    expect(supported!.glyphs.length).toBeGreaterThan(0);
    expect(supported!.rules.length).toBeGreaterThan(0);
    expect(supported!.paths.length).toBeGreaterThan(0);

    const unsupported = mathLayoutNative('\\totallyUnknownExoticMacro{x} + \\begin{tikzcd} A \\to B \\end{tikzcd}', true);
    expect(unsupported).toBeDefined();
    expect(unsupported!.supported).toBe(false);
  });

  it('extracts visible text, bounded share excerpts, and cross-block selection slices', () => {
    const vis = visibleTextNative('## 标题 ##\n- [x] **加粗** [文档](https://example.com) `code` ~1.5x $9\n```rs\nlet x = 1;\n```');
    expect(vis).toBe('标题\n加粗 文档 code ~1.5x $9\nrs\nlet x = 1;');

    const shortExcerpt = excerptNative('Short **answer**.', 200, 500);
    expect(shortExcerpt).toEqual({ source: 'Short **answer**.', prefersWide: false });

    const longMarkdown = [
      '| Col A | Col B |',
      '| --- | --- |',
      ...Array.from({ length: 20 }, (_, i) => `| row-${i} | value-${'x'.repeat(30)} |`),
    ].join('\n');
    const bounded = excerptNative(longMarkdown, 120, 400);
    expect(bounded).toBeDefined();
    expect(bounded!.prefersWide).toBe(true);
    expect(bounded!.source.length).toBeLessThan(longMarkdown.length);
    expect(bounded!.total).toBeGreaterThan(120);

    const sliceSource = 'Formula $a+b$ here.\n\n```rust\nlet x = 1;\n```';
    const doc = parseProse(sliceSource);
    expect(doc).toBeDefined();
    const proseBlock = doc!.blocks[0]!;
    const codeBlock = doc!.blocks[1]!;

    const proseSlice = sliceSelectionNative(sliceSource, proseBlock.visUtf16Start, proseBlock.visUtf16End);
    expect(proseSlice).toBeDefined();
    expect(proseSlice!.plain).toBe(doc!.visibleText.slice(proseBlock.visUtf16Start, proseBlock.visUtf16End));
    expect(proseSlice!.markdownQuote).toContain('$a+b$');

    const codeSlice = sliceSelectionNative(sliceSource, codeBlock.visUtf16Start, codeBlock.visUtf16End);
    expect(codeSlice).toBeDefined();
    expect(codeSlice!.insideCodeLang).toBe('rust');
    expect(codeSlice!.markdownQuote).toContain('```rust\n');
    expect(codeSlice!.plain).toContain('let x = 1;');
  });

  it('matches bin/prose/riffet_prose.wasm output byte-for-byte across all exported operations', () => {
    expect(existsSync(wasmPath)).toBe(true);
    const rawNative = createRequire(import.meta.url)(addonPath) as RawNativeAddon;
    const wasm = loadWasmProse();

    // 1. Build hash
    expect(rawNative.buildHash).toBe(wasm.buildHash());

    // 2. parse (`RPRS` binary wire)
    const parseFlags = PROSE_FLAGS.DEFAULT | PROSE_FLAGS.USER_QUOTE_CHIP;
    expect(Buffer.compare(rawNative.parse(COMPREHENSIVE_MARKDOWN, parseFlags), wasm.parse(COMPREHENSIVE_MARKDOWN, parseFlags))).toBe(0);

    // 3. highlight (`RPHL` binary wire)
    const tsCode = 'export function add(a: number, b: number): number {\n  // 求和\n  return a + b;\n}';
    expect(Buffer.compare(rawNative.highlight('typescript', tsCode), wasm.highlight('typescript', tsCode))).toBe(0);

    // 4. mathLayout (`RPMT` binary wire, both supported and unsupported)
    const supportedTex = '\\sum_{i=1}^{n} \\frac{x_i^2}{\\sqrt{n}}';
    expect(Buffer.compare(rawNative.mathLayout(supportedTex, true), wasm.mathLayout(supportedTex, true))).toBe(0);
    const unsupportedTex = '\\unknownMacro{y}';
    expect(Buffer.compare(rawNative.mathLayout(unsupportedTex, false), wasm.mathLayout(unsupportedTex, false))).toBe(0);

    // 5. visibleText (UTF-8 bytes)
    expect(Buffer.compare(Buffer.from(rawNative.visibleText(COMPREHENSIVE_MARKDOWN), 'utf8'), wasm.visibleText(COMPREHENSIVE_MARKDOWN))).toBe(0);

    // 6. excerpt (JSON UTF-8 bytes)
    expect(Buffer.compare(Buffer.from(rawNative.excerpt(COMPREHENSIVE_MARKDOWN, 180, 600), 'utf8'), wasm.excerpt(COMPREHENSIVE_MARKDOWN, 180, 600))).toBe(0);

    // 7. sliceSelection (JSON UTF-8 bytes)
    const sliceSource = 'Formula $a+b$ here.\n\n```rust\nlet x = 1;\n```';
    const doc = parseProse(sliceSource)!;
    const end = doc.visibleText.length;
    expect(Buffer.compare(Buffer.from(rawNative.sliceSelection(sliceSource, 0, end), 'utf8'), wasm.sliceSelection(sliceSource, 0, end))).toBe(0);
  });
});
