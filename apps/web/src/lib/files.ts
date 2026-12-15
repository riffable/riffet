import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { api, HttpError, projectArchiveUrl as buildProjectArchiveUrl, projectFileRawUrl, requestResponse } from './api';
import { errorMessage } from './utils';
import { toast } from './toast';

/** The file as stored: opened in a tab when the browser can show it, otherwise downloaded. */
export function projectFileUrl(projectId: string, path: string, options: { download?: boolean } = {}): string {
  return projectFileRawUrl(projectId, path, options);
}

/**
 * Bytes `from` to `to` (inclusive) of a file at `url` (`projectFileUrl`), and the file's size from `Content-Range`
 * (`apps/server/src/routes/workspace.ts#sendFile`); `past-end` when `from` is at or past its end.
 */
export async function readFileRange(url: string, from: number, to: number, signal?: AbortSignal): Promise<{ bytes: Uint8Array; size: number } | 'past-end'> {
  let response: Response;
  try { response = await requestResponse(url, { headers: { Range: `bytes=${from}-${to}` }, ...(signal ? { signal } : {}) }); }
  catch (error) { if (error instanceof HttpError && error.status === 416) return 'past-end'; throw error; }
  const total = /\/(\d+)$/.exec(response.headers.get('content-range') ?? '')?.[1];
  const body = new Uint8Array(await response.arrayBuffer());
  // Something on the way dropped the range and sent the whole file: keep the bytes asked for.
  if (response.status !== 206) return { bytes: body.subarray(from, to + 1), size: body.length };
  return { bytes: body, size: total ? Number(total) : body.length };
}

export function projectArchiveUrl(projectId: string, path: string): string {
  return buildProjectArchiveUrl(projectId, path);
}

/** The server names the file; an empty `download` attribute keeps that name. */
export function startDownload(url: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = '';
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
}

export function downloadProjectFile(projectId: string, path: string): void {
  startDownload(projectFileUrl(projectId, path, { download: true }));
}

/** Checked first: a folder over the limits would otherwise download as an error page. */
export async function downloadProjectFolder(projectId: string, path: string): Promise<void> {
  try {
    await api.archiveInfo(projectId, path);
  } catch (error) {
    toast.error(error instanceof HttpError && error.code === 'ARCHIVE_TOO_LARGE' ? i18n._(msg`文件夹太大，无法打包下载（上限 2 万个文件或 2 GiB）`) : errorMessage(error, i18n._(msg`无法打包下载`)));
    return;
  }
  startDownload(projectArchiveUrl(projectId, path));
}

/** An HTML page opens with its folder as the site, so its links and assets resolve as they would on disk. */
export function openProjectFile(projectId: string, path: string): void {
  const url = projectFileUrl(projectId, path);
  window.open(/\.html?$/i.test(path) ? `${url}&render=site` : url, '_blank', 'noopener');
}

export function absolutePath(root: string | undefined, path: string): string {
  if (isExplicitFilePath(path) || !root) return path;
  return `${root.replace(/\/+$/, '')}/${path}`;
}

const WINDOWS_PATH_ROOT = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/]+(?:[\\/]+|$))/;

export function isExplicitFilePath(path: string): boolean {
  return path.startsWith('/') || path.startsWith('\\\\') || path === '~' || path.startsWith('~/') || WINDOWS_PATH_ROOT.test(path);
}

/** A parent address on the server, preserving the spelling and separators it gave us. */
export function parentFilePath(path: string): string | undefined {
  const root = WINDOWS_PATH_ROOT.exec(path)?.[0];
  if (root) {
    const tail = path.slice(root.length).replace(/[\\/]+$/, '');
    if (!tail) return undefined;
    const separator = Math.max(tail.lastIndexOf('/'), tail.lastIndexOf('\\'));
    return separator < 0 ? root : path.slice(0, root.length + separator);
  }
  const trimmed = path.replace(/\/+$/, '') || '/';
  if (trimmed === '/' || trimmed === '~') return undefined;
  const separator = trimmed.lastIndexOf('/');
  return separator === 0 ? '/' : trimmed.slice(0, Math.max(0, separator));
}

/** An address inside this project can use its project-relative spelling for listing and file actions. */
export function projectDirectoryAddress(root: string, address: string): string {
  const windows = WINDOWS_PATH_ROOT.test(root);
  const base = (windows ? root.replace(/\\/g, '/') : root).replace(/\/+$/, '');
  const target = windows ? address.replace(/\\/g, '/') : address;
  const prefix = windows ? base.toLowerCase() : base;
  const comparable = windows ? target.toLowerCase() : target;
  if (comparable === prefix || comparable === prefix + '/') return '';
  if (comparable.startsWith(prefix + '/') && !target.split('/').includes('..')) return target.slice(base.length + 1);
  return address;
}

/** A failed read belongs to the open file or directory, where it can explain what to do next. */
export function fileReadFailure(error: unknown, kind: 'file' | 'directory', path: string) {
  const code = error instanceof HttpError ? error.code : undefined;
  if (code === 'PATH_DENIED') return { title: i18n._(msg`此位置受保护`) };
  if (code === 'FILE_NOT_FOUND' || code === 'PATH_NOT_FOUND') {
    return { title: kind === 'file' ? i18n._(msg`文件不存在`) : i18n._(msg`文件夹不存在`) };
  }
  const title = kind === 'file' ? i18n._(msg`无法打开文件`) : i18n._(msg`无法读取目录`);
  if (kind === 'file' && code === 'INVALID_PATH' && isExplicitFilePath(path)) {
    return { title, retry: true, description: i18n._(msg`可在文件所在服务器的「设置 → 文件与编辑器」中允许只读浏览项目外文件。`) };
  }
  const description = errorMessage(error, title);
  return { title, description: description === title ? undefined : description, retry: code !== 'INVALID_PATH' && code !== 'PATH_OUTSIDE_PROJECT' && code !== 'NOT_A_FILE' && code !== 'NOT_A_DIRECTORY' };
}

/** The Clipboard API is missing on plain-HTTP LAN addresses, which is how phones usually connect. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through to the selection copy */ }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  let copied = false;
  try { copied = document.execCommand('copy'); } catch { copied = false; }
  area.remove();
  return copied;
}

export async function copyWithToast(text: string, done?: string): Promise<void> {
  if (await copyText(text)) toast.success(done ?? i18n._(msg`已复制`));
  else toast.error(i18n._(msg`无法访问剪贴板`));
}
