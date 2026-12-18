import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { DIAGRAM_MAX_SCRIPT_BYTES, PLUGIN_PACKAGE_BUDGET } from '@riffet/contracts';
import { isPackagePath } from './manifest.js';
export const MAX_ARCHIVE_BYTES = PLUGIN_PACKAGE_BUDGET.archiveBytes;
export const MAX_UNPACKED_BYTES = PLUGIN_PACKAGE_BUDGET.unpackedBytes;
export const MAX_FILES = 4000;
const MAX_DEPTH = 16;
const MAX_PATH = 256;
export interface PackageFile { path: string; data: Buffer; executable: boolean }
const invalid = (message: string) => Object.assign(new Error(message), { code: 'PLUGIN_PACKAGE_INVALID', statusCode: 422 });

/** An image signature check only. SVG files must still be served as sandboxed images. */
export const hasSvgHeader = (head: Buffer): boolean => /^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--(?:(?!-->)[\s\S])*-->\s*)*<svg[\s>]/i.test(head.subarray(0, 512).toString('utf8'));

export async function checkPackageIcon(directory: string, path: string): Promise<void> {
  if (!isPackagePath(path) || !/\.svg$/i.test(path)) throw invalid('icon.svg must be a package-relative .svg file');
  const text = await readPackageText(directory, path, PLUGIN_PACKAGE_BUDGET.iconBytes, 'icon');
  if (!hasSvgHeader(Buffer.from(text.slice(0, 512)))) throw invalid(`${path} is not an SVG image`);
}

export async function readDiagramScript(directory: string, path: string): Promise<string> {
  if (!isPackagePath(path) || !path.endsWith('.js')) throw invalid('Diagram script must be a package-relative .js file');
  return readPackageText(directory, path, DIAGRAM_MAX_SCRIPT_BYTES, 'diagram script');
}

/** Read text without following an asset outside its package or reading past its size limit. */
async function readPackageText(directory: string, path: string, limit: number, kind: string): Promise<string> {
  const root = await realpath(directory);
  const file = await realpath(resolve(root, path)).catch(() => undefined);
  if (!file || !file.startsWith(root + sep)) throw invalid(`${path} is not a file inside the package`);
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw invalid(`${path} is not a regular file`);
    const { size } = info;
    if (size > limit) throw invalid(`${path} exceeds the ${kind} size limit`);
    const bytes = Buffer.alloc(size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== size || (await handle.stat()).size !== size) throw invalid(`${path} changed while being read`);
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)); }
    catch { throw invalid(`${path} is not valid UTF-8`); }
    if (!text.trim()) throw invalid(`${path} is empty`);
    return text;
  } finally { await handle.close(); }
}

export function normalizeEntryPath(raw: string): string {
  const path = raw.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!path || path.length > MAX_PATH || /[\\\0-\x1f\x7f]/.test(path) || path.startsWith('/') || /^[a-z]:/i.test(path)) throw invalid(`the archive has an entry with an invalid path: ${JSON.stringify(raw.slice(0, 80))}`);
  const parts = path.split('/');
  if (parts.length > MAX_DEPTH || parts.some(part => part === '' || part === '.' || part === '..')) throw invalid(`the archive has an entry that leaves the package: ${JSON.stringify(raw.slice(0, 80))}`);
  return path;
}

export async function readDirectory(directory: string): Promise<PackageFile[]> {
  const root = await realpath(directory);
  const files: PackageFile[] = [];
  let total = 0;
  const walk = async (relative: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) throw invalid('the directory is nested too deeply');
    for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      normalizeEntryPath(path);
      const full = join(root, path);
      const info = await lstat(full);
      if (info.isDirectory()) { await walk(path, depth + 1); continue; }
      if (!info.isFile()) throw invalid(`${path} is not a plain file; links and devices are not allowed`);
      total += info.size;
      if (files.length >= MAX_FILES || total > MAX_UNPACKED_BYTES) throw invalid('the directory is too large');
      files.push({ path, data: await readFile(full), executable: (info.mode & 0o100) !== 0 });
    }
  };
  await walk('', 0);
  if (!files.length) throw invalid('the directory is empty');
  return files;
}

export function integrityOf(files: readonly PackageFile[]): string {
  const hash = createHash('sha256');
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${file.path}\0${file.executable ? 'x' : '-'}\0${file.data.length}\0`);
    hash.update(createHash('sha256').update(file.data).digest());
  }
  return `sha256-${hash.digest('hex')}`;
}
