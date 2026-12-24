/*
 * Local files a finished answer names, for an IM bot to send with it (docs/design/channels.md
 * 「出站」的「图片与文件」). Only Markdown targets count: `![…](path)` is an image shown in the answer,
 * `[…](path)` a file sent after it. Paths resolve as the Web's file preview resolves them inside
 * the conversation's project, never with the outside-read permission: a chat's members did not
 * choose the files one by one. Agent-generated image folders stay readable; Riffet's attachment
 * store and harness attachment caches, which hold other conversations' uploads, do not.
 */
import path from 'node:path';
import sharp from 'sharp';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { CHANNEL_SEND_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import type { ProjectRef } from '../workspace/scope.js';
import { readFileBounded, type WorkspaceService } from '../workspace/index.js';
import { resizeImageForDisplay } from '../previews/image-resize.js';
import type { TurnFile } from './types.js';

/** Image types the platforms take; SVG and AVIF stay as written. */
const SENDABLE_IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/tiff', 'image/x-icon', 'image/heic']);

/** Width and height as shown: EXIF orientations 5–8 turn the image a quarter. */
async function dimensions(data: Buffer): Promise<{ width?: number; height?: number }> {
  try {
    const { width, height, orientation } = await sharp(data).metadata();
    if (!width || !height) return {};
    return orientation && orientation >= 5 ? { width: height, height: width } : { width, height };
  } catch { return {}; }
}

const parser = unified().use(remarkParse).use(remarkGfm);

// Only a direct address in the final paragraph counts. Quotes, code, lists and links are content.
export function closingAddress(markdown: string): string | undefined {
  if (!markdown.includes('@')) return;
  const last = parser.parse(markdown).children.at(-1);
  const offset = last?.position?.start.offset;
  if (offset === undefined || markdown[offset] !== '@' || last?.type !== 'paragraph' || last.children[0]?.type !== 'text') return;
  return markdown.slice(offset).trimEnd();
}

interface Target { kind: TurnFile['kind']; ref: string; path: string }

const decode = (value: string): string => { try { return decodeURIComponent(value); } catch { return value; } };

/** A Markdown target that names a local file: a path or a `file://` URL, as the Web reads them. */
function localPath(url: string): string | undefined {
  const value = url.trim();
  if (!value || value.startsWith('//') || value.startsWith('/api/') || value.startsWith('#') || value.startsWith('?')) return undefined;
  if (/^file:\/\//i.test(value)) { try { return decode(new URL(value).pathname) || undefined; } catch { return undefined; } }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return undefined;
  return decode(value);
}

/** A link to a line (`#L12`, `file.ts:12`) points into code to read, not a file to hand over. */
const isCodeReference = (target: string): boolean => /#L\d+/i.test(target) || /:\d+(?::\d+)?$/.test(target);

function targets(markdown: string): Target[] {
  const found = new Map<string, Target>();
  const visit = (nodes: unknown[] | undefined): void => {
    for (const raw of nodes ?? []) {
      const node = raw as { type: string; url?: string; children?: unknown[] };
      if ((node.type === 'image' || node.type === 'link') && node.url) {
        const local = localPath(node.url);
        const kind = node.type === 'image' ? 'image' : 'file';
        if (local && !found.has(`${kind}\u0000${node.url}`) && (kind === 'image' || !isCodeReference(node.url))) {
          found.set(`${kind}\u0000${node.url}`, { kind, ref: node.url, path: local });
        }
      }
      visit(node.children);
    }
  };
  visit(parser.parse(markdown).children);
  return [...found.values()];
}

/** The files `answer` names that can be sent; a target that cannot be read or sent stays as written. */
export async function answerFiles(answer: string, project: ProjectRef, workspace: WorkspaceService, generatedImageHomes: readonly string[]): Promise<TurnFile[]> {
  if (!/\]\(/.test(answer)) return [];
  const files: TurnFile[] = [];
  let images = 0;
  let others = 0;
  const sent = new Set<string>();
  for (const target of targets(answer)) {
    try {
      if (target.kind === 'image') {
        if (images >= CHANNEL_SEND_BUDGET.images) continue;
        const { data: original, mimeType } = await workspace.readPreviewImage(project, target.path, { generatedImageHomes, storedAttachments: false });
        if (!SENDABLE_IMAGES.has(mimeType)) continue;
        const data = await resizeImageForDisplay(original, mimeType, CHANNEL_SEND_BUDGET.imageEdgePx);
        if (data.length > CHANNEL_SEND_BUDGET.imageBytes) continue;
        const pixels = await dimensions(data);
        files.push({ kind: 'image', ref: target.ref, name: path.basename(target.path), mimeType, size: data.length, ...pixels, read: async () => data });
        images += 1;
      } else {
        if (others >= CHANNEL_SEND_BUDGET.files) continue;
        const file = await workspace.rawFile(project, target.path);
        // Text (code, notes, data) is read in the answer or the project, not handed over as a file.
        if (file.contentType.startsWith('text/') || file.size === 0 || file.size > CHANNEL_SEND_BUDGET.fileBytes || sent.has(file.path)) continue;
        sent.add(file.path);
        files.push({ kind: 'file', ref: target.ref, name: file.name, mimeType: file.contentType, size: file.size, read: () => readFileBounded(file.path, CHANNEL_SEND_BUDGET.fileBytes) });
        others += 1;
      }
    } catch { /* missing, outside the project, or not an image: left as written */ }
  }
  return files;
}
