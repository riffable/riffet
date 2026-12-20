// Lightweight HTML sanitizer for untrusted email bodies rendered in the Mail reading pane.
// Strips active/executable markup, event handlers and unsafe URL schemes before sending HTML to clients.

const BLOCKED_TAGS = ['script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'form', 'input', 'button', 'textarea', 'select', 'meta', 'base', 'link', 'noscript'];
const BLOCKED_TAG_RE = new RegExp(`<\\s*(${BLOCKED_TAGS.join('|')})\\b[^>]*>[\\s\\S]*?<\\s*\\/\\s*\\1\\s*>`, 'gi');
const BLOCKED_SELF_RE = new RegExp(`<\\s*\\/?\\s*(${BLOCKED_TAGS.join('|')})\\b[^>]*\\/?>`, 'gi');
const COMMENT_RE = /<!--[\s\S]*?-->/g;
const EVENT_ATTR_RE = /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi;
const URL_ATTR_RE = /\s+(href|src|action|formaction|xlink:href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
const SRCSET_ATTR_RE = /\s+srcset\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi;

function isSafeUrl(raw: string, attr: string): boolean {
  const value = raw.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
  if (!value) return true;
  if (value.startsWith('#') || value.startsWith('cid:')) return true;
  if (value.startsWith('https://') || value.startsWith('http://') || value.startsWith('mailto:')) return true;
  if (attr === 'src' && value.startsWith('data:image/') && !value.startsWith('data:image/svg+xml')) return true;
  return false;
}

export function sanitizeMailHtml(html: string): string {
  if (!html) return '';
  let out = html.replace(COMMENT_RE, '');
  // Run twice to catch simple nested tag tricks such as <scr<script>ipt>.
  out = out.replace(BLOCKED_TAG_RE, '').replace(BLOCKED_TAG_RE, '');
  out = out.replace(BLOCKED_SELF_RE, '');
  out = out.replace(EVENT_ATTR_RE, '');
  out = out.replace(SRCSET_ATTR_RE, '');
  out = out.replace(URL_ATTR_RE, (full, attrRaw: string, dq?: string, sq?: string, bare?: string) => {
    const attr = attrRaw.toLowerCase();
    const url = dq ?? sq ?? bare ?? '';
    return isSafeUrl(url, attr) ? full : '';
  });
  return out;
}
