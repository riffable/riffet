// The start page belongs to the hosted browser. No links or history are exposed to page scripts or MCP.
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BROWSER_PLUGIN_BUDGET as budget } from '@contracts';
import type { PluginChannelContext, PluginHost } from '@riffet/plugin-api';
import type { BrowserIcons, BrowserLibrary, BrowserLibraryAction, BrowserSite, BrowserVisit } from './protocol.js';
import { diagnosticUrl } from './diagnostic-data.js';
import { withScheme } from './risk.js';

const authPage = /(?:^|[/.])(?:login|log-in|logout|sign-?in|sign-?out|oauth2?|sso|saml2?|authorize|callback|auth|cas)(?:[./;]|$)/i;
const secret = /(?:^|[_-])(?:passwd|ticket|sig|session|sessionid|sid|code|state|credential|authorization|auth|api[_-]?key|jwt|assertion|samlresponse|accesskeyid|redirect_uri)$|(?:token|password|signature|secret)$/i;

/** Use one policy for automatic visits, the star, pasted bookmarks and recently closed tabs. */
export function savedUrl(input: string): string | undefined {
  if (!input || input.length > budget.urlChars) return;
  const url = URL.parse(input);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.href.length > budget.urlChars) return;
  return privateAddress(url, 0) ? undefined : url.href;
}

export function agentUrl(input: string): string {
  return savedUrl(input) ?? diagnosticUrl(input);
}

/** Apply the same credential rules to hash routers and nested return URLs, including encoded keys. */
function privateAddress(url: URL, depth: number): boolean {
  if (url.username || url.password) return true;
  let path: string, fragment: string;
  try { path = decodeURIComponent(url.pathname); fragment = decodeURIComponent(url.hash.slice(1)); } catch { return true; }
  if (authPage.test(url.hostname + path) || authPage.test(fragment.split('?')[0]!)) return true;
  for (const params of [url.searchParams, new URLSearchParams(fragment.slice(fragment.indexOf('?') + 1))]) {
    for (const [key, value] of params) {
      if (secret.test(key)) return true;
      if (!value.includes('?') && !value.includes('#') && !value.includes('//')) continue;
      const nested = URL.parse(value, url.origin);
      if (!nested || depth >= 3 || privateAddress(nested, depth + 1)) return true;
    }
  }
  return false;
}

type Edit = Exclude<BrowserLibraryAction, { type: 'restore' }>;
type Entry = BrowserVisit & { closedAt?: number };

/** Single writer per plugin activation. Row order, deduplication and trimming survive a daemon restart. */
export class BrowserLibraryStore {
  private readonly db: DatabaseSync;
  private generation = 0;

