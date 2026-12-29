// pnpm exec tsx scripts/bench-browser.ts [--serve]
// Synthetic task benchmark. --serve exposes the same site and task list for other clients.
// Timings cover plugin calls from this process (no MCP transport, model or token estimates).
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginHost } from '@riffet/plugin-api';
import { Browsers } from '../plugins/riffet/browser/browsers.js';
import { toolGroup } from '../plugins/riffet/browser/tools.js';

const tasks = {
  table: 'Find Build-498 in the 500-row table, edit only that row, and report the selected build.',
  pages: 'Across both pages, list every failed build in page order.',
  form: 'Open the editor, enter Alpha, apply, then repeat with Beta. Verify both outputs.',
  embedded: 'Activate both the iframe and shadow-root actions. Report both results.',
  canvas: 'Locate and click the red rectangle in the canvas. Confirm it turns green.',
  change: 'Dismiss the temporary notice. Confirm the button disappeared.',
  handoff: 'Give the user exclusive control, check that reads are blocked, resume after completion.',
  links: 'Verify a signed link keeps its destination but omits its secret in text, rows, and action results.',
  diagnostics: 'Run the failing operation. Identify the failed request and console error. Record a CPU trace.',
  profiles: 'Open two named profiles in one conversation. Verify independent markers and cleanup on last close.',
  policy: 'Block localhost, ensure a redirect to it is stopped, then remove the restriction and retry.',
  parallel: 'In two isolated sessions save independent A/B markers, reload, then verify both.',
};

const rows = Array.from({ length: 500 }, (_, n) =>
  `<tr><td>Build-${n + 1}</td><td><button onclick="document.title='Selected ${n + 1}'">Edit</button></td></tr>`).join('');
const pages: Record<string, string> = {
  table: `<table><tr><th>Build</th><th>Action</th></tr>${rows}</table>`,
  pages: `<table><tr><th>Build</th><th>Status</th></tr><tr><td>B1</td><td>Failed</td></tr><tr><td>B2</td><td>OK</td></tr></table><a href="/next">Next</a>`,
  next: `<table><tr><th>Build</th><th>Status</th></tr><tr><td>B3</td><td>Failed</td></tr><tr><td>B4</td><td>Failed</td></tr></table>`,
  form: `<button onclick="document.querySelector('dialog').showModal()">Edit</button>
    <dialog><label>Name<input></label><button onclick="document.title=document.querySelector('input').value;this.parentNode.close()">Apply</button></dialog>`,
  embedded: `<iframe title="Child" src="/child"></iframe><div id="container"></div>
    <script>document.querySelector('#container').attachShadow({mode:'open'}).innerHTML='<button onclick="document.title+=String.fromCharCode(83)">Shadow</button>'</script>`,
  child: `<button onclick="parent.document.title+='F'">Frame</button>`,
  canvas: `<canvas width="400" height="180" onclick="if(event.offsetX>=210 && event.offsetX<270 && event.offsetY>=70 && event.offsetY<110){draw('green');document.title='Hit'}"></canvas>
    <script>function draw(color){const c=document.querySelector('canvas').getContext('2d');c.fillStyle=color;c.fillRect(210,70,60,40)}draw('red')</script>`,
  change: `<button onclick="this.remove()">Dismiss</button><button>Keep</button><button>Keep too</button>`,
  links: `<article><p><a href="/report?token=hidden-test-value">Report</a></p></article>`,
  handoff: `<h1>Temporary user session</h1>`,
  diagnostics: `<button onclick="run()">Run</button><script>async function run(){
    const response=await fetch('/failure'); await response.text(); console.error('Synthetic failure');document.body.append("Recorded");
  }</script>`,
  parallel: `<button onclick="localStorage.marker='A'">A</button><button onclick="localStorage.marker='B'">B</button>
    <script>document.title=localStorage.marker||'Unset'</script>`,
};

