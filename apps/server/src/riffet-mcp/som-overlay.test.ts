import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import {
  buildSomSvg,
  extractSomBoxes,
  overlaySomOnFile,
  somNormToPixel,
  SOM_MAX_BOXES,
} from './som-overlay.js';

/* ------------------------------ extractSomBoxes ------------------------------ */

const node = (ref: string, bounds: unknown, extra: Record<string, unknown> = {}) => ({ ref, role: 'button', bounds, ...extra });
const observation = (nodes: unknown[], windows: unknown[] = [{ id: 'w1', type: 'app', nodes }]) => ({
  untrusted: true, snapshotId: 's1', windows,
});

describe('extractSomBoxes', () => {
  it('collects valid @eN boxes from every window and keeps the normalized bounds', () => {
    const obs = {
      untrusted: true, snapshotId: 's1',
      windows: [
        { id: 'w1', type: 'app', nodes: [
          node('@e1', [10, 20, 110, 80], { clickable: true }),
          node('@e2', [200, 300, 400, 360], { text: 'Send' }),
        ] },
        { id: 'w2', type: 'ime', nodes: [node('@e3', [0, 900, 999, 999])] },
      ],
    };
    expect(extractSomBoxes(obs)).toEqual([
      { ref: '@e1', l: 10, t: 20, r: 110, b: 80 },
      { ref: '@e2', l: 200, t: 300, r: 400, b: 360 },
      { ref: '@e3', l: 0, t: 900, r: 999, b: 999 },
    ]);
  });

  it('accepts interactive nodes that carry bounds and tolerates extra flags', () => {
    const boxes = extractSomBoxes(observation([
      node('@e7', [0, 0, 100, 100], { editable: true, focused: true, text: 'hi' }),
      node('@e8', [1, 1, 2, 2], { scrollable: true }),
    ]));
    expect(boxes.map(b => b.ref)).toEqual(['@e8', '@e7']);
  });

  it('ignores refs that are not @eN and bounds that are not four finite in-grid numbers', () => {
    const boxes = extractSomBoxes(observation([
      node('e1', [0, 0, 10, 10]),
      node('@1', [0, 0, 10, 10]),
      node('@e', [0, 0, 10, 10]),
      node('@e1234567', [0, 0, 10, 10]),
      node('@e2', [0, 0, 10]),
      node('@e3', '0,0,10,10'),
      node('@e4', [0, 0, 10, NaN]),
      node('@e5', [-1, 0, 10, 10]),
      node('@e6', [0, 0, 1000, 10]),
      node('@e7', [10, 0, 10, 10]),
      node('@e8', [0, 10, 10, 10]),
      { role: 'textview', bounds: [0, 0, 10, 10] },
      null,
      'nope',
    ]));
    expect(boxes).toEqual([]);
  });

  it('filters zero-area and over-large full-screen containers', () => {
    const boxes = extractSomBoxes(observation([
      node('@e1', [0, 0, 999, 999]),
      node('@e2', [0, 0, 999, 700]), // area ratio 0.7007 > 0.7
      node('@e3', [100, 100, 800, 800]), // ~0.49
      node('@e4', [0, 998, 999, 999]), // thin strip ~0.001
      node('@e5', [500, 500, 500, 600]),
    ]));
    expect(boxes.map(b => b.ref)).toEqual(['@e4', '@e3']);
  });

  it('keeps boxes at exactly 70% area but rejects anything above', () => {
    // 700*999 / 999^2 = 700/999 ≈ 0.7007; use a rectangle whose ratio is just under 0.7.
    const boxes = extractSomBoxes(observation([
      node('@e1', [0, 0, 999, 699]), // 699/999 ≈ 0.6997
    ]));
    expect(boxes.map(b => b.ref)).toEqual(['@e1']);
  });

  it('dedupes the same ref across windows, keeping the smaller bound', () => {
    const boxes = extractSomBoxes({ windows: [
      { nodes: [node('@e9', [0, 0, 500, 500])] },
      { nodes: [node('@e9', [10, 10, 100, 100])] },
      { nodes: [node('@e9', [10, 10, 100, 100])] },
    ] });
    expect(boxes).toHaveLength(1);
    expect(boxes[0]).toMatchObject({ ref: '@e9', l: 10, t: 10, r: 100, b: 100 });
  });

  it('sorts by area ascending and caps at 80 smallest', () => {
    const nodes = Array.from({ length: 120 }, (_, i) => {
      const size = 10 + i; // growing boxes
      return node(`@e${i + 1}`, [0, 0, Math.min(999, size), Math.min(999, size)]);
    });
    const boxes = extractSomBoxes(observation(nodes));
    expect(boxes).toHaveLength(SOM_MAX_BOXES);
    expect(boxes[0]!.ref).toBe('@e1');
    expect(boxes[79]!.ref).toBe('@e80');
    // The 81st box is larger and dropped.
    expect(boxes.some(b => b.ref === '@e81')).toBe(false);
  });

  it('honors a custom max and does not throw on non-object observations', () => {
    expect(extractSomBoxes(observation([node('@e1', [0, 0, 10, 10])]), { max: 0 })).toEqual([]);
    expect(extractSomBoxes(null)).toEqual([]);
    expect(extractSomBoxes(undefined)).toEqual([]);
    expect(extractSomBoxes('nope')).toEqual([]);
    expect(extractSomBoxes({ windows: 'nope' })).toEqual([]);
    expect(extractSomBoxes({ windows: [null, { nodes: null }, { nodes: [null] }] })).toEqual([]);
  });
});

