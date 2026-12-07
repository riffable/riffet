import { extname } from 'node:path';
import { FILE_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { BUILTIN_DIAGRAM_LANGUAGES, type DiagramDeclaration } from '../../../../packages/contracts/src/plugins.js';

export const MAX_PREVIEW_FILE_BYTES = FILE_BUDGET.previewReadBytes;
export type PreviewKind = 'markdown' | 'html' | 'image' | 'pdf' | 'table' | 'notebook' | 'structured' | 'diagram' | 'media' | 'archive' | 'database' | 'font';

const formats: Record<string, PreviewKind> = Object.create(null);
for (const [kind, extensions] of Object.entries({
  markdown: 'md markdown mdown mkd mdx mdc', html: 'html htm xhtml',
  image: 'svg ico', pdf: 'pdf', table: 'csv tsv',
  notebook: 'ipynb', structured: 'json jsonl ndjson yaml yml xml toml',
  media: 'mp4 m4v webm mov ogv mp3 wav ogg oga m4a aac flac opus',
  archive: 'zip jar war apk ipa tar tgz gz gzip', database: 'sqlite sqlite3 db db3',
  font: 'ttf otf woff woff2',
})) for (const extension of extensions.split(' ')) formats[extension] = kind as PreviewKind;

export const extensionOf = (name: string): string => extname(name).slice(1).toLowerCase();
// Some of these formats can look like plain text (RTF, glTF and OBJ, for example).
export const downloadOnlyPreview = (name: string): boolean => /\.(?:docx?|docm|dotx|odt|ott|rtf|xlsx?|xlsm|xlsb|xltx?|xltm|ods|ots|numbers|pages|pptx?|pptm|ppsx?|potx?|odp|otp|odg|otg|key|epub|glb|gltf|obj|stl|ply|tiff?|heic|heif)$/i.test(name);

export function diagramLanguage(name: string, diagrams: readonly DiagramDeclaration[] = []): string | undefined {
  const filename = name.toLowerCase();
  const extension = extensionOf(filename);
  if (BUILTIN_DIAGRAM_LANGUAGES.some(language => language === extension)) return 'mermaid';
  let longest = 0;
  let language: string | undefined;
  for (const diagram of diagrams) {
    for (const suffix of diagram.fileSuffixes ?? []) {
      if (suffix.length > longest && filename.endsWith(suffix)) {
        longest = suffix.length;
        language = diagram.languages[0];
      }
    }
  }
  return language ?? diagrams.find(diagram => diagram.extensions?.includes(extension))?.languages[0];
}

export function previewKind(name: string, sample?: Uint8Array, diagrams?: readonly DiagramDeclaration[]): PreviewKind | undefined {
  if (sample && Buffer.from(sample.subarray(0, 16)).toString('ascii').startsWith('SQLite format 3\0')) return 'database';
  if (sample && Buffer.from(sample.subarray(0, 5)).toString('ascii') === '%PDF-') return 'pdf';
  if (diagramLanguage(name, diagrams)) return 'diagram';
  if (downloadOnlyPreview(name)) return undefined;
  return formats[extensionOf(name)];
}

/** Decode BOM-marked UTF-16 and legacy Chinese text without mistaking it for binary. */
export function decodePreviewText(data: Uint8Array): string | undefined {
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data);
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data);
  const sample = data.subarray(0, 8192);
  if (sample.includes(0)) {
    const pairs = Math.floor(sample.length / 2);
    let even = 0, odd = 0;
    for (let i = 0; i < pairs * 2; i += 2) { if (sample[i] === 0) even++; if (sample[i + 1] === 0) odd++; }
    if (pairs > 2 && odd > pairs * .6 && even < pairs * .1) return new TextDecoder('utf-16le').decode(data);
    if (pairs > 2 && even > pairs * .6 && odd < pairs * .1) return new TextDecoder('utf-16be').decode(data);
    return undefined;
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch {
    try { return new TextDecoder('gb18030', { fatal: true }).decode(data); }
    catch { return new TextDecoder('utf-8').decode(data); }
  }
}
