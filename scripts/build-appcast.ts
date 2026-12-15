// Rebuild both update feeds from published GitHub releases and their tags on each Pages deployment.
//
//   tsx scripts/build-appcast.ts <site dir>     writes appcast.xml, android.json and android/<version>/*.md
//
// A release contributes a Mac item when it carries Riffet-<version>.appcast.json, written and signed by
// apps/macos/scripts/release.sh next to the Riffet-<version>.zip it describes. A prerelease is a beta:
// its item is in the `beta` channel, which only apps that allow it see. Release notes come from the
// release body, which scripts/release.mjs writes as the English notes followed by one
// <details><summary>LANGUAGE</summary> block per translation; each becomes a localized description.
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { parse as parseToml, type TomlTable } from 'smol-toml';
import { UPDATE_CHECK_BUDGET } from '../packages/contracts/src/budgets.js';

const repository = process.env.GITHUB_REPOSITORY ?? 'riffable/riffet';
const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
/** Keep older entries for release notes and devices below a new OS requirement. */
const KEEP = 20;
const LANGUAGES: Record<string, string> = { '简体中文': 'zh-Hans' };

interface Asset { name: string; browser_download_url: string; size: number; digest: string | null }
interface Release { tag_name: string; draft: boolean; prerelease: boolean; published_at: string | null; body: string | null; html_url: string; assets: Asset[] }
interface Entry { version: string; shortVersion: string; build: string; minimumSystemVersion: string; file: string; length: number; edSignature: string }

async function github<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return await response.json() as T;
}

function entryOf(value: unknown, name: string): Entry {
  const entry = value as Partial<Entry>;
  const text = (key: keyof Entry) => typeof entry[key] === 'string' && entry[key] !== '';
  if (!text('version') || !text('shortVersion') || !/^\d+$/.test(String(entry.build)) || !text('minimumSystemVersion')
    || !text('file') || !Number.isSafeInteger(entry.length) || !text('edSignature')) throw new Error(`${name}: incomplete appcast entry`);
  return entry as Entry;
}

/** { 'en': markdown, 'zh-Hans': markdown, … } from a release body written by scripts/release.mjs. */
function notesOf(body: string): Record<string, string> {
  const blocks = /<details>\s*<summary>([^<]+)<\/summary>([\s\S]*?)<\/details>/g;
  const notes: Record<string, string> = { en: body.replace(blocks, '').trim() };
  for (const [, label, text] of body.matchAll(blocks)) {
    const language = LANGUAGES[label.trim()];
    if (language) notes[language] = text.trim();
  }
  return notes;
}

/** Only the list explicitly written for Android. Leave old, unsectioned releases alone. */
function androidNotes(notes: Record<string, string>) {
  const mobileNotes: Record<string, string[]> = {};
  const summary: Record<string, string[]> = {};
  for (const [language, markdown] of Object.entries(notes)) {
    if (!markdown.includes('### Android')) continue;
    const blocks = unified().use(remarkParse).parse(markdown).children;
    const heading = blocks.findIndex(node => node.type === 'heading' && node.depth === 3
      && node.children.length === 1 && node.children[0].type === 'text' && node.children[0].value === 'Android');
    const list = blocks[heading + 1];
    if (heading < 0 || list?.type !== 'list' || list.ordered) continue;
    const items = list.children.flatMap(item => {
      const first = item.children[0];
      const text = first?.type === 'paragraph' && first.children.length === 1 ? first.children[0] : null;
      return text?.type === 'text' ? [text.value.trim()] : [];
    });
    if (!items.length) continue;
    mobileNotes[language] = items;
    summary[language] = items.filter(text => text.length <= (language === 'en' ? 100 : 50)).slice(0, 5);
  }
  if (Object.keys(mobileNotes).length) return { summary, mobileNotes };
}

// Android's Gradle build gets these values from the same files. Pages checks out the full history
// so even older APKs need no additional sidecar or download.
function androidEntry(release: Release) {
  const tag = release.tag_name;
  if (!/^v\d+\.\d+\.\d+(?:-beta\.[1-9]\d*)?$/.test(tag)) return;
  if (!release.published_at || release.draft) return;
  const version = tag.slice(1);
  const asset = release.assets.find(({ name }) => name === `Riffet-${version}.apk`);
  if (!asset) return;
  const read = (path: string) => execFileSync('git', ['show', `refs/tags/${tag}:${path}`], { encoding: 'utf8' });
  const { version: versionName, buildNumber: versionCode } = JSON.parse(read('package.json'));
  const catalog = parseToml(read('apps/mobile/gradle/libs.versions.toml'));
  const minSdk = Number((catalog.versions as TomlTable).androidMinSdk);
  const sha256 = /^sha256:([a-f0-9]{64})$/.exec(asset.digest ?? '')?.[1];
  if (versionName !== version || release.prerelease !== version.includes('-beta.')
    || !Number.isSafeInteger(versionCode) || versionCode <= 0 || !Number.isSafeInteger(minSdk) || minSdk <= 0
    || !sha256 || !Number.isSafeInteger(asset.size) || asset.size <= 0
    || asset.browser_download_url !== `https://github.com/${repository}/releases/download/${tag}/${asset.name}`) {
    throw new Error(`${tag}: inconsistent Android release metadata`);
  }
  const channel = release.prerelease ? 'beta' as const : 'stable' as const;
  const apk = { url: asset.browser_download_url, size: asset.size, sha256 };
  return { body: release.body, entry: { versionName, versionCode, minSdk, channel, publishedAt: release.published_at, apk } };
}

