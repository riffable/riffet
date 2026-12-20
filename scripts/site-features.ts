// The site's features page, built from the Features part of README.md and README.zh-CN.md (from「Features」up to
// 「Architecture」). The READMEs stay the only source; this reshapes them into site/features/template.html.
// The README recordings are animated WebP (or GIF); when ffmpeg is available they transcode to compact H.264 MP4s
// with static WebP poster frames so both /features/ and the homepage load lazily without shipping 60MB+ of WebP.

import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import sharp from 'sharp';
import { unified } from 'unified';

const run = promisify(execFile);
const repository = 'https://github.com/riffable/riffet';

type Node = { type: string; depth?: number; value?: string; children?: Node[]; position?: { start: { offset?: number }; end: { offset?: number } } };
type Item = { name: string; html: string; id?: string };
type Block =
  | { kind: 'items'; items: Item[] }
  | { kind: 'reel'; dark: string; light: string; alt: string }
  | { kind: 'code'; text: string }
  | { kind: 'table' | 'prose'; html: string };
type Section = { title: string; raw: string; blocks: Block[] };

const parse = (src: string) => unified().use(remarkParse).use(remarkGfm).parse(src) as Node;
const text = (node: Node): string => node.value ?? (node.children ?? []).map(text).join('');
const slug = (s: string) => s.toLowerCase().replace(/[`*_]/g, '').replace(/\(.*?\)/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const githubAnchor = (s: string) => s.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-');
const slice = (src: string, a: Node, b: Node = a) => src.slice(a.position!.start.offset, b.position!.end.offset);

function read(src: string, anchors: Map<string, string>): Section[] {
  const kids = parse(src).children ?? [];
  const start = kids.findIndex(n => n.type === 'heading' && n.depth === 2 && /^(Features|功能)$/.test(text(n)));
  const end = kids.findIndex((n, i) => i > start && n.type === 'heading' && n.depth === 2 && /^(Architecture|架构)$/.test(text(n)));
  if (start < 0 || end < 0) throw new Error('README: the Features or Architecture heading is missing');
  const md = (s: string) => renderToStaticMarkup(createElement(Markdown, {
    remarkPlugins: [remarkGfm],
    // Links leave the README: files go to GitHub, headings to this page's own sections.
    urlTransform: (url: string) => url.startsWith('#') ? '#' + (anchors.get(decodeURIComponent(url.slice(1))) ?? url.slice(1))
      : /^[a-z]+:/i.test(url) ? url : `${repository}/blob/main/${url.replace(/^\.\//, '')}`,
  }, s));
  const inline = (s: string) => md(s).replace(/^<p>|<\/p>$/g, '');
  const sections: Section[] = []; let cur: Section | null = null;
  for (const n of kids.slice(start + 1, end)) {
    if (n.type === 'heading' && (n.depth === 3 || n.depth === 2)) {
      const t = text(n), m = t.match(/^(\d+)\s*·\s*(.*)$/);
      cur = { title: m ? m[2]! : t, raw: t, blocks: [] }; sections.push(cur); continue;
    }
    if (!cur || n.type === 'thematicBreak') continue;
    const children = n.children ?? [];
    if (n.type === 'list' && children.every(li => li.children?.[0]?.children?.[0]?.type === 'strong')) {
      cur.blocks.push({ kind: 'items', items: children.map(li => {
        const p = li.children![0]!, strong = p.children![0]!;
        const rest = slice(src, p).slice(slice(src, strong).length).replace(/^\s*[：:]\s*/, '');
        const more = li.children!.length > 1 ? '\n\n' + slice(src, li.children![1]!, li.children!.at(-1)!) : '';
        return { name: text(strong), html: inline(rest + more) };
      }) });
    } else if (n.type === 'html' && n.value!.includes('<picture')) {
      const dark = n.value!.match(/media="\(prefers-color-scheme: dark\)" srcset="([^"]+)"/)?.[1];
      const light = n.value!.match(/media="\(prefers-color-scheme: light\)" srcset="([^"]+)"/)?.[1];
      if (!dark || !light) throw new Error(`README: a recording needs a light and a dark source: ${n.value}`);
      cur.blocks.push({ kind: 'reel', dark, light, alt: n.value!.match(/alt="([^"]+)"/)?.[1] ?? '' });
    } else if (n.type === 'code') cur.blocks.push({ kind: 'code', text: n.value! });
    else if (n.type === 'table') cur.blocks.push({ kind: 'table', html: md(slice(src, n)) });
    else cur.blocks.push({ kind: 'prose', html: md(slice(src, n)) });
  }
  return sections;
}