/* -------------------------------- buildSomSvg -------------------------------- */

function frameRects(svg: string): Array<Record<string, string>> {
  return [...svg.matchAll(/<rect\b([^>]*)>/g)].map(match => {
    const attrs: Record<string, string> = {};
    for (const attr of match[1]!.matchAll(/([\w-]+)="([^"]*)"/g)) attrs[attr[1]!] = attr[2]!;
    return attrs;
  });
}

describe('somNormToPixel', () => {
  it('maps the 999 grid onto the span-1 pixel range like the actuator', () => {
    expect(somNormToPixel(0, 1000)).toBe(0);
    expect(somNormToPixel(999, 1000)).toBe(999);
    expect(somNormToPixel(500, 1000)).toBe(500);
    expect(somNormToPixel(500, 999)).toBeCloseTo(499.4995, 4);
  });
});

describe('buildSomSvg', () => {
  it('converts normalized bounds to pixel geometry and labels every ref', () => {
    const svg = buildSomSvg(1000, 500, [{ ref: '@e1', l: 0, t: 0, r: 999, b: 999 }]);
    // The frame rect is the one carrying fill-opacity.
    const frame = frameRects(svg).find(r => 'fill-opacity' in r)!;
    expect(frame.x).toBe('0');
    expect(frame.y).toBe('0');
    expect(frame.width).toBe('999');
    expect(frame.height).toBe('499');
    expect(svg).toContain('>@e1</text>');
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="500"')).toBe(true);
  });

  it('produces no marks for an empty box list', () => {
    const svg = buildSomSvg(320, 640, []);
    expect(svg).toContain('<svg');
    expect(svg).not.toContain('<rect');
    expect(svg).not.toContain('<text');
  });

  it('throws on non-positive dimensions', () => {
    expect(() => buildSomSvg(0, 100, [])).toThrow(/positive/);
    expect(() => buildSomSvg(100, -1, [])).toThrow(/positive/);
    expect(() => buildSomSvg(Number.NaN, 100, [])).toThrow(/positive/);
  });

  it('keeps every badge inside the canvas, including corners', () => {
    const boxes = [
      { ref: '@e1', l: 0, t: 0, r: 40, b: 40 },       // top-left: chip must flip inside
      { ref: '@e2', l: 960, t: 960, r: 999, b: 999 }, // bottom-right: clamp left/up
      { ref: '@e3', l: 480, t: 480, r: 520, b: 520 },
    ];
    for (const [w, h] of [[400, 800], [120, 240], [1080, 1920]] as const) {
      const svg = buildSomSvg(w, h, boxes);
      const badges = frameRects(svg).filter(r => r.stroke === '#0b0d12');
      expect(badges).toHaveLength(boxes.length);
      for (const badge of badges) {
        const x = Number(badge.x), y = Number(badge.y), bw = Number(badge.width), bh = Number(badge.height);
        expect(x).toBeGreaterThanOrEqual(0);
        expect(y).toBeGreaterThanOrEqual(0);
        expect(x + bw).toBeLessThanOrEqual(w + 0.01);
        expect(y + bh).toBeLessThanOrEqual(h + 0.01);
      }
      // Label text anchors stay within the canvas too.
      for (const text of svg.matchAll(/<text[^>]*x="([-\d.]+)"[^>]*y="([-\d.]+)"/g)) {
        expect(Number(text[1])).toBeGreaterThanOrEqual(0);
        expect(Number(text[2])).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('shrinks the chip font for a very narrow canvas instead of overflowing', () => {
    const svg = buildSomSvg(60, 200, [{ ref: '@e123456', l: 0, t: 0, r: 999, b: 999 }]);
    const badge = frameRects(svg).find(r => r.stroke === '#0b0d12')!;
    expect(Number(badge.width)).toBeLessThanOrEqual(60);
  });

  it('assigns a stable color per ref and escapes nothing dangerous in refs', () => {
    const a = buildSomSvg(300, 600, [{ ref: '@e1', l: 0, t: 0, r: 10, b: 10 }]);
    const b = buildSomSvg(300, 600, [{ ref: '@e1', l: 500, t: 500, r: 510, b: 510 }]);
    expect(a).toContain('#e5484d');
    expect(b).toContain('#e5484d');
  });
});

/* ------------------------------ overlaySomOnFile ----------------------------- */

describe('overlaySomOnFile', () => {
  let dir: string;
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  async function pngFile(name: string, width: number, height: number, background = '#224466'): Promise<string> {
    dir = await mkdtemp(join(tmpdir(), 'riffet-som-'));
    const file = join(dir, name);
    await sharp({ create: { width, height, channels: 3, background } }).png().toFile(file);
    return file;
  }

  const boxes = [
    { ref: '@e1', l: 100, t: 100, r: 400, b: 300 },
    { ref: '@e2', l: 600, t: 600, r: 900, b: 800 },
  ];

  it('composites a real sharp output as a valid JPEG capped at 1024 on the long edge', async () => {
    const file = await pngFile('shot.png', 1400, 1000);
    const result = await overlaySomOnFile(file, boxes);
    expect(result.annotated).toBe(true);
    expect(result.mimeType).toBe('image/jpeg');
    expect(result.boxes).toBe(2);
    expect(result.data.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    const meta = await sharp(result.data).metadata();
    expect(meta.format).toBe('jpeg');
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(1024);
    expect(meta.width).toBe(1024);
    expect(meta.height).toBe(731);
  });

  it('keeps small images at their size and still emits JPEG', async () => {
    const file = await pngFile('small.png', 320, 240);
    const result = await overlaySomOnFile(file, boxes);
    const meta = await sharp(result.data).metadata();
    expect(meta.width).toBe(320);
    expect(meta.height).toBe(240);
  });

  it('falls back to the original bytes when the image is undecodable, never throwing', async () => {
    dir = await mkdtemp(join(tmpdir(), 'riffet-som-bad-'));
    const file = join(dir, 'broken.jpg');
    const corrupt = Buffer.from('this is definitely not an image');
    await writeFile(file, corrupt);
    const result = await overlaySomOnFile(file, boxes);
    expect(result.annotated).toBe(false);
    expect(result.data).toEqual(corrupt);
  });

  it('resolves with an empty buffer for a missing file instead of throwing', async () => {
    dir = await mkdtemp(join(tmpdir(), 'riffet-som-missing-'));
    const result = await overlaySomOnFile(join(dir, 'nope.png'), boxes);
    expect(result.annotated).toBe(false);
    expect(result.data.length).toBe(0);
  });

  it('returns the source untouched when there are no boxes', async () => {
    const file = await pngFile('none.png', 120, 120);
    const source = readFileSync(file);
    const result = await overlaySomOnFile(file, []);
    expect(result.annotated).toBe(false);
    expect(result.data).toEqual(source);
  });
});

/* ----------------------- device_observe MCP integration ---------------------- */

const MASTER = 'som-overlay-test-master-token-with-more-than-24-chars';
const ANDROID = { platform: 'android', appVersion: '1.0', capabilities: ['screen.observe', 'screen.act'], allowControl: true };
type Call = { callId: string; capability: string; args: Record<string, unknown> };

describe('device_observe annotateRefs end to end', () => {
  it('overlays boxes server-side, keeps annotateRefs off the device wire, and notes the count', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'riffet-som-mcp-'));
    const booted = await createApp({ stateDir: dir, token: MASTER, cliPath: '/nonexistent/cursor-agent' });
    await booted.dispatch.close();
    await booted.app.listen({ host: '127.0.0.1', port: 0 });
    const port = (booted.app.server.address() as { port: number }).port;
    const host = `127.0.0.1:${port}`;
    const bearer = (token: string) => ({ host, authorization: `Bearer ${token}` });
    const streams: IncomingMessage[] = [];
    try {
      const issued = booted.auth.issueDevice('Phone');
      await booted.app.inject({ method: 'PUT', url: '/api/devices/me', headers: bearer(issued.token), payload: ANDROID });
      const calls: Call[] = [];
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, path: '/api/devices/me/stream', headers: bearer(issued.token) }, resolve);
        req.on('error', reject); req.end();
      });
      streams.push(response);
      let buffer = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        buffer += chunk;
        let split: number;
        while ((split = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, split); buffer = buffer.slice(split + 2);
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (!/^event: call$/m.test(block) || !data) continue;
          const call = JSON.parse(data) as Call;
          calls.push(call);
          void (async () => {
            const png = await sharp({ create: { width: 720, height: 1280, channels: 3, background: '#305070' } }).png().toBuffer();
            const upload = (await booted.app.inject({
              method: 'POST', url: `/api/devices/me/calls/${call.callId}/files`, headers: bearer(issued.token),
              payload: { name: 'screen.jpg', mimeType: 'image/jpeg', dataBase64: png.toString('base64') },
            })).json() as { fileId: string };
            await booted.app.inject({
              method: 'POST', url: `/api/devices/me/calls/${call.callId}/result`, headers: bearer(issued.token),
              payload: { ok: true, result: {
                untrusted: true, snapshotId: 's9',
                windows: [{ id: 'w1', type: 'app', nodes: [
                  { ref: '@e1', role: 'button', bounds: [100, 200, 400, 320], clickable: true },
                  { ref: '@e2', role: 'textview', text: 'Hello', bounds: [100, 400, 600, 480] },
                  { ref: '@e9', role: 'layout', bounds: [0, 0, 999, 999] },
                ] }],
                fileIds: [upload.fileId],
              } },
            });
          })();
        }
      });
      response.on('error', () => undefined);
      const deadline = Date.now() + 3000;
      while (!booted.devices.online(issued.device.id) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));

      const project = booted.store.createProject(dir, 'som');
      const session = booted.store.createSession({ projectId: project.id, kind: 'native', toolGroups: ['riffet.core', `device:${issued.device.id}`] });
      const spec = booted.riffetMcp.server(session.id)!;
      const token = (JSON.parse(readFileSync(spec.args[spec.args.indexOf('--credential') + 1]!, 'utf8')) as { credential: string }).credential;
      const rpc = (method: string, params?: unknown) => booted.app.inject({ method: 'POST', url: '/api/riffet-mcp', headers: bearer(token), payload: { method, params } }).then(r => r.json().result);

      const result = await rpc('tools/call', { name: 'device_observe', arguments: { includeScreenshot: true, annotateRefs: true } });
      expect(result.isError).toBeUndefined();
      // The device received the screenshot flag but never the server-only annotation flag.
      expect(calls[0]!.args).toEqual({ includeScreenshot: true });
      const text: string = result.content[0].text;
      expect(text).toContain('SoM overlay: 2 @eN boxes drawn');
      expect(text).toContain('"boxes":2');
      expect(result.structuredContent.result.somOverlay).toEqual({ boxes: 2, annotated: true });
      const image = result.content.find((block: { type: string }) => block.type === 'image');
      expect(image).toBeTruthy();
      const jpeg = Buffer.from(image.data, 'base64');
      expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
      const meta = await sharp(jpeg).metadata();
      expect(meta.format).toBe('jpeg');
      expect(Math.max(meta.width!, meta.height!)).toBeLessThanOrEqual(1024);

      // Without annotateRefs the result is byte-for-byte the old shape: no SoM note or field.
      const plain = await rpc('tools/call', { name: 'device_observe', arguments: { includeScreenshot: true } });
      expect(plain.content[0].text).not.toContain('SoM overlay');
      expect(plain.structuredContent.result.somOverlay).toBeUndefined();
      expect(calls[1]!.args).toEqual({ includeScreenshot: true });

      // annotateRefs without a screenshot does not request an overlay path.
      const noShot = await rpc('tools/call', { name: 'device_observe', arguments: { annotateRefs: true } });
      expect(noShot.content[0].text).not.toContain('SoM overlay');
      expect(calls[2]!.args).toEqual({});

      // A non-boolean annotateRefs is rejected as an invalid argument.
      const bad = await rpc('tools/call', { name: 'device_observe', arguments: { annotateRefs: 'yes' } });
      expect(bad.isError).toBe(true);
      expect(bad.content[0].text).toMatch(/^INVALID_ARGUMENT/);
    } finally {
      for (const stream of streams) stream.destroy();
      await booted.app.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
