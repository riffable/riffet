import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkManifest } from '../../../../packages/plugin-api/src/manifest.js';
import { packPlugin } from '../../../../packages/plugin-api/src/tooling.js';
import { afterEach, expect, it } from 'vitest';
import { DIAGRAM_MAX_SCRIPT_BYTES, type DiagramDeclaration } from '../../../../packages/contracts/src/plugins.js';
import { createApp } from '../app.js';

const diagram: DiagramDeclaration = {
  id: 'test.diagrams/d2',
  languages: ['d2'],
  extensions: ['d2'],
  fileSuffixes: ['.d2.json'],
  script: 'assets/d2.js',
  wasm: true,
};
const manifest = {
  id: 'test.diagrams',
  vendor: 'test',
  name: 'Diagram fixture',
  version: '1.0.0',
  apiVersion: 1,
  defaultEnabled: false,
  contributes: { diagrams: [diagram] },
} as const;

const temporary: string[] = [];
async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'riffet-diagrams-test-'));
  temporary.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

it('validates a static diagram manifest and reserves the built-in aliases', () => {
  const check = (diagrams: DiagramDeclaration[]) => checkManifest({ ...manifest, contributes: { diagrams } });
  expect(check([diagram])).toBeUndefined();
  for (const language of ['mermaid', 'mmd', 'D2', 'has space']) {
    expect(check([{ ...diagram, languages: [language] }])).toContain('languages');
  }
  expect(check([{ ...diagram, id: 'other.plugin/d2' }])).toContain('.id');
  expect(check([{ ...diagram, script: '../d2.js' }])).toContain('.script');
  expect(check([{ ...diagram, script: 'assets/d2.txt' }])).toContain('.script');
  expect(check([{ ...diagram, extensions: ['.d2'] }])).toContain('.extensions');
  expect(check([{ ...diagram, fileSuffixes: ['d2.json'] }])).toContain('.fileSuffixes');
  expect(check([diagram, diagram])).toContain('declared twice');
  expect(check(Array.from({ length: 17 }, (_, i) => ({ ...diagram, id: `test.diagrams/d2-${i}` })))).toContain('at most 16');
});

it('packs only present, regular, nonempty UTF-8 diagram scripts within the byte limit', async () => {
  const root = await directory();
  const script = join(root, diagram.script);
  await mkdir(join(root, 'assets'));
  await writeFile(join(root, 'riffet-plugin.json'), JSON.stringify(manifest));
  await expect(packPlugin(root)).rejects.toThrow('not a file inside the package');
  await mkdir(script);
  await expect(packPlugin(root)).rejects.toThrow('not a regular file');
  await rm(script, { recursive: true });
  await writeFile(script, Buffer.from([0xff]));
  await expect(packPlugin(root)).rejects.toThrow('not valid UTF-8');
  await writeFile(script, ' \n');
  await expect(packPlugin(root)).rejects.toThrow('is empty');
  await truncate(script, DIAGRAM_MAX_SCRIPT_BYTES + 1);
  await expect(packPlugin(root)).rejects.toThrow('size limit');
  await writeFile(script, '(() => {})();');
  await expect(packPlugin(root)).resolves.toMatchObject({ id: manifest.id, files: 2, capabilities: [] });
});

