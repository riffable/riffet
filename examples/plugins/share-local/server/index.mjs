// Minimal SharePublisher reference implementation (docs/SHARES.md, docs/PLUGINS.md).
//
// Share publishers run in-process (development link or `--trusted` install). This example copies
// each share package into `<directory>/<alias>/` and keeps expiry metadata under `.meta/`.

import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const ALIAS = /^[a-z0-9][a-z0-9-]{0,62}$/;
const DAY_MS = 86_400_000;

export default {
  activate(host) {
    const readConfig = () => {
      const directory = (host.settings().directory || '').trim();
      const publicBaseUrl = (host.settings().publicBaseUrl || '').trim().replace(/\/+$/, '');
      if (!directory || !isAbsolute(directory)) return { problem: 'Set an absolute output directory in plugin settings' };
      return { directory, publicBaseUrl };
    };

    const configured = () => {
      const config = readConfig();
      if ('problem' in config) throw host.error('SHARE_PLATFORM_UNAVAILABLE', config.problem, 400);
      return config;
    };

    const checkedAlias = alias => {
      if (!ALIAS.test(alias)) throw host.error('INVALID_SHARE_ALIAS', 'The share address is invalid', 400);
      return alias;
    };

    const pageUrl = (config, alias) => config.publicBaseUrl
      ? `${config.publicBaseUrl}/${alias}/index.html`
      : `file://${join(config.directory, alias, 'index.html')}`;

    const metaPath = (config, alias) => join(config.directory, '.meta', `${alias}.json`);

    async function readMeta(config, alias) {
      try {
        const parsed = JSON.parse(await readFile(metaPath(config, alias), 'utf8'));
        if (parsed && typeof parsed.hash === 'string' && Number.isFinite(Date.parse(parsed.expiresAt))) return parsed;
      } catch { /* absent */ }
      return undefined;
    }

    async function purge(config, alias) {
      await rm(join(config.directory, alias), { recursive: true, force: true });
      await rm(metaPath(config, alias), { force: true });
    }

    return {
      sharePublisher: {
        label: 'Local directory',
        audience: 'Anyone with access to the directory',
        publicUrl(alias) {
          const config = configured();
          checkedAlias(alias);
          return pageUrl(config, alias);
        },
        async capability() {
          const config = readConfig();
          if ('problem' in config) return { available: false, reason: 'unavailable', message: config.problem };
          try {
            const info = await stat(config.directory);
            if (!info.isDirectory()) return { available: false, reason: 'unavailable', message: 'Configured path is not a directory' };
            return { available: true, username: 'local' };
          } catch {
            return { available: false, reason: 'unavailable', message: 'Output directory does not exist' };
          }
        },
        async deploy(directory, alias, expiryDays, identity, override) {
          const config = configured();
          checkedAlias(alias);
          const manifest = JSON.parse(await readFile(join(directory, 'share-manifest.json'), 'utf8'));
          if (typeof manifest?.hash !== 'string' || !manifest.hash) throw host.error('SHARE_PLATFORM_UNAVAILABLE', 'The share package has no content hash', 400);
          const existing = await readMeta(config, alias);
          if (!override && existing && Date.parse(existing.expiresAt) > Date.now()) {
            throw host.error('SHARE_ALIAS_EXISTS', 'The share address already exists', 409);
          }
          const target = join(config.directory, alias);
          await rm(target, { recursive: true, force: true });
          await mkdir(join(config.directory, '.meta'), { recursive: true });
          await cp(directory, target, { recursive: true });
          const expiresAt = new Date(Date.now() + expiryDays * DAY_MS).toISOString();
          const meta = { alias, hash: manifest.hash, expiresAt, username: identity.username };
          await writeFile(metaPath(config, alias), JSON.stringify(meta, null, 2));
          return { id: alias, url: pageUrl(config, alias), expiresAt };
        },
        async find(alias) {
          const config = configured();
          checkedAlias(alias);
          const meta = await readMeta(config, alias);
          if (!meta) return undefined;
          if (Date.parse(meta.expiresAt) <= Date.now()) {
            await purge(config, alias);
            return undefined;
          }
          return { id: alias, url: pageUrl(config, alias), expiresAt: meta.expiresAt };
        },
        async remove(previewId) {
          const config = configured();
          checkedAlias(previewId);
          await purge(config, previewId);
        },
        async verify(alias, hash) {
          try {
            const config = configured();
            checkedAlias(alias);
            const meta = await readMeta(config, alias);
            if (!meta || meta.hash !== hash || Date.parse(meta.expiresAt) <= Date.now()) return false;
            const manifest = JSON.parse(await readFile(join(config.directory, alias, 'share-manifest.json'), 'utf8'));
            return manifest?.hash === hash;
          } catch {
            return false;
          }
        },
      },
    };
  },
};