async function writeAndroidFeed(out: string, releases: Release[]) {
  const builds = releases.map(androidEntry).filter(build => build !== undefined)
    .sort((a, b) => b.entry.versionCode - a.entry.versionCode);
  // Keep maintenance releases. Only the device knows which newer branches it can install.
  const kept = { stable: 0, beta: 0 };
  const entries = [];
  for (const { entry, body } of builds) {
    if (kept[entry.channel]++ >= KEEP) continue;
    const dir = join(out, 'android', entry.versionName);
    const notes = notesOf(body ?? '');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'en.md'), notes.en);
    await writeFile(join(dir, 'zh-Hans.md'), notes['zh-Hans'] || notes.en);
    const details = androidNotes(notes);
    // Reserve a share of the client's read limit for each item in both channels and the envelope.
    // An unusually large Android section still has its summary and the full Markdown file.
    const withNotes = { ...entry, ...details };
    entries.push(Buffer.byteLength(JSON.stringify(withNotes)) <= UPDATE_CHECK_BUDGET.changelogBytes / (2 * KEEP + 1)
      ? withNotes : { ...entry, summary: details?.summary });
  }
  await writeFile(join(out, 'android.json'), JSON.stringify({ releases: entries }) + '\n');
  console.log(`${out}/android.json: ${entries.length} entries`);
}

const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// Raw HTML in the notes is dropped (react-markdown's default), so the CDATA only ever holds rendered Markdown.
const html = (markdown: string) => renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm] }, markdown)).replaceAll(']]>', ']]&gt;');

function item(release: Release, entry: Entry, url: string): string {
  const notes = notesOf(release.body ?? '');
  const descriptions = Object.entries(notes).filter(([, text]) => text)
    .map(([language, text]) => `      <description xml:lang="${language}"><![CDATA[${html(text)}]]></description>`);
  return [
    '    <item>',
    `      <title>Riffet ${escape(entry.version)}</title>`,
    `      <pubDate>${new Date(release.published_at!).toUTCString()}</pubDate>`,
    `      <link>${escape(release.html_url)}</link>`,
    `      <sparkle:version>${escape(entry.build)}</sparkle:version>`,
    `      <sparkle:shortVersionString>${escape(entry.version)}</sparkle:shortVersionString>`,
    `      <sparkle:minimumSystemVersion>${escape(entry.minimumSystemVersion)}</sparkle:minimumSystemVersion>`,
    ...(release.prerelease ? ['      <sparkle:channel>beta</sparkle:channel>'] : []),
    ...descriptions,
    `      <enclosure url="${escape(url)}" length="${entry.length}" type="application/octet-stream" sparkle:edSignature="${escape(entry.edSignature)}"/>`,
    '    </item>',
  ].join('\n');
}

async function main(): Promise<void> {
  const out = process.argv[2];
  if (!out || process.argv.length !== 3) throw new Error('usage: tsx scripts/build-appcast.ts <site dir>');
  const releases = await github<Release[]>(`https://api.github.com/repos/${repository}/releases?per_page=100`);
  const items: Array<{ build: number; xml: string }> = [];
  for (const release of releases) {
    if (release.draft || !release.published_at) continue;
    const sidecar = release.assets.find(({ name }) => name.endsWith('.appcast.json'));
    if (!sidecar) continue;
    const entry = entryOf(await github<unknown>(sidecar.browser_download_url), `${release.tag_name}/${sidecar.name}`);
    const archive = release.assets.find(({ name }) => name === entry.file);
    if (!archive) throw new Error(`${release.tag_name}: ${sidecar.name} names ${entry.file}, which the release does not carry`);
    items.push({ build: Number(entry.build), xml: item(release, entry, archive.browser_download_url) });
  }
  items.sort((a, b) => b.build - a.build);
  const xml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">',
    '  <channel>',
    '    <title>Riffet</title>',
    `    <link>https://github.com/${repository}/releases</link>`,
    ...items.slice(0, KEEP).map(({ xml }) => xml),
    '  </channel>',
    '</rss>',
    '',
  ].join('\n');
  await mkdir(resolve(out), { recursive: true });
  await writeFile(join(resolve(out), 'appcast.xml'), xml);
  console.log(`${out}/appcast.xml: ${Math.min(items.length, KEEP)} items`);
  await writeAndroidFeed(resolve(out), releases);
}

main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
