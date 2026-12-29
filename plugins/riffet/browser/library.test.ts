import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { afterAll, expect, it } from 'vitest';
import type { PluginChannelContext, PluginHost } from '@riffet/plugin-api';
import { BrowserFavicons } from './favicons.js';
import { Browsers } from './browsers.js';
import { liveChannel } from './live.js';
import { BrowserLibraryStore } from './library.js';
import type { BrowserLiveServerMessage } from './protocol.js';

const host = {
  settings: () => ({}),
  error: (code: string, message: string) => Object.assign(new Error(message), { code }),
} as unknown as PluginHost;
const dir = mkdtempSync(join(tmpdir(), 'browser-library-'));
const context: PluginChannelContext = { sessionId: 'source', canChat: true, signal: new AbortController().signal, visibleSessionTitle: id => id === 'source' ? 'Project' : undefined };
const url = 'https://example.org/guide';
const other = 'https://example.org/notes';
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

it('keeps bookmarks in order across restarts, deduplicates visits and forgets closed pages with history', () => {
  const open = () => new BrowserLibraryStore(dir, () => {}, host.error);
  const db = open();
  try {
    db.visit(url, 'Guide', 'source');
    db.edit({ type: 'bookmark', url, title: '' });
    db.edit({ type: 'bookmark', url: 'example.org/notes', title: 'Notes' });
    db.edit({ type: 'moveBookmark', url: other, before: url });
    db.visit(other, 'Notes', 'source');
    db.visit(url, 'Updated', 'hidden');
    db.closed(url);
  } finally { db.close(); }
  const restored = open();
  try {
    const snapshot = restored.message(context);
    expect(snapshot).toMatchObject({
      bookmarks: [{ url: other, title: 'Notes' }, { url, title: 'Guide' }],
      history: [{ url, title: 'Updated' }, { url: other, sessionTitle: 'Project', sessionId: 'source' }],
      closed: [{ url }],
    });
    expect(JSON.stringify(snapshot)).not.toContain('hidden');
    restored.edit({ type: 'forget', url });
    expect(restored.canRestore(url)).toBe(false);
    restored.edit({ type: 'clearHistory' });
    expect(restored.message(context)).toMatchObject({ history: [], closed: [], bookmarks: [{ url: other }, { url }] });
  } finally { restored.close(); }
});

it('shares visits with authorized viewers only and keeps sign-in URLs out of both lists', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'browser-live-'));
  const browsers = new Browsers(host, directory);
  const channel = liveChannel(browsers, host);
  const connect = (canChat: boolean) => {
    const messages: BrowserLiveServerMessage[] = [];
    const handler = channel.open({ ...context, canChat }, {
      bufferedAmount: 0, close() {},
      send(data) { if (typeof data === 'string') messages.push(JSON.parse(data)); },
    });
    return { messages, handler };
  };
  try {
    const viewer = connect(true), restricted = connect(false);
    const returning = (target: string) => url + '?next=' + encodeURIComponent(target);
    for (const unsafe of [
      'https://user:pass@example.org/', url + '?access_token=x', url + '#/page?ticket=x',
      url + '?X-Amz-Signature=x', returning('/test?access_token=x'), returning('/test?%63ode=x'),
      returning('https://user:pass@example.org/'), returning(returning('/page#token=x')),
      'https://example.org/login', 'file:///tmp/local',
    ]) {
      browsers.library.visit(unsafe, 'private', 'other');
      expect(() => browsers.library.edit({ type: 'bookmark', url: unsafe, title: '' })).toThrow();
    }
    browsers.library.visit(url, 'Guide', 'other');
    browsers.library.setIcons([{ url, icon: 'saved' }]);
    browsers.library.setIcons([{ url, icon: 'saved' }]);
    expect(viewer.messages.filter(message => message.type === 'icons')).toEqual([{ type: 'icons', icons: [{ url, icon: 'saved' }] }]);
    restricted.handler?.message?.(JSON.stringify({ type: 'clearHistory' }), false);
    await Promise.resolve();
    expect(viewer.messages.filter(message => message.type === 'visit')).toMatchObject([{ visit: { url } }]);
    expect(restricted.messages.every(message => message.type === 'state')).toBe(true);
    expect(browsers.library.message(context)).toMatchObject({ history: [{ url }], bookmarks: [] });
  } finally { await browsers.dispose(); rmSync(directory, { recursive: true, force: true }); }
});

it('hydrates only known URLs from Chromium bitmaps, preserving the query, visit order and deletions', async () => {
  const profile = join(dir, 'cache');
  const page = url + '?';
  mkdirSync(join(profile, 'Default'), { recursive: true });
  const db = new DatabaseSync(join(profile, 'Default', 'Favicons'));
  const pixels = await sharp({ create: { width: 32, height: 32, channels: 4, background: 'red' } }).png().toBuffer();
  try {
    db.exec(`
      CREATE TABLE icon_mapping(page_url TEXT, icon_id INTEGER);
      CREATE TABLE favicons(id INTEGER PRIMARY KEY, url TEXT, icon_type INTEGER);
      CREATE TABLE favicon_bitmaps(id INTEGER PRIMARY KEY, icon_id INTEGER, width INTEGER, image_data BLOB, last_updated INTEGER);
      INSERT INTO favicons VALUES(1,'https://cdn.example.net/image.svg',1);
      INSERT INTO icon_mapping VALUES('https://example.org/unvisited',1);
    `);
    db.prepare('INSERT INTO icon_mapping VALUES(?,1)').run(page);
    db.prepare('INSERT INTO favicon_bitmaps VALUES(1,1,32,?,0)').run(pixels);
  } finally { db.close(); }
  const store = new BrowserLibraryStore(profile, () => {}, host.error);
  const reader = new BrowserFavicons(profile, store);
  try {
    store.visit(page, 'Saved', 'source');
    store.closed(page);
    store.visit(url, 'Other', 'source');
    store.edit({ type: 'bookmark', url: page, title: 'Custom' });
    await reader.refresh();
    const icon = expect.stringMatching(/^data:image\/png;base64,/);
    expect(store.message(context)).toMatchObject({
      bookmarks: [{ url: page, title: 'Custom', icon }],
      history: [{ url }, { url: page, icon, sessionTitle: 'Project' }],
      closed: [{ url: page, icon }],
    });
    const snapshot = store.message(context);
    if (snapshot.type === 'library') expect(snapshot.history[0]?.icon).toBeUndefined();
    store.edit({ type: 'forget', url: page });
    store.setIcons([{ url: page, icon: 'late' }]);
    expect(store.message(context)).toMatchObject({ history: [{ url }], closed: [] });
  } finally { await reader.dispose(); store.close(); }
});
