import type { FastifyInstance } from 'fastify';
import type { Metafile } from 'esbuild';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import { readDiagramScript } from '../../../packages/plugin-api/src/package-files.js';
import { BUILTIN_DIAGRAM_LANGUAGES, type DiagramAvailability, type DiagramDeclaration } from '../../../packages/contracts/src/plugins.js';
import { encodingFor } from './static-assets.js';

type Encoding = 'br' | 'gzip' | 'identity';
export interface DiagramPage { html: string; csp: string }
type DiagramScript = { script: string; wasm: boolean };
type DiagramSource = { declaration: DiagramDeclaration; root: string };
interface Asset extends DiagramScript {
  csp: string;
  page: () => DiagramPage;
  response: (encoding: Encoding) => Promise<{ body: Buffer; etag: string }>;
}
let cached: Promise<Asset> | undefined;

function supportsMermaid(language: string): boolean {
  return BUILTIN_DIAGRAM_LANGUAGES.some(alias => alias === language.toLowerCase());
}

async function bundleMermaid(): Promise<{ text: string; metafile: Metafile }> {
  const { build } = await import('esbuild');
  const result = await build({
    entryPoints: [fileURLToPath(new URL('./previews/diagram-mermaid.ts', import.meta.url))],
    bundle: true, write: false, platform: 'browser', format: 'iife', target: 'es2022',
    minify: true, legalComments: 'inline', logLevel: 'silent', metafile: true,
  });
  const output = result.outputFiles?.[0];
  if (!output) throw new Error('Unable to bundle Mermaid');
  return { text: output.text, metafile: result.metafile };
}

/** Build scripts call this once; packaged servers only read these portable JavaScript assets. */
export async function buildDiagramAssets(outputDirectory: string): Promise<Metafile> {
  await mkdir(outputDirectory, { recursive: true });
  const { text, metafile } = await bundleMermaid();
  await writeFile(join(outputDirectory, 'mermaid.js'), text);
  return metafile;
}

