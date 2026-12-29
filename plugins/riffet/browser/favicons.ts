// Read only the hosted persistent profile's favicon mappings, never Chromium's browsing history.
import { constants, watch, type FSWatcher } from 'node:fs';
import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BROWSER_PLUGIN_BUDGET as budget } from '@contracts';
import type { BrowserLibraryStore } from './library.js';
import type { BrowserIcons } from './protocol.js';

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');

/** Both the browser's cache and a document-supplied canvas are untrusted. Only send a re-encoded PNG. */
export async function siteIcon(data: Buffer): Promise<string | undefined> {
  if (data.length > budget.iconInputBytes || !data.subarray(0, pngSignature.length).equals(pngSignature)) return;
  const { default: sharp } = await import('sharp');
  const image = sharp(data, { limitInputPixels: 256 * 256 });
  const png = await image.resize(32, 32, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
  const small = png.length <= budget.iconBytes ? png : await image.resize(16, 16).png().toBuffer();
  if (small.length <= budget.iconBytes) return 'data:image/png;base64,' + small.toString('base64');
}

// Chromium holds an exclusive SQLite lock even while idle. Copy a committed generation into a
// private directory and discard it on concurrent writes. Never open the live file with locking disabled.
async function cacheVersion(file: string) {
  const info = await stat(file, { bigint: true });
  if (!info.isFile() || !info.size || info.size > budget.iconCacheBytes) return;
  for (const suffix of ['-journal', '-wal']) {
    const sidecar = await stat(file + suffix).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (sidecar?.size) return;
  }
  return info.ino + ':' + info.ctimeNs + ':' + info.size;
}

async function readIcons(file: string, urls: string[]): Promise<BrowserIcons['icons']> {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const find = db.prepare(`
      SELECT b.id, b.image_data FROM icon_mapping m
      JOIN favicons f ON f.id=m.icon_id
      JOIN favicon_bitmaps b ON b.icon_id=f.id
      WHERE m.page_url=? AND f.icon_type=1 AND length(b.image_data) BETWEEN 1 AND ?
      ORDER BY abs(b.width-32), b.last_updated DESC LIMIT 1
    `);
    const decoded = new Map<number, string | undefined>();
    const icons: BrowserIcons['icons'] = [];
    for (const url of urls) {
      const row = find.get(url, budget.iconInputBytes);
      if (!row || !(row.image_data instanceof Uint8Array)) continue;
      const id = Number(row.id);
      if (!decoded.has(id)) decoded.set(id, await siteIcon(Buffer.from(row.image_data)).catch(() => undefined));
      const icon = decoded.get(id);
      if (icon) icons.push({ url, icon });
    }
    return icons;
  } finally { db.close(); }
}

/** One coalesced reader per profile. Chromium writes delayed changes (including dynamic icons) in batches. */
export class BrowserFavicons {
  private watcher?: FSWatcher;
  private pending?: Promise<void>;
  private dirty = false;
  private lastVersion?: string;
  private readonly requested = new Set<string>();
  private disposed = false;
  private readonly file: string;

  constructor(private readonly profile: string, private readonly library: BrowserLibraryStore) {
    this.file = join(profile, 'Default', 'Favicons');
  }

  watch(): void {
    this.stop();
    try {
      this.watcher = watch(join(this.profile, 'Default'), { persistent: false }, (_, name) => {
        if (name?.startsWith('Favicons')) void this.refresh();
      });
      this.watcher.on('error', () => this.stop());
    } catch { /* Some Chromium variants have no persistent icon database. */ }
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = undefined;
  }

  async dispose(): Promise<void> {
    this.stop();
    this.disposed = true;
    await this.pending;
  }

  refresh(url?: string): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (url && this.requested.size < budget.history) this.requested.add(url);
    this.dirty = true;
    return this.pending ??= this.drain();
  }

  private async drain(): Promise<void> {
    while (this.dirty && !this.disposed) {
      this.dirty = false;
      // The icon cache is optional. A missing, busy or incompatible database must not break navigation.
      await this.sync().catch(() => undefined);
    }
    this.pending = undefined;
  }

  private async sync(): Promise<void> {
    const revision = this.library.revision;
    const requested = [...this.requested];
    this.requested.clear();
    const version = await cacheVersion(this.file);
    if (!version || this.disposed) return;
    // Duplicate notifications for a single commit need no work. A new visit may already
    // exist in the same cache generation, so look up just that URL in that case.
    const urls = version === this.lastVersion ? requested : this.library.iconTargets();
    if (!urls.length) return;
    const dir = await mkdtemp(join(this.profile, '.icons-'));
    try {
      const snapshot = join(dir, 'Favicons');
      await copyFile(this.file, snapshot, constants.COPYFILE_FICLONE);
      if (await cacheVersion(this.file) !== version) return;
      const icons = await readIcons(snapshot, urls);
      if (this.disposed || revision !== this.library.revision) return;
      this.library.setIcons(icons);
      this.lastVersion = version;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
