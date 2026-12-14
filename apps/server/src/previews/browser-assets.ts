import { readFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Metafile } from 'esbuild';

const development = import.meta.url.endsWith('.ts');
const root = development ? resolve(fileURLToPath(new URL('../../../../', import.meta.url))) : undefined;
const require = createRequire(import.meta.url);

export async function buildPreviewAssets(directory: string): Promise<Metafile> {
  const { build } = await import('esbuild');
  const source = root ?? process.cwd();
  await mkdir(directory, { recursive: true });
  const { metafile } = await build({
    entryPoints: {
      structured: join(source, 'apps/server/src/previews/browser-structured.ts'),
    },
    outdir: directory, bundle: true, platform: 'browser', format: 'iife', target: ['chrome110', 'safari16.4'],
    minify: true, legalComments: 'eof', metafile: true,
  });
  return metafile;
}

let building: Promise<Metafile> | undefined;
let script: Promise<string> | undefined;
export function browserScript(): Promise<string> {
  return script ??= (async () => {
    const directory = development ? join(root!, '.riffet/preview-assets') : fileURLToPath(new URL('./preview-assets/', import.meta.url));
    if (development) await (building ??= buildPreviewAssets(directory).catch(error => { building = undefined; throw error; }));
    return readFile(join(directory, 'structured.js'), 'utf8');
  })().catch(error => { script = undefined; throw error; });
}

let mathCss: Promise<string> | undefined;
export function mathStyles(): Promise<string> {
  return mathCss ??= (async () => {
    const directory = dirname(require.resolve('katex/dist/katex.min.css'));
    const css = (await readFile(join(directory, 'katex.min.css'), 'utf8')).replace(/(url\(fonts\/[^)]+\.woff2\) format\("woff2"\)),url\(fonts\/[^)]+\.woff\) format\("woff"\),url\(fonts\/[^)]+\.ttf\) format\("truetype"\)/g, '$1');
    const references = [...new Set([...css.matchAll(/url\((fonts\/[^)]+)\)/g)].map(match => match[1]!))];
    const embedded = await Promise.all(references.map(async reference => {
      const extension = reference.slice(reference.lastIndexOf('.') + 1);
      return [reference, `data:font/${extension};base64,${(await readFile(join(directory, reference))).toString('base64')}`] as const;
    }));
    return embedded.reduce((result, [from, to]) => result.split(`url(${from})`).join(`url(${to})`), css);
  })();
}
