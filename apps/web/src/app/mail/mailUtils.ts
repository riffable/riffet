import {
  IconArchive,
  IconFileText,
  IconFolder,
  IconInbox,
  IconSend,
  IconTrash2,
  IconTriangleAlert,
} from '@/components/icons';
import type { MailFolder } from '@contracts';

export function formatShortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(undefined, sameYear ? { month: 'numeric', day: 'numeric' } : { year: 'numeric', month: 'numeric', day: 'numeric' });
}

export function parseAddressList(raw: string): string[] {
  return raw.split(/[,;，；]/).map((item) => item.trim()).filter(Boolean);
}

export function folderIcon(folder: MailFolder) {
  switch (folder.system) {
    case 'inbox': return IconInbox;
    case 'sent': return IconSend;
    case 'draft': return IconFileText;
    case 'archive': return IconArchive;
    case 'trash': return IconTrash2;
    case 'spam': return IconTriangleAlert;
    default: return IconFolder;
  }
}

export function prepareEmailHtmlForSrcDoc(bodyHtml: string): string {
  // srcDoc inherits the app CSP (`img-src 'self' data: blob:`), so remote http(s) <img> tags
  // always render as broken-image icons (and tracking pixels). Hide them cleanly without weakening CSP.
  return bodyHtml.replace(/<img\b[^>]*>/gi, (tag) => {
    const srcMatch = tag.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i);
    const src = (srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? '').trim().toLowerCase();
    if (src.startsWith('http://') || src.startsWith('https://')) {
      return '';
    }
    return tag;
  });
}

export function buildHtmlFrameDoc(bodyHtml: string): string {
  const prepared = prepareEmailHtmlForSrcDoc(bodyHtml);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><style>
    :root { color-scheme: light; font-family: system-ui, -apple-system, sans-serif; font-size: 14px; line-height: 1.6; }
    html, body { margin: 0; padding: 16px; color: #18181b; background: #ffffff; overflow-wrap: break-word; }
    img { max-width: 100%; height: auto; }
    a { color: #2563eb; }
    blockquote { margin: 8px 0; padding-left: 12px; border-left: 2px solid rgba(128,128,128,0.35); opacity: 0.85; }
    pre, code { font-family: ui-monospace, monospace; font-size: 12px; }
    table { max-width: 100%; border-collapse: collapse; }
  </style></head><body>${prepared}</body></html>`;
}