  constructor(dir: string, private readonly changed: (change?: BrowserVisit | BrowserIcons) => void, private readonly error: PluginHost['error']) {
    const path = join(dir, 'library.sqlite');
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS targets (session TEXT PRIMARY KEY, server TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bookmarks (url TEXT UNIQUE, title TEXT, icon TEXT, position INTEGER);
      CREATE TABLE IF NOT EXISTS visits (url TEXT UNIQUE, title TEXT, icon TEXT, at INTEGER, sessionId TEXT, closedAt INTEGER);
      CREATE TEMP TRIGGER trim_visits AFTER INSERT ON visits BEGIN
        DELETE FROM visits WHERE rowid <= (SELECT rowid FROM visits ORDER BY rowid DESC LIMIT 1 OFFSET ${budget.history});
      END;
    `);
  }

  /** A selected execution machine must survive idle cleanup, restarts and disconnection. */
  target(session: string): string {
    return String(this.db.prepare('SELECT server FROM targets WHERE session=?').get(session)?.server ?? '');
  }

  selectTarget(session: string, server: string): void {
    if (!server) this.db.prepare('DELETE FROM targets WHERE session=?').run(session);
    else this.db.prepare('INSERT OR REPLACE INTO targets(session,server) VALUES (?,?)').run(session, server);
  }

  get revision(): number { return this.generation; }

  close(): void {
    this.generation++;
    this.db.close();
  }

  /** Resolve source titles with this viewer's permissions, only once per source in each snapshot. */
  message(context: PluginChannelContext, visit?: BrowserVisit): BrowserLibrary | { type: 'visit'; visit: BrowserVisit; limit: number } {
    const titles = new Map<string, string | undefined>();
    const forViewer = ({ url, title, icon, at, sessionId }: Entry): BrowserVisit => {
      if (sessionId && !titles.has(sessionId)) titles.set(sessionId, context.visibleSessionTitle?.(sessionId)?.slice(0, budget.titleChars));
      const sessionTitle = sessionId && titles.get(sessionId);
      return { url, title, at, ...(icon ? { icon } : {}), ...(sessionTitle ? { sessionId, sessionTitle } : {}) };
    };
    if (visit) return { type: 'visit', visit: forViewer(visit), limit: budget.history };
    const bookmarks = this.db.prepare('SELECT url,title,icon FROM bookmarks ORDER BY position').all()
      .map(({ url, title, icon }): BrowserSite => ({ url: String(url), title: String(title), ...(icon ? { icon: String(icon) } : {}) }));
    const rows = this.db.prepare('SELECT * FROM visits ORDER BY rowid DESC').all() as unknown as Entry[];
    const closed = rows.filter(row => row.closedAt).sort((a, b) => b.closedAt! - a.closedAt!)
      .slice(0, budget.closed).map(row => forViewer({ ...row, at: row.closedAt! }));
    return { type: 'library', bookmarks, history: rows.map(forViewer), closed };
  }

  visit(url: string, title: string, sessionId: string): void {
    if (savedUrl(url) !== url) return;
    const previous = this.db.prepare('SELECT closedAt,icon FROM visits WHERE url=?').get(url);
    const name = title.trim().slice(0, budget.titleChars) || new URL(url).host;
    const at = Date.now();
    const icon = previous?.icon ?? this.db.prepare('SELECT icon FROM bookmarks WHERE url=?').get(url)?.icon;
    const image = typeof icon === 'string' ? icon : undefined;
    const evictsClosed = !previous && this.db.prepare('SELECT closedAt FROM visits ORDER BY rowid DESC LIMIT 1 OFFSET ?').get(budget.history - 1)?.closedAt;
    this.db.prepare('INSERT OR REPLACE INTO visits(url,title,icon,at,sessionId) VALUES(?,?,?,?,?)')
      .run(url, name, image ?? null, at, sessionId);
    this.changed(previous?.closedAt || evictsClosed ? undefined : { url, title: name, at, sessionId, ...(image ? { icon: image } : {}) });
  }

  iconTargets(): string[] {
    return this.db.prepare('SELECT url FROM visits UNION SELECT url FROM bookmarks').all()
      .map(row => String(row.url)).filter(url => savedUrl(url) === url);
  }

  /** An icon can arrive after closing a tab. Never insert, reorder, or revive a deleted entry. */
  setIcons(icons: BrowserIcons['icons']): void {
    if (!icons.length) return;
    const visit = this.db.prepare('UPDATE visits SET icon=? WHERE url=? AND icon IS NOT ?');
    const bookmark = this.db.prepare('UPDATE bookmarks SET icon=? WHERE url=? AND icon IS NOT ?');
    const changed: BrowserIcons['icons'] = [];
    this.db.exec('BEGIN');
    try {
      for (const { url, icon } of icons) {
        const visits = visit.run(icon, url, icon).changes;
        const bookmarks = bookmark.run(icon, url, icon).changes;
        if (visits || bookmarks) changed.push({ url, icon });
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (changed.length) this.changed({ type: 'icons', icons: changed });
  }

  closed(url: string): void {
    if (!this.db.prepare('UPDATE visits SET closedAt=? WHERE url=?').run(Date.now(), url).changes) return;
    this.db.prepare('UPDATE visits SET closedAt=NULL WHERE rowid IN (SELECT rowid FROM visits WHERE closedAt IS NOT NULL ORDER BY closedAt DESC, rowid DESC LIMIT -1 OFFSET ?)').run(budget.closed);
    this.changed();
  }

  canRestore(url: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM visits WHERE url=? AND closedAt IS NOT NULL').get(url));
  }

  edit(action: Edit): void {
    if (action.type === 'clearHistory') {
      this.generation++;
      this.db.exec('DELETE FROM visits');
    } else {
      if (typeof action.url !== 'string' || !action.url.trim()) return;
      const url = savedUrl(withScheme(action.url));
      if (!url) throw this.error('BROWSER_INVALID_BOOKMARK', 'Use an HTTP or HTTPS address without sign-in credentials.', 400);
      switch (action.type) {
        case 'forget':
          this.generation++;
          this.db.prepare('DELETE FROM visits WHERE url=?').run(url);
          break;
        case 'unbookmark':
          this.db.prepare('DELETE FROM bookmarks WHERE url=?').run(url);
          break;
        case 'bookmark': {
          if (typeof action.title !== 'string') return;
          const title = action.title.trim().slice(0, budget.titleChars);
          if (this.db.prepare('SELECT 1 FROM bookmarks WHERE url=?').get(url)) {
            if (!title) return;
            this.db.prepare('UPDATE bookmarks SET title=? WHERE url=?').run(title, url);
          } else {
            const { count, position } = this.db.prepare('SELECT count(*) AS count, coalesce(max(position),-1)+1 AS position FROM bookmarks').get()!;
            if (Number(count) >= budget.bookmarks) throw this.error('BROWSER_BOOKMARK_LIMIT', `Bookmark limit reached (${budget.bookmarks}). Remove a bookmark first.`, 409);
            const site = this.db.prepare('SELECT title,icon FROM visits WHERE url=?').get(url);
            this.db.prepare('INSERT INTO bookmarks VALUES(?,?,?,?)').run(url, title || site?.title || new URL(url).host, site?.icon ?? null, position!);
          }
          break;
        }
        case 'moveBookmark': {
          const order = this.db.prepare('SELECT url FROM bookmarks ORDER BY position').all().map(row => String(row.url));
          if (!order.includes(url)) return;
          order.splice(order.indexOf(url), 1);
          const index = action.before === undefined ? order.length : order.indexOf(action.before);
          if (index < 0) return;
          order.splice(index, 0, url);
          this.db.prepare('UPDATE bookmarks SET position = (SELECT key FROM json_each(?) WHERE value=bookmarks.url)').run(JSON.stringify(order));
          break;
        }
      }
    }
    this.changed();
  }
}
