const wasmAssets = import.meta.glob<string>('./generated/riffet_prose.wasm', {
  query: '?url',
  import: 'default',
  eager: true,
});
const wasmUrl: string | undefined = Object.values(wasmAssets)[0];

import { PROSE_BUDGET } from '@contracts';
import {
  BLOCK_FLAGS,
  CODE_FLAGS,
  INLINE_STYLE,
  PROSE_FLAGS,
  SYNTAX_ROLE_NAMES,
  decodeHighlightLines,
  decodeMathScene,
  decodeProseDocument,
  decodeProseStreamDelta,
  syntaxRoleName,
  type CalloutTone,
  type DisplayBlock,
  type DisplayBlockBase,
  type ExcerptResult,
  type FootnoteDef,
  type FootnoteItem,
  type HeadingEntry,
  type HighlightToken,
  type HighlightedLines,
  type InlineRun,
  type InlineRunBase,
  type LinkKind,
  type ListMarkerKind,
  type MathGlyph,
  type MathGlyphStyle,
  type MathPath,
  type MathRule,
  type MathScene,
  type MetricItem,
  type MetricTone,
  type ProseDiffLine,
  type ProseDiffLineKind,
  type ProseDocument,
  type SelectionSlice,
  type StepItem,
  type StepStatus,
  type SyntaxRoleName,
  type TabItem,
  type TableAlign,
  type TableCell,
  type TableColumnSpec,
  type WidthClass,
} from '../../../../packages/timeline/src/prose/wire';

export {
  BLOCK_FLAGS,
  CODE_FLAGS,
  INLINE_STYLE,
  PROSE_FLAGS,
  SYNTAX_ROLE_NAMES,
  decodeHighlightLines,
  decodeMathScene,
  decodeProseDocument,
  syntaxRoleName,
  type CalloutTone,
  type DisplayBlock,
  type DisplayBlockBase,
  type ExcerptResult,
  type FootnoteDef,
  type FootnoteItem,
  type HeadingEntry,
  type HighlightToken,
  type HighlightedLines,
  type InlineRun,
  type InlineRunBase,
  type LinkKind,
  type ListMarkerKind,
  type MathGlyph,
  type MathGlyphStyle,
  type MathPath,
  type MathRule,
  type MathScene,
  type MetricItem,
  type MetricTone,
  type ProseDiffLine,
  type ProseDiffLineKind,
  type ProseDocument,
  type SelectionSlice,
  type StepItem,
  type StepStatus,
  type SyntaxRoleName,
  type TabItem,
  type TableAlign,
  type TableCell,
  type TableColumnSpec,
  type WidthClass,
};

interface ProseWasmExports {
  readonly memory: WebAssembly.Memory;
  riffet_prose_alloc(len: number): number;
  riffet_prose_dealloc(ptr: number, len: number): void;
  riffet_prose_wasm_result_ptr(): number;
  riffet_prose_wasm_result_len(): number;
  riffet_prose_wasm_parse(ptr: number, len: number, flags: number): number;
  riffet_prose_wasm_stream_new(flags: number): number;
  riffet_prose_wasm_stream_update(handle: number, ptr: number, len: number, isStreaming: number): number;
  riffet_prose_wasm_stream_delta?(handle: number, ptr: number, len: number, isStreaming: number): number;
  riffet_prose_wasm_stream_patch?(handle: number, ptr: number, len: number, isStreaming: number, baseBytes: number): number;
  riffet_prose_wasm_stream_free(handle: number): void;
  riffet_prose_wasm_highlight(langPtr: number, langLen: number, codePtr: number, codeLen: number): number;
  riffet_prose_wasm_math_layout(texPtr: number, texLen: number, displayMode: number): number;
  riffet_prose_wasm_visible_text(ptr: number, len: number): number;
  riffet_prose_wasm_excerpt(ptr: number, len: number, maxVisible: number, maxRaw: number): number;
  riffet_prose_wasm_slice_selection(ptr: number, len: number, visStart: number, visEnd: number): number;
}