// Reads logical canvas dimensions from a WebP (VP8X/VP8/VP8L) or GIF header.
async function reelSize(path: string): Promise<{ w: number; h: number }> {
  const file = await open(path, 'r');
  try {
    const b = Buffer.alloc(30);
    await file.read(b, 0, 30, 0);
    if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = b.toString('ascii', 12, 16);
      if (chunk === 'VP8X') {
        const w = 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16));
        const h = 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16));
        return { w, h };
      }
      if (chunk === 'VP8 ') return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
      if (chunk === 'VP8L') {
        const bits = b.readUInt32LE(21);
        return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 };
      }
    }
    return { w: b.readUInt16LE(6), h: b.readUInt16LE(8) };
  } finally {
    await file.close();
  }
}

async function hasFfmpeg(): Promise<boolean> {
  try { await run('ffmpeg', ['-version']); return true; } catch { return false; }
}

export interface PublishedReel {
  video: boolean;
  light: string;
  dark: string;
  lightPoster?: string;
  darkPoster?: string;
  w: number;
  h: number;
}

export interface FeaturesBuildResult {
  summary: string;
  reels: Record<string, PublishedReel>;
}

// Animated WebP transcode decodes one raw frame strip (~2.5 GB) at a time so peak memory stays bounded in CI.
let transcodeQueue: Promise<unknown> = Promise.resolve();
function serialize<T>(task: () => Promise<T>): Promise<T> {
  const next = transcodeQueue.then(task, task);
  transcodeQueue = next.catch(() => {});
  return next;
}

async function transcodeWebpToMp4(from: string, toMp4: string, toPoster: string): Promise<{ w: number; h: number } | null> {
  const meta = await sharp(from, { animated: true, limitInputPixels: false }).metadata();
  const pages = meta.pages ?? 1;
  const srcW = meta.width ?? 0;
  const srcH = meta.pageHeight ?? meta.height ?? 0;
  if (pages <= 1 || !srcW || !srcH) return null;

  const targetW = Math.max(2, Math.floor(Math.min(1600, srcW) / 2) * 2);
  const targetH = Math.max(2, Math.floor((targetW * srcH / srcW) / 2) * 2);

  await sharp(from, { page: 0, limitInputPixels: false })
    .resize(targetW, targetH)
    .webp({ quality: 82 })
    .toFile(toPoster);

  const fps = 20;
  const tickMs = 1000 / fps;
  const delays = meta.delay ?? [];

  await serialize(async () => {
    const { data } = await sharp(from, { animated: true, limitInputPixels: false })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    await new Promise<void>((resolve, reject) => {
      const ff = spawn('ffmpeg', [
        '-loglevel', 'error', '-y',
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${srcW}x${srcH}`, '-r', String(fps), '-i', 'pipe:0',
        '-an', '-movflags', '+faststart', '-pix_fmt', 'yuv420p',
        '-vf', `scale=${targetW}:${targetH}:flags=lanczos`,
        '-c:v', 'libx264', '-crf', '24', '-preset', 'fast', toMp4,
      ], { stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      ff.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
      ff.on('error', reject);
      ff.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg ${basename(from)} exited ${code}: ${stderr.trim()}`)));

      const frameBytes = srcW * srcH * 3;
      (async () => {
        try {
          for (let i = 0; i < pages; i++) {
            const slice = data.subarray(i * frameBytes, (i + 1) * frameBytes);
            const repeat = Math.max(1, Math.round((delays[i] || tickMs) / tickMs));
            for (let r = 0; r < repeat; r++) {
              if (!ff.stdin.write(slice)) await new Promise<void>(ok => ff.stdin.once('drain', ok));
            }
          }
          ff.stdin.end();
        } catch (err) {
          ff.kill('SIGTERM');
          reject(err);
        }
      })();
    });
  });

  return { w: targetW, h: targetH };
}

