// Builds the public site: a copy of site/, the features page generated from the READMEs (scripts/site-features.ts),
// and the plugin index the marketplace page and every Riffet read (docs/PLUGINS.md「插件市场」).
//
//   pnpm build:site [--out dist/site] [--published <index url>|none]
//
// A record in site/plugins/registry/<id>.json is one of
//   { "path": "examples/plugins/echo" }                       a package in this repository, packed here,
//   { "id", "source", "license"?, "releases": { "repository", "tag", "readme"? } }
// every GitHub release tagged <tag>/v<x.y.z> in one of this organisation's repositories, so a new version needs no
// change here, or
//   { "id", "source", "readme"?, "license"?, "versions": [{ "version", "date", "archive", "integrity" }] }
// a package released elsewhere, its versions pinned. Every archive is read the way an install reads it and must have the
// integrity its record pins; the index then vouches for exactly those files. Built-in plugins are listed
// from plugins/index.ts so the page can say they ship with Riffet. A release the published index (by default
// the public one) already lists must keep its content: a changed package needs a new version.
// Pages replaces the whole site, so older archives and their index entries are carried forward.

import { execFileSync } from 'node:child_process';
import { copyFile, cp, mkdir, rm } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { assetsOf, buildRegistry, writeIndex, type ExternalRecord, type IndexEntry, type PathRecord } from '../apps/server/src/plugins-host/index-builder.js';
import { satisfies } from '../packages/contracts/src/semver.js';
import { builtinPlugins } from '../plugins/index.js';
import { DEFAULT_PLUGIN_INDEX } from '../apps/server/src/plugins-host/market.js';
import { buildFeatures } from './site-features.js';

const root = resolve(import.meta.dirname, '..');
const outFlag = process.argv.indexOf('--out');
const out = resolve(root, outFlag >= 0 ? process.argv[outFlag + 1]! : 'dist/site');
const publishedFlag = process.argv.indexOf('--published');
const published = publishedFlag >= 0 ? process.argv[publishedFlag + 1]! : DEFAULT_PLUGIN_INDEX;
const repository = 'https://github.com/riffable/riffet';
const registry = join(root, 'site/plugins/registry');
const featuresTemplate = join(root, 'site/features/template.html');
const pluginsDir = join(out, 'plugins');

const gitDate = (path: string) => execFileSync('git', ['log', '-1', '--format=%ad', '--date=short', '--', path], { cwd: root, encoding: 'utf8' }).trim() || new Date().toISOString().slice(0, 10);

/** The page shows HTML made here from the README Markdown: raw HTML dropped, only safe link protocols kept (react-markdown's defaults). Clients render the Markdown with their own renderer. */
const html = (readme: string) => renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm], urlTransform: defaultUrlTransform }, readme));

interface ReleasesRecord { id: string; source: string; license?: string; releases: { repository: string; tag: string; readme?: string } }
interface GitHubRelease { tag_name: string; draft: boolean; prerelease: boolean; published_at: string | null; body: string | null; assets: Array<{ name: string; browser_download_url: string }> }