export interface ProseStreamHandle {
  update(text: string, streaming: boolean): ProseDocument | null;
  dispose(): void;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

let wasmInstance: ProseWasmExports | null = null;
let preloadPromise: Promise<boolean> | null = null;
const readyListeners = new Set<() => void>();

function notifyReady(): void {
  for (const listener of readyListeners) {
    try {
      listener();
    } catch {
      // Never let one subscriber break others.
    }
  }
}

function bindExports(inst: WebAssembly.Instance): boolean {
  const raw = inst.exports as Partial<ProseWasmExports>;
  if (
    !(raw.memory instanceof WebAssembly.Memory) ||
    typeof raw.riffet_prose_alloc !== 'function' ||
    typeof raw.riffet_prose_dealloc !== 'function' ||
    typeof raw.riffet_prose_wasm_result_ptr !== 'function' ||
    typeof raw.riffet_prose_wasm_result_len !== 'function' ||
    typeof raw.riffet_prose_wasm_parse !== 'function' ||
    typeof raw.riffet_prose_wasm_stream_new !== 'function' ||
    typeof raw.riffet_prose_wasm_stream_update !== 'function' ||
    typeof raw.riffet_prose_wasm_stream_free !== 'function' ||
    typeof raw.riffet_prose_wasm_highlight !== 'function' ||
    typeof raw.riffet_prose_wasm_math_layout !== 'function' ||
    typeof raw.riffet_prose_wasm_visible_text !== 'function' ||
    typeof raw.riffet_prose_wasm_excerpt !== 'function' ||
    typeof raw.riffet_prose_wasm_slice_selection !== 'function'
  ) {
    return false;
  }
  wasmInstance = raw as ProseWasmExports;
  notifyReady();
  return true;
}

/** Returns whether the `riffet-prose` WebAssembly module has finished loading. */
export function isProseWasmReady(): boolean {
  return wasmInstance !== null;
}

/** Subscribes to the one-shot transition when the WASM module becomes ready. */
export function onProseWasmReady(cb: () => void): () => void {
  readyListeners.add(cb);
  return () => {
    readyListeners.delete(cb);
  };
}

/** Initializes the `riffet-prose` WASM module directly from raw `.wasm` bytes (e.g. in Vitest). */
export async function initProseWasmFromBytes(bytes: Uint8Array): Promise<boolean> {
  if (wasmInstance) return true;
  if (typeof WebAssembly === 'undefined') return false;
  try {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const result = await WebAssembly.instantiate(copy, {});
    return bindExports(result.instance);
  } catch {
    return false;
  }
}

/**
 * Loads and instantiates `riffet_prose.wasm` in browser environments.
 * Uses `WebAssembly.instantiateStreaming` with an automatic `arrayBuffer()` fallback when
 * streaming compilation fails (for example, a server serving without `application/wasm`).
 */
export function preloadProseWasm(): Promise<boolean> {
  if (wasmInstance) return Promise.resolve(true);
  if (!wasmUrl || typeof window === 'undefined' || typeof fetch !== 'function' || typeof WebAssembly === 'undefined') {
    return Promise.resolve(false);
  }
  if (preloadPromise) return preloadPromise;

  const url = wasmUrl;
  preloadPromise = (async () => {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      if (typeof WebAssembly.instantiateStreaming === 'function') {
        let fallbackResponse: Response | undefined;
        try {
          fallbackResponse = response.clone();
        } catch {
          // Some test/polyfill Response objects omit clone(); re-fetch on streaming failure.
        }
        try {
          const streamed = await WebAssembly.instantiateStreaming(response, {});
          void fallbackResponse?.body?.cancel().catch(() => {});
          return bindExports(streamed.instance);
        } catch {
          const buf = fallbackResponse
            ? await fallbackResponse.arrayBuffer()
            : await fetch(url).then((r) => {
                if (!r.ok) throw new Error(`HTTP ${r.status}`);
                return r.arrayBuffer();
              });
          const instantiated = await WebAssembly.instantiate(buf, {});
          return bindExports(instantiated.instance);
        }
      }

      const buf = await response.arrayBuffer();
      const instantiated = await WebAssembly.instantiate(buf, {});
      return bindExports(instantiated.instance);
    } catch {
      preloadPromise = null;
      return false;
    }
  })();