function wrap(source: string, wasm: boolean): Asset {
  const script = `try{${source}\n}catch(error){console.error(error);const params=new URLSearchParams(location.hash.slice(1));document.documentElement.dataset.riffetMermaid='error';const target=document.getElementById('diagram');if(target)target.textContent=params.get('source')||'';if(target&&parent!==window)parent.postMessage({type:'riffet-mermaid',id:params.get('id'),status:'error'},'*');}`.replace(/\r\n?/g, '\n').replace(/<\/script/gi, '<\\/script');
  const digest = createHash('sha256').update(script).digest('base64');
  const csp = `sandbox allow-scripts; default-src 'none'; script-src 'sha256-${digest}'${wasm ? " 'wasm-unsafe-eval'" : ''}; worker-src blob:; connect-src data: blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'`;
  const page = (): DiagramPage => {
    const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>html,body{margin:0;padding:0;background:transparent}#diagram{display:inline-block;max-width:100%;vertical-align:top;white-space:pre-wrap;font:14px/1.6 system-ui,sans-serif}#diagram>svg{display:block;max-width:100%;height:auto}</style></head><body><div id="diagram"></div><script>${script}</script></body></html>`;
    return { html, csp };
  };
  // Each engine keeps at most one encoded response. The content hash is independent of compression.
  let encoded: { encoding: Encoding; result: Promise<{ body: Buffer; etag: string }> } | undefined;
  return { script, wasm, csp, page, response(encoding) {
    if (encoded?.encoding === encoding) return encoded.result;
    const result = (async () => {
      const identity = Buffer.from(page().html);
      const etag = createHash('sha256').update(identity).digest('base64url');
      const body = encoding === 'br'
        ? await promisify(brotliCompress)(identity, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
        : encoding === 'gzip' ? await promisify(gzip)(identity) : identity;
      return { etag, body };
    })();
    encoded = { encoding, result };
    return result;
  } };
}

function mermaid(): Promise<Asset> {
  return cached ??= (async () => {
    let script: string;
    try { script = await readFile(new URL('./diagram-assets/mermaid.js', import.meta.url), 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !import.meta.url.endsWith('.ts')) throw error;
      script = (await bundleMermaid()).text;
    }
    return wrap(script, false);
  })().catch(error => { cached = undefined; throw error; });
}

/** Standalone share exports use the shipped Mermaid engine. */
export async function renderDiagramPage(): Promise<DiagramPage> {
  return (await mermaid()).page();
}

/** The app owns active sources and invalidates the one cached plugin asset on a plugin change. */
export function createDiagramAssets() {
  let previous: DiagramSource[] = [];
  let sources: DiagramSource[] = [];
  let declarations: DiagramDeclaration[] = [];
  let availability: DiagramAvailability = { revision: randomUUID(), languages: [...BUILTIN_DIAGRAM_LANGUAGES] };
  let pluginAsset: { source: DiagramSource; result: Promise<Asset | undefined> } | undefined;
  const sourceFor = (language: string) => {
    const alias = language.toLowerCase();
    return sources.find(source => source.declaration.languages.includes(alias));
  };

  async function asset(language: string): Promise<Asset | undefined> {
    if (supportsMermaid(language)) return mermaid();
    const source = sourceFor(language);
    if (!source) return undefined;
    if (pluginAsset?.source !== source) {
      const { declaration, root } = source;
      pluginAsset = { source, result: readDiagramScript(root, declaration.script).then(script => wrap(script, declaration.wasm === true), () => undefined) };
    }
    const result = await pluginAsset.result;
    return sourceFor(language) === source ? result : undefined;
  }

  return {
    update(next: DiagramSource[]) {
      if (next.length === previous.length && next.every((source, index) => source.declaration === previous[index]?.declaration && source.root === previous[index]?.root)) return;
      previous = next;
      // A consistently ordered owner wins when two plugins declare the same alias.
      const languages = new Set<string>(BUILTIN_DIAGRAM_LANGUAGES);
      declarations = [];
      sources = [...next].sort((a, b) => a.declaration.id.localeCompare(b.declaration.id)).flatMap(({ declaration, root }) => {
        const aliases = [...new Set(declaration.languages)].filter(language => !languages.has(language));
        if (!aliases.length) return [];
        for (const alias of aliases) languages.add(alias);
        const effective = { ...declaration, languages: aliases };
        declarations.push(effective);
        return [{ declaration: effective, root }];
      });
      availability = {
        revision: randomUUID(), languages: [...languages],
        extensions: [...new Set(declarations.flatMap(item => item.extensions ?? []))],
        fileSuffixes: [...new Set(declarations.flatMap(item => item.fileSuffixes ?? []))],
      };
      pluginAsset = undefined;
    },
    availability: () => availability,
    declarations: () => declarations,
    supports: (language: string) => supportsMermaid(language) || Boolean(sourceFor(language)),
    asset,
    async renderDiagramPage(language = 'mermaid'): Promise<DiagramPage | undefined> { return (await asset(language))?.page(); },
    async renderDiagramScript(language = 'mermaid'): Promise<DiagramScript | undefined> {
      const result = await asset(language);
      return result && { script: result.script, wasm: result.wasm };
    },
  };
}

export async function renderDiagramScript(): Promise<string> {
  return (await mermaid()).script;
}

export type DiagramAssets = ReturnType<typeof createDiagramAssets>;

export function registerDiagramAssets(app: FastifyInstance, diagrams: DiagramAssets, web: boolean): void {
  const paths = web ? ['/api/diagram', '/diagram', '/mermaid'] : ['/api/diagram'];
  for (const path of paths) app.get<{ Querystring: { engine?: string } }>(path, async (request, reply) => {
    const encoding = encodingFor(request.headers['accept-encoding']);
    if (!encoding) return reply.code(406).send();
    const language = request.query.engine ?? 'mermaid';
    if (typeof language !== 'string' || !(path === '/mermaid' ? supportsMermaid(language) : diagrams.supports(language))) return reply.code(400).send({ error: 'Unsupported diagram language' });
    const revision = diagrams.availability().revision;
    const asset = await diagrams.asset(language);
    if (!asset) return reply.code(404).send({ error: 'Diagram script is unavailable' });
    const { body, etag: digest } = await asset.response(encoding);
    if (!supportsMermaid(language) && diagrams.availability().revision !== revision) return reply.code(404).send({ error: 'Diagram script changed' });
    const etag = `"${digest}-${encoding}"`;
    reply.type('text/html; charset=utf-8')
      .header('Content-Security-Policy', asset.csp)
      .header('Cache-Control', path === '/api/diagram' ? 'private, no-cache' : 'public, no-cache')
      .header('Vary', 'Accept-Encoding').header('ETag', etag);
    if (request.headers['if-none-match']?.split(',').some((value) => value.trim().replace(/^W\//, '') === etag || value.trim() === '*')) return reply.code(304).send();
    if (encoding !== 'identity') reply.header('Content-Encoding', encoding);
    return reply.header('Content-Length', body.length).send(body);
  });
}
