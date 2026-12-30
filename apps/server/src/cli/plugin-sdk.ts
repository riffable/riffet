import { mkdir, readdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import contracts from '../../../../packages/contracts/package.json' with { type: 'json' };
import api from '../../../../packages/plugin-api/package.json' with { type: 'json' };
import web from '../../../../packages/plugin-web/package.json' with { type: 'json' };
import type { PluginPackageManifest } from '../../../../packages/plugin-api/src/tooling.js';
import { writeFiles } from '../plugins-host/archive.js';
import { entry, installRoot } from './context.js';

const sdk = join(installRoot, 'dist/plugin-sdk');

async function emptyTarget(directory: string) {
  const root = resolve(directory);
  await mkdir(root, { recursive: true });
  if ((await readdir(root)).length) throw new Error(`${root} is not empty`);
  return root;
}

// Resolve only the versions this host was built with. No registry lookup or package scripts.
async function archives(packages: { name: string; version: string }[]) {
  return Promise.all(packages.map(async ({ name, version }) => {
    const path = `${name.slice(1).replace('/', '-')}-${version}.tgz`;
    const data = await readFile(join(sdk, path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      const hint = entry.endsWith('.ts') ? 'Run pnpm build:plugin-sdk in the Riffet checkout.' : 'Reinstall Riffet.';
      throw new Error(`Missing SDK archive ${path}. ${hint}`);
    });
    return { name, path, data, executable: false };
  }));
}

export async function exportPluginSdk(directory: string) {
  const root = await emptyTarget(directory);
  const files = await archives([contracts, api, web]);
  await writeFiles(root, files);
  return files.map(file => join(root, file.path));
}

interface Template { manifest: PluginPackageManifest; source: string }

async function speechExample(): Promise<Template> {
  const root = entry.endsWith('.ts') ? join(installRoot, 'packages/plugin-api/templates/speech') : join(sdk, 'speech-provider');
  return {
    manifest: JSON.parse(await readFile(join(root, 'riffet-plugin.json'), 'utf8')),
    source: await readFile(join(root, 'server/index.mjs'), 'utf8'),
  };
}

function basic(id: PluginPackageManifest['id'], name: string): Template {
  return {
    manifest: {
      id, name, vendor: 'Local', apiVersion: 1, version: '1.0.0', defaultEnabled: false,
      hostApi: { server: '^1' }, activation: ['startup'], entries: { server: 'server/index.mjs' },
    },
    source: `import { readFileSync } from 'node:fs';

const manifest = JSON.parse(readFileSync(new URL('../riffet-plugin.json', import.meta.url), 'utf8'));

/** @type {import('@riffet/plugin-api').Plugin} */
export default {
  manifest,
  async activate(host, scope) {
    return {};
  },
};
`,
  };
}

export async function initPlugin(directory: string, template = 'basic'): Promise<string> {
  if (!directory) throw new Error('init needs a directory');
  if (template !== 'basic' && template !== 'speech') throw new Error('--template must be basic or speech');
  const root = await emptyTarget(directory);
  const name = basename(root);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 58).replace(/^-|-$/g, '');
  const id = `local.${slug || 'plugin'}` as const;
  const { manifest, source } = template === 'speech' ? await speechExample() : basic(id, name);
  const files = (await archives([contracts, api])).map(file => ({ ...file, path: `vendor/${file.path}` }));
  const deps = Object.fromEntries(files.map(file => [file.name, `file:${file.path}`]));
  const metadata = {
    name: id, private: true, type: 'module',
    scripts: { check: 'riffet-plugin check --source', pack: 'riffet-plugin pack', dev: 'riffet-plugin dev' },
    devDependencies: { ...deps, '@types/node': '^22' },
  };
  const text = (path: string, value: string) => ({ path, data: Buffer.from(value), executable: false });
  await writeFiles(root, [
    ...files,
    text('server/index.mjs', source),
    text('riffet-plugin.json', JSON.stringify({ ...manifest, id }, null, 2) + '\n'),
    text('package.json', JSON.stringify(metadata, null, 2) + '\n'),
    text('.gitignore', 'node_modules/\ndist/\n'),
  ]);
  return root;
}