let blockedHits = 0;
const site = createServer((req, res) => {
  const task = req.url?.slice(1) ?? '';
  const path = task === 'profiles' ? 'parallel' : task === 'policy' ? 'jump' : task;
  res.setHeader('Cache-Control', 'no-store');
  if (path === '' || path === 'tasks') {
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify(tasks, null, 2));
  }
  if (path === 'jump') {
    res.writeHead(302, { Location: base.replace('127.0.0.1', 'localhost') + '/destination' });
    return res.end();
  }
  if (path === 'destination') {
    blockedHits++;
    return res.end('Destination reached');
  }
  if (!Object.hasOwn(pages, path)) {
    res.statusCode = path === 'failure' ? 503 : 404;
    return res.end();
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><title>${path}</title><style>body{margin:0}</style>${pages[path]}`);
});
site.listen(0, '127.0.0.1');
await once(site, 'listening');
const address = site.address();
assert(address && typeof address === 'object');
const base = `http://127.0.0.1:${address.port}`;

async function benchmark(dir: string) {
  const executablePath = process.env.CHROMIUM_PATH;
  const settings = { browser: executablePath ? 'custom' : 'chromium', executablePath, blockSites: '' };
  const host = {
    settings: () => settings,
    error: (code: string, message: string) => Object.assign(new Error(message), { code }),
  } as unknown as PluginHost;
  const browsers = new Browsers(host, dir);
  const tools = toolGroup(browsers, host);
  let calls = 0, bytes = 0;
  const session = 'bench';
  const call = async (name: string, args: Record<string, unknown>, sessionId = session) => {
    const result = await tools.call({ sessionId, callId: String(++calls), signal: AbortSignal.timeout(45_000) }, 'browser_' + name, args);
    bytes += Buffer.byteLength(JSON.stringify(result));
    const first = result.content[0];
    assert.equal(first?.type, 'text');
    if (result.isError) throw new Error(first.text);
    const data = JSON.parse(first.text);
    return { data, image: result.content.find(item => item.type === 'image')?.data };
  };
  const act = async (steps: unknown[], extra: Record<string, unknown> = {}, id = session) => (await call('act', { steps, ...extra }, id)).data;
  const click = (name: string) => ({ action: 'click', target: { role: 'button', name } });
  function ref(snapshot: string, name: string) {
    const id = snapshot.split('\n').find(line => line.includes('button "' + name + '"'))?.match(/\[ref=(\w+)\]/)?.[1];
    assert(id, `Missing ${name}: ${snapshot.slice(0, 500)}`);
    return id;
  }
  const scenarios: Record<keyof typeof tasks, (snapshot: string) => Promise<void>> = {
    async table(snapshot) {
      assert(!snapshot.includes('Build-498'));
      const { data } = await call('snapshot', { query: 'Build-498' });
      const edit = ref(data.snapshot, 'Edit');
      const selected = await act([{ action: 'click', ref: edit }]);
      assert.equal(selected.title, 'Selected 498');
      const shot = await call('screenshot', { annotate: true });
      assert(shot.data.marks.some((mark: { ref: string }) => mark.ref === ref(selected.snapshot, 'Edit')));
    },
    async pages() {
      const extract = async () => (await call('snapshot', { mode: 'extract', format: 'table', query: 'Failed' })).data.rows;
      const first = await extract();
      await act([{ action: 'click', target: { role: 'link', name: 'Next' } }], { snapshot: false });
      assert.deepEqual([...first, ...await extract()].map(row => row.Build), ['B1', 'B3', 'B4']);
    },
    async form(snapshot) {
      const normalized = await act([{ action: 'normalize', ref: ref(snapshot, 'Edit') }], { snapshot: false });
      const open = normalized.steps[0].value.target;
      assert(open);
      const steps = [
        { action: 'click', target: open, unlessVisible: { label: 'Name' } },
        { action: 'wait', target: { label: 'Name' } },
        { action: 'fill', target: { label: 'Name' }, input: 'name' },
        { action: 'insertText', target: { label: 'Name' }, input: 'suffix' }, click('Apply'),
      ];
      assert.equal((await act(steps, { saveAs: 'edit', inputs: { name: 'Al', suffix: 'pha' } })).title, 'Alpha');
      assert.equal((await call('act', { flow: 'edit', inputs: { name: 'Be', suffix: 'ta' } })).data.title, 'Beta');
    },
    async embedded(snapshot) {
      const done = await act([{ action: 'click', ref: ref(snapshot, 'Frame') }, click('Shadow')]);
      assert.equal(done.title, 'embeddedFS');
    },
    async canvas() {
      const clip = { x: 0, y: 0, width: 400, height: 180 };
      const { image } = await call('screenshot', { clip });
      assert(image);
      const { default: sharp } = await import('sharp');
      const before = await sharp(Buffer.from(image, 'base64')).raw().toBuffer();
      let sumX = 0, sumY = 0, count = 0;
      for (let i = 0; i < before.length; i += 3) {
        if (before[i]! < 200 || before[i + 1]! > 50 || before[i + 2]! > 50) continue;
        sumX += (i / 3) % clip.width;
        sumY += Math.floor(i / 3 / clip.width);
        count++;
      }
      assert(count > 0);
      const x = Math.round(sumX / count), y = Math.round(sumY / count);
      assert.equal((await act([{ action: 'clickAt', x, y }])).title, 'Hit');
      const after = await call('screenshot', { clip, diff: true });
      assert(after.data.diff.changedPixels > count / 2);
      assert(after.image);
      const pixels = await sharp(Buffer.from(after.image, 'base64')).raw().toBuffer();
      const offset = (y * clip.width + x) * 3;
      assert(pixels[offset + 1]! > pixels[offset]!);
    },
    async change() {
      const changed = await act([click('Dismiss')], { diff: true });
      assert(changed.snapshot.includes('Dismiss'));
      assert(!(await call('snapshot', {})).data.snapshot.includes('Dismiss'));
    },
    async handoff() {
      const active = browsers.session(session);
      browsers.takeOver(active);
      try {
        await assert.rejects(call('snapshot', {}), { code: 'BROWSER_HANDOFF_PENDING' });
      } finally { browsers.done(active); }
      assert((await call('snapshot', {})).data.snapshot.includes('Temporary user session'));
    },
    async links() {
      const article = (await call('snapshot', { mode: 'readable' })).data.snapshot;
      const links = (await call('snapshot', { mode: 'extract', format: 'links' })).data.rows;
      const read = await act([{ action: 'read', target: { role: 'link', name: 'Report' }, field: 'href' }]);
      assert.equal(article.includes('hidden-test-value'), false);
      assert(article.includes(base + '/report'));
      assert.equal(links[0].href, base + '/report');
      assert.equal(read.steps[0].value, base + '/report');
    },
    async diagnostics() {
      await call('inspect', { kind: 'trace', action: 'start' });
      await act([click('Run'), { action: 'wait', text: "Recorded" }], { snapshot: false });
      const report = (await call('inspect', { kind: 'trace', action: 'stop' })).data;
      assert(report.trace.durationMs > 0);
      assert(report.waterfall.some((e: { status: number; url: string }) => e.status === 503 && e.url.endsWith('/failure')));
      assert(JSON.stringify((await call('inspect', { kind: 'console' })).data).includes('Synthetic failure'));
    },
    async profiles() {
      const open = async (profile: string) => (await call('open', { url: base + '/parallel', profile, waitUntil: 'load' })).data;
      const a = await open('a');
      await act([click('A')]);
      assert.equal((await open('b')).title, 'Unset');
      await act([click('B')]);
      const again = await open('a');
      assert.equal(again.title, 'A');
      for (const tab of [a.tab, again.tab]) await call('tabs', { action: 'close', tab });
      assert.equal((await open('a')).title, 'Unset');
      assert.equal((await open('b')).title, 'B');
    },
    async policy() {
      settings.blockSites = 'localhost';
      const jump = () => call('open', { url: base + '/jump', isolated: true, waitUntil: 'load' });
      await assert.rejects(jump(), /BLOCKED_BY_CLIENT/);
      assert.equal(blockedHits, 0);
      settings.blockSites = '';
      await jump();
      assert.equal(blockedHits, 1);
    },
    async parallel() {
      const ids = ['A', 'B'];
      await Promise.all(ids.map(id => call('open', { url: base + '/parallel', isolated: true }, id)));
      await Promise.all(ids.map(id => act([click(id)], { snapshot: false }, id)));
      const outcomes = await Promise.all(ids.map(id => act([{ action: 'reload' }], {}, id)));
      assert.deepEqual(outcomes.map(page => page.title), ids);
    },
  };
  const results = [];
  try {
    const warm = performance.now();
    await call('open', { url: 'about:blank', isolated: true, waitUntil: 'load' });
    const startupMs = Math.round(performance.now() - warm);
    for (const name of Object.keys(tasks) as (keyof typeof tasks)[]) {
      calls = bytes = 0;
      const start = performance.now();
      let failure;
      try {
        const initial = ['parallel', 'profiles', 'policy'].includes(name) ? undefined : await call('open', { url: base + '/' + name, waitUntil: 'load' });
        await scenarios[name](initial?.data.snapshot);
      } catch (cause) {
        failure = String(cause).slice(0, 1000);
        process.exitCode = 1;
      }
      results.push({ name, ok: !failure, ms: Math.round(performance.now() - start), calls, bytes, failure });
    }
    console.log(JSON.stringify({ startupMs, runnerPeakRssKiB: process.resourceUsage().maxRSS, results }, null, 2));
  } finally {
    await browsers.dispose();
  }
}

try {
  if (process.argv.includes('--serve')) {
    console.log(`Task list at ${base}/tasks. Open each task at ${base}/<name>.`);
    await new Promise<void>(resolve => {
      process.once('SIGINT', () => resolve());
      process.once('SIGTERM', () => resolve());
    });
  } else {
    const dir = await mkdtemp(join(tmpdir(), 'riffet-bench-'));
    try { await benchmark(dir); } finally { await rm(dir, { recursive: true, force: true }); }
  }
} finally {
  site.close();
  site.closeAllConnections();
}