  return preloadPromise;
}

function copyResult(wasm: ProseWasmExports, returnedLen: number): Uint8Array | null {
  const len = returnedLen >>> 0;
  if (len === 0) return null;
  const ptr = wasm.riffet_prose_wasm_result_ptr() >>> 0;
  if (ptr === 0 || ptr + len > wasm.memory.buffer.byteLength) return null;
  const out = new Uint8Array(len);
  out.set(new Uint8Array(wasm.memory.buffer, ptr, len));
  return out;
}

function withUtf8<T>(wasm: ProseWasmExports, input: string | Uint8Array, fn: (ptr: number, len: number) => T): T {
  const encoded = typeof input === 'string' ? utf8Encoder.encode(input) : input;
  const len = encoded.byteLength;
  const ptr = wasm.riffet_prose_alloc(len) >>> 0;
  try {
    if (len > 0) new Uint8Array(wasm.memory.buffer, ptr, len).set(encoded);
    return fn(ptr, len);
  } finally {
    wasm.riffet_prose_dealloc(ptr, len);
  }
}

export function parseProseWasm(markdown: string, flags: number = PROSE_FLAGS.DEFAULT): ProseDocument | null {
  const wasm = wasmInstance;
  if (!wasm) return null;
  try {
    const bytes = withUtf8(wasm, markdown, (ptr, len) => {
      const n = wasm.riffet_prose_wasm_parse(ptr, len, flags >>> 0);
      return copyResult(wasm, n);
    });
    if (!bytes || bytes.byteLength === 0) return null;
    return decodeProseDocument(bytes);
  } catch {
    return null;
  }
}