/** Writes <out>/features/index.html and its recordings; returns a summary and the published reels manifest. */
export async function buildFeatures(root: string, out: string): Promise<FeaturesBuildResult> {
  const [en, zh] = await Promise.all(['README.md', 'README.zh-CN.md'].map(f => readFile(join(root, f), 'utf8')));
  const enSecs = read(en, new Map()), zhSecs = read(zh, new Map());
  if (enSecs.length !== zhSecs.length) throw new Error(`README: ${enSecs.length} feature sections in English, ${zhSecs.length} in Chinese`);
  // Section ids come from the English titles; both READMEs keep the same sections in the same order.
  const ids = enSecs.map(s => slug(s.title));
  const anchors = new Map<string, string>();
  for (const [secs, src] of [[enSecs, en], [zhSecs, zh]] as const) {
    for (const n of parse(src).children ?? []) {
      if (n.type !== 'heading' || (n.depth ?? 0) < 2) continue;
      const k = secs.findIndex(s => s.raw === text(n)); if (k >= 0) anchors.set(githubAnchor(text(n)), ids[k]!);
    }
  }

  const dir = join(out, 'features'), reels = join(dir, 'reels');
  await mkdir(reels, { recursive: true });
  const video = await hasFfmpeg();
  const published = new Map<string, Promise<{ src: string; poster?: string; w: number; h: number; video: boolean }>>();
  const publish = (asset: string) => {
    let p = published.get(asset);
    if (!p) published.set(asset, p = (async () => {
      const from = join(root, asset), size = await reelSize(from);
      if (video && asset.endsWith('.webp')) {
        const stem = basename(asset, '.webp');
        const mp4 = `${stem}.mp4`, poster = `${stem}-poster.webp`;
        const converted = await transcodeWebpToMp4(from, join(reels, mp4), join(reels, poster));
        if (converted) return { src: `reels/${mp4}`, poster: `reels/${poster}`, ...converted, video: true };
      }
      if (video && asset.endsWith('.gif')) {
        const name = basename(asset).replace(/\.gif$/, '.mp4');
        await run('ffmpeg', ['-loglevel', 'error', '-y', '-i', from, '-an', '-movflags', '+faststart', '-pix_fmt', 'yuv420p',
          '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-crf', '26', '-preset', 'medium', join(reels, name)]);
        return { src: `reels/${name}`, ...size, video: true };
      }
      await copyFile(from, join(reels, basename(asset)));
      return { src: `reels/${basename(asset)}`, ...size, video: false };
    })());
    return p;
  };

  const data: Record<string, unknown> = {};
  const reelManifest: Record<string, PublishedReel> = {};
  let items = 0;
  for (const [lang, src] of [['en', en], ['zh', zh]] as const) {
    const secs = read(src, anchors);
    data[lang] = await Promise.all(secs.map(async (s, k) => {
      const enItems = enSecs[k]!.blocks.flatMap(b => b.kind === 'items' ? b.items : []);
      let j = 0;
      return {
        id: ids[k], title: s.title, num: s.raw.match(/^(\d+)/)?.[1] ?? null,
        blocks: await Promise.all(s.blocks.map(async b => {
          if (b.kind === 'items') { if (lang === 'en') items += b.items.length; return { ...b, items: b.items.map(it => ({ ...it, id: slug(enItems[j++]?.name ?? it.name) })) }; }
          if (b.kind !== 'reel') return b;
          const [light, dark] = await Promise.all([publish(b.light), publish(b.dark)]);
          const key = basename(b.light).match(/^reel-([a-z0-9-]+)-(light|dark)\./)?.[1] ?? ids[k]!;
          if (lang === 'en') {
            reelManifest[key] = {
              video: light.video,
              light: `features/${light.src}`,
              dark: `features/${dark.src}`,
              ...(light.poster ? { lightPoster: `features/${light.poster}` } : {}),
              ...(dark.poster ? { darkPoster: `features/${dark.poster}` } : {}),
              w: light.w,
              h: light.h,
            };
          }
          return {
            kind: 'reel', alt: b.alt, video: light.video, light: light.src, dark: dark.src,
            ...(light.poster ? { lightPoster: light.poster } : {}),
            ...(dark.poster ? { darkPoster: dark.poster } : {}),
            w: light.w, h: light.h,
          };
        })),
      };
    }));
  }
  const template = await readFile(join(root, 'site/features/template.html'), 'utf8');
  if (!template.includes('/*DATA*/null')) throw new Error('site/features/template.html: the /*DATA*/null placeholder is missing');
  await writeFile(join(dir, 'index.html'), template.replace('/*DATA*/null', JSON.stringify(data).replace(/</g, '\\u003c')));
  const modes = new Set((await Promise.all(published.values())).map(r => r.video ? 'MP4' : 'WebP/GIF'));
  return {
    summary: `${enSecs.length} sections, ${items} entries, ${published.size} recordings as ${[...modes].join('+')}`,
    reels: reelManifest,
  };
}