const githubToken = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
const releaseLists = new Map<string, Promise<GitHubRelease[]>>();
/** Every release of a repository, read once per build. */
function releasesOf(repo: string): Promise<GitHubRelease[]> {
  let list = releaseLists.get(repo);
  if (!list) {
    list = (async () => {
      const all: GitHubRelease[] = [];
      for (let page = 1; ; page++) {
        const response = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}`, { headers: { accept: 'application/vnd.github+json', ...(githubToken ? { authorization: `Bearer ${githubToken}` } : {}) } });
        if (!response.ok) throw new Error(`${repo} releases: HTTP ${response.status}`);
        const batch = await response.json() as GitHubRelease[];
        all.push(...batch);
        if (batch.length < 100) return all;
      }
    })();
    releaseLists.set(repo, list);
  }
  return list;
}

/** A `releases` record as the pinned record it stands for. The integrity is the one the release workflow wrote into the
 * release notes; the build then checks the archive against it and the published index, as for any pinned record. Only
 * this organisation's repositories are trusted to add versions without review; others pin theirs. */
async function fromReleases(name: string, record: ReleasesRecord): Promise<ExternalRecord> {
  const { repository: repo, tag, readme } = record.releases;
  if (!/^riffable\/[\w.-]+$/.test(repo ?? '')) throw new Error(`${name}: releases are only read from riffable repositories; list the versions instead`);
  if (!tag) throw new Error(`${name}: releases.tag is missing`);
  const prefix = `${tag}/v`;
  const versions = (await releasesOf(repo)).filter(item => !item.draft && !item.prerelease && item.tag_name.startsWith(prefix)).map(item => {
    const version = item.tag_name.slice(prefix.length), file = `${record.id}-${version}.tgz`;
    const asset = item.assets.find(candidate => candidate.name === file);
    const integrity = item.body?.match(/^Integrity: `(sha256-[0-9a-f]{64})`$/m)?.[1];
    if (!asset) throw new Error(`${name}: release ${item.tag_name} has no ${file}`);
    if (!integrity) throw new Error(`${name}: release ${item.tag_name} states no integrity`);
    return { version, date: (item.published_at ?? new Date().toISOString()).slice(0, 10), archive: asset.browser_download_url, integrity };
  }).sort((a, b) => a.version === b.version ? 0 : satisfies(a.version, `>${b.version}`) ? -1 : 1);
  if (!versions.length) throw new Error(`${name}: ${repo} has no release tagged ${prefix}<version>`);
  return {
    id: record.id, source: record.source, ...(record.license ? { license: record.license } : {}),
    ...(readme ? { readme: `https://raw.githubusercontent.com/${repo}/${tag}/v${versions[0]!.version}/${readme}` } : {}), versions,
  };
}

async function builtin(): Promise<IndexEntry[]> {
  return Promise.all(builtinPlugins.map(async plugin => {
    const manifest = JSON.parse(JSON.stringify(plugin.manifest)) as Record<string, any>;
    const name = manifest.id.split('.').pop();
    const samples: Record<string, string> = {};
    // Avatar styles are generated: the page shows one sample of each.
    if (manifest.contributes?.avatarStyles?.length) {
      const provided = await plugin.activate({} as never, {} as never) as { avatarStyles?: Record<string, { generate(input: object): string | Promise<string> }> };
      for (const style of manifest.contributes.avatarStyles) {
        const generate = provided.avatarStyles?.[style.id];
        if (generate) samples[style.id] = await generate.generate({ seed: 'riffet', size: 96, ink: '#15171a', paper: '#eae7e1', name: 'Riffet' });
      }
    }
    return {
      id: manifest.id, origin: 'builtin', source: `${repository}/tree/main/plugins/riffet/${name}`, license: 'Apache-2.0', manifest,
      assets: await assetsOf(pluginsDir, manifest, () => undefined, samples), versions: [{ version: manifest.version, date: gitDate(`plugins/riffet/${name}`) }],
    } satisfies IndexEntry;
  }));
}

const SITE_ASSETS: Array<[string, string]> = [
  ['docs/assets/testflight-qr.svg', 'testflight-qr.svg'],
];

async function copySiteAssets(): Promise<void> {
  const assetsDir = join(out, 'assets');
  await mkdir(assetsDir, { recursive: true });
  await Promise.all(SITE_ASSETS.map(([from, name]) => copyFile(join(root, from), join(assetsDir, name))));
}

async function main(): Promise<void> {
  await rm(out, { recursive: true, force: true });
  await cp(join(root, 'site'), out, { recursive: true, filter: source => !source.startsWith(registry) && source !== featuresTemplate });
  await copySiteAssets();
  const features = await buildFeatures(root, out);
  console.log(`${out}/features: ${features.summary}`);
  await mkdir(pluginsDir, { recursive: true });
  const plugins = await buildRegistry({
    registry, out: pluginsDir, published, carryForward: true, strictPublished: true,
    directory: (record: PathRecord, name) => {
      const directory = resolve(root, record.path);
      if (relative(root, directory).startsWith('..')) throw new Error(`${name}: path must be inside this repository`);
      return directory;
    },
    describe: record => ({ source: `${repository}/tree/main/${record.path}`, date: gitDate(record.path), readmeBase: `${repository}/blob/main/${record.path}/` }),
    html,
    record: async (name, record) => 'releases' in record ? fromReleases(name, record as unknown as ReleasesRecord) : undefined,
  });
  const builtins = await builtin();
  const seen = new Set(plugins.map(entry => entry.id));
  for (const entry of builtins) { if (seen.has(entry.id)) throw new Error(`${entry.id} is listed twice`); seen.add(entry.id); }
  await writeIndex(pluginsDir, { plugins: [...plugins, ...builtins], page: './' });
  console.log(`${out}: ${plugins.length + builtins.length} plugins`);
}

main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