export function createProseStreamWasm(flags: number = PROSE_FLAGS.DEFAULT): ProseStreamHandle | null {
  const wasm = wasmInstance;
  if (!wasm) return null;
  let handle = wasm.riffet_prose_wasm_stream_new(flags >>> 0) >>> 0;
  if (handle === 0) return null;

  let disposed = false;
  let previousDoc: ProseDocument | null = null;
  let source: { text: string; bytes: number } | null = null;
  return {
    update(text: string, streaming: boolean): ProseDocument | null {
      if (disposed) return null;
      const current = wasm;
      try {
        const previous = previousDoc;
        const prior = source;
        // Only a successful decode can establish the next input and output bases.
        previousDoc = source = null;
        const patch = current.riffet_prose_wasm_stream_patch;
        // TextEncoder replaced a trailing high surrogate with U+FFFD. If the
        // next chunk completes the pair, re-encode the whole input instead.
        const last = prior?.text.charCodeAt(prior.text.length - 1) ?? 0;
        const append = prior && (last < 0xd800 || last > 0xdbff) && text.startsWith(prior.text);
        const base = append ? prior.bytes : 0;
        const input = utf8Encoder.encode(append ? text.slice(prior.text.length) : text);
        const inputBytes = base + input.byteLength;
        if (patch && inputBytes <= PROSE_BUDGET.maxInputBytes) {
          const data = withUtf8(current, input, (ptr, len) =>
            copyResult(current, patch(handle, ptr, len, streaming ? 1 : 0, base)));
          if (data) {
            const doc = base && previous ? decodeProseStreamDelta(data, previous) : decodeProseDocument(data, previous);
            if (streaming) source = { text, bytes: inputBytes };
            previousDoc = doc;
            return doc;
          }
          // The handle may have been evicted. Reopen with the original flags.
          current.riffet_prose_wasm_stream_free(handle);
          handle = current.riffet_prose_wasm_stream_new(flags >>> 0) >>> 0;
          if (!handle) return null;
        }
        // Older engines and oversized source strings still accept whole input.
        const delta = previous && current.riffet_prose_wasm_stream_delta;
        const update = delta || current.riffet_prose_wasm_stream_update;
        const bytes = withUtf8(current, base ? text : input, (ptr, len) =>
          copyResult(current, update(handle, ptr, len, streaming ? 1 : 0)));
        if (!bytes) return null;
        const doc = delta && previous ? decodeProseStreamDelta(bytes, previous) : decodeProseDocument(bytes, previous);
        previousDoc = doc;
        return doc;
      } catch {
        return null;
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      previousDoc = source = null;
      try {
        wasm.riffet_prose_wasm_stream_free(handle);
      } catch {
        // Ignore teardown errors.
      }
    },
  };
}

export function highlightCodeWasm(lang: string, code: string): HighlightedLines | null {
  const wasm = wasmInstance;
  if (!wasm) return null;
  try {
    const bytes = withUtf8(wasm, lang, (langPtr, langLen) =>
      withUtf8(wasm, code, (codePtr, codeLen) => {
        const n = wasm.riffet_prose_wasm_highlight(langPtr, langLen, codePtr, codeLen);
        return copyResult(wasm, n);
      }),
    );
    if (!bytes || bytes.byteLength === 0) return null;
    return decodeHighlightLines(bytes);
  } catch {
    return null;
  }
}

export function mathLayoutWasm(tex: string, displayMode: boolean): MathScene | null {
  const wasm = wasmInstance;
  if (!wasm) return null;
  try {
    const bytes = withUtf8(wasm, tex, (ptr, len) => {
      const n = wasm.riffet_prose_wasm_math_layout(ptr, len, displayMode ? 1 : 0);
      return copyResult(wasm, n);
    });
    if (!bytes || bytes.byteLength === 0) return null;
    return decodeMathScene(bytes);
  } catch {
    return null;
  }
}

export function visibleTextWasm(markdown: string): string | null {
  const wasm = wasmInstance;
  if (!wasm) return null;
  if (markdown.length === 0) return '';
  try {
    const bytes = withUtf8(wasm, markdown, (ptr, len) => {
      const n = wasm.riffet_prose_wasm_visible_text(ptr, len);
      return copyResult(wasm, n);
    });
    if (!bytes) return null;
    return utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}

export function excerptWasm(markdown: string, maxVisible = 0, maxRaw = 0): ExcerptResult | null {
  const wasm = wasmInstance;
  if (!wasm) return null;
  try {
    const bytes = withUtf8(wasm, markdown, (ptr, len) => {
      const n = wasm.riffet_prose_wasm_excerpt(ptr, len, maxVisible >>> 0, maxRaw >>> 0);
      return copyResult(wasm, n);
    });
    if (!bytes || bytes.byteLength === 0) return null;
    return JSON.parse(utf8Decoder.decode(bytes)) as ExcerptResult;
  } catch {
    return null;
  }
}

export function sliceSelectionWasm(markdown: string, visStart: number, visEnd: number): SelectionSlice | null {
  const wasm = wasmInstance;
  if (!wasm) return null;
  try {
    const bytes = withUtf8(wasm, markdown, (ptr, len) => {
      const n = wasm.riffet_prose_wasm_slice_selection(ptr, len, visStart >>> 0, visEnd >>> 0);
      return copyResult(wasm, n);
    });
    if (!bytes || bytes.byteLength === 0) return null;
    return JSON.parse(utf8Decoder.decode(bytes)) as SelectionSlice;
  } catch {
    return null;
  }
}

// Kick off an idle/microtask preload in real browsers so the first assistant reply renders natively.
const isTestEnv = typeof process !== 'undefined' && Boolean(process.env?.VITEST);
if (wasmUrl && !isTestEnv && typeof window !== 'undefined' && typeof fetch === 'function' && typeof WebAssembly !== 'undefined') {
  queueMicrotask(() => {
    void preloadProseWasm();
  });
}