it('serves diagram scripts and file previews only while a static plugin is active', async () => {
  const root = await directory();
  const source = join(root, 'diagram-package');
  await mkdir(join(source, 'assets'), { recursive: true });
  await writeFile(join(source, 'riffet-plugin.json'), JSON.stringify(manifest));
  const script = '(() => {\r\n document.documentElement.dataset.diagramFixture = "fixture-v1";\r\n})();';
  await writeFile(join(source, diagram.script), script);
  await writeFile(join(root, 'sample.d2'), 'x -> y');
  await writeFile(join(root, 'sample.d2.json'), '{"source":"x -> y"}');
  await writeFile(join(root, 'sample.md'), '~~~d2\nx -> y\n~~~');
  await writeFile(join(root, 'sample.ipynb'), JSON.stringify({
    nbformat: 4, nbformat_minor: 5, metadata: {},
    cells: [{ cell_type: 'markdown', metadata: {}, source: ['~~~d2\n', 'x -> y\n', '~~~'] }],
  }));
  const token = 'diagram-plugin-test-access-token';
  const { app, plugins, store } = await createApp({ stateDir: join(root, 'state'), token, plugins: [], cliPath: '/nonexistent/cursor-agent' });
  let stream: Awaited<ReturnType<typeof app.injectWS>> | undefined;
  try {
    const project = store.createProject(root, 'Graph previews');
    const host = '127.0.0.1:4317';
    const status = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host }, payload: { token } });
    expect(status.statusCode, status.body).toBe(200);
    const headers = { host, cookie: String(status.headers['set-cookie']).split(';')[0]! };
    const read = (url: string, extra?: Record<string, string>) => app.inject({ url, headers: { ...headers, ...extra } });
    const projectFile = (path: string, preview = true) => read(
      `/api/projects/${project.id}/file${preview ? '/raw' : ''}?${new URLSearchParams({ path, ...(preview ? { render: 'preview' } : {}) })}`,
    );
    const availability = async () => {
      const response = await read('/api/bootstrap');
      expect(response.statusCode, response.body).toBe(200);
      return response.json().diagrams;
    };
    const archive = (await packPlugin(source)).archive;
    expect(await plugins.install({ input: { archive }, source: 'test', grant: [] })).toMatchObject({ active: false });
    expect(await availability()).toMatchObject({ languages: ['mermaid', 'mmd'] });
    expect((await read('/diagram?engine=d2')).statusCode).toBe(400);
    expect((await projectFile('sample.d2', false)).json().render).toBeUndefined();

    const published: unknown[] = [];
    stream = await app.injectWS('/api/lists/stream', { headers: { ...headers, origin: `http://${host}` } }, {
      onInit: socket => socket.on('message', message => {
        const frame = JSON.parse(message.toString());
        if (frame.event === 'integrations') published.push(frame.data.diagrams);
      }),
    });
    expect(await plugins.update(manifest.id, { enablement: 'on' })).toMatchObject({ active: true });
    const active = await availability();
    expect(active).toMatchObject({ languages: ['mermaid', 'mmd', 'd2'], extensions: ['d2'], fileSuffixes: ['.d2.json'] });
    await expect.poll(() => published).toContainEqual(active);
    const page = await read('/diagram?engine=d2');
    expect(page.statusCode).toBe(200);
    expect((await read('/api/diagram?engine=d2')).body).toBe(page.body);
    const inline = page.body.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
    const digest = createHash('sha256').update(inline).digest('base64');
    expect(page.headers['content-security-policy']).toContain(`script-src 'sha256-${digest}' 'wasm-unsafe-eval'`);
    expect(page.headers['content-security-policy']).toContain("sandbox allow-scripts; default-src 'none'");
    expect(page.body).toContain('fixture-v1');
    expect((await read('/diagram?engine=d2', { 'if-none-match': String(page.headers.etag) })).statusCode).toBe(304);
    for (const name of ['sample.d2', 'sample.d2.json', 'sample.md', 'sample.ipynb']) {
      const preview = await projectFile(name);
      expect(preview.statusCode, preview.body).toBe(200);
      expect(preview.body).toContain('fixture-v1');
      expect(preview.headers['content-security-policy']).toContain("'wasm-unsafe-eval'");
    }
    expect((await projectFile('sample.d2.json', false)).json().render).toMatchObject({ kind: 'diagram' });
    expect(await plugins.reload(manifest.id)).toMatchObject({ active: true });
    expect((await availability()).revision).not.toBe(active.revision);

    await writeFile(join(source, diagram.script), script.replace('fixture-v1', 'fixture-v2'));
    await writeFile(join(source, 'riffet-plugin.json'), JSON.stringify({
      ...manifest, version: '1.0.1', contributes: { diagrams: [{ ...diagram, wasm: false }] },
    }));
    const upgrade = (await packPlugin(source)).archive;
    expect(await plugins.install({ input: { archive: upgrade }, source: 'test', grant: [] })).toMatchObject({ active: true, version: '1.0.1' });
    const upgraded = await read('/diagram?engine=d2', { 'if-none-match': String(page.headers.etag) });
    expect(upgraded.statusCode).toBe(200);
    expect(upgraded.body).toContain('fixture-v2');
    expect(upgraded.headers['content-security-policy']).not.toContain("'wasm-unsafe-eval'");

    expect(await plugins.update(manifest.id, { enablement: 'off' })).toMatchObject({ active: false });
    expect((await read('/diagram?engine=d2', { 'if-none-match': String(page.headers.etag) })).statusCode).toBe(400);
    expect(await availability()).toMatchObject({ languages: ['mermaid', 'mmd'], extensions: [] });
    expect((await projectFile('sample.d2')).body).toContain('x -&gt; y');
    expect((await projectFile('sample.d2.json', false)).json().render).toMatchObject({ kind: 'structured' });
    for (const name of ['sample.md', 'sample.ipynb']) {
      const preview = await projectFile(name);
      expect(preview.body).toContain('language-d2');
      expect(preview.body).not.toContain('fixture-v1');
      expect(preview.headers['content-security-policy']).not.toContain("'wasm-unsafe-eval'");
    }
    await plugins.update(manifest.id, { enablement: 'on' });
    await plugins.uninstall(manifest.id);
    expect((await availability()).languages).toEqual(['mermaid', 'mmd']);
    expect((await read('/diagram?engine=d2')).statusCode).toBe(400);
  } finally {
    stream?.terminate();
    await app.close();
  }
}, 45_000);
