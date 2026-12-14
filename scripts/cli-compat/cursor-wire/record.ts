// Recording proxy between cursor-agent and a Cursor server. Upstream comes only from the arguments.
import { appendFileSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { labelForPath, type Exchange } from './recording.js';

const SENSITIVE_HEADER = /authorization|cookie|api[-_]?key|token|secret|password|credential|session/i;
/** Exchanges whose bodies are withheld entirely. */
const AUTH_PATH = /^\/auth(\/|$)/;

export function redactHeaders(h: IncomingHttpHeaders): Record<string, string | string[] | undefined> {
  return Object.fromEntries(Object.entries(h).map(([k, v]) => [k, SENSITIVE_HEADER.test(k) ? '<redacted>' : v]));
}

export interface RecordOptions {
  listen: number;
  upstream: string;
  out: string;
}

export function parseRecordArgs(argv: string[]): RecordOptions {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const listen = Number(get('--listen'));
  const upstream = get('--upstream');
  const out = get('--out');
  if (!Number.isInteger(listen) || listen < 1 || listen > 65535 || !upstream || !out) {
    throw new Error('usage: cursor-wire record --listen <port> --upstream <url> --out <file.jsonl>');
  }
  const u = new URL(upstream);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('--upstream must be an http(s) URL');
  return { listen, upstream, out };
}

export function startRecordingProxy(opts: RecordOptions): Promise<{ close(): void; port: number }> {
  const target = new URL(opts.upstream);
  const secure = target.protocol === 'https:';
  const send = secure ? httpsRequest : httpRequest;
  let seq = 0;
  const server = createServer((req, res) => {
    const id = ++seq;
    const t0 = Date.now();
    const pathname = new URL(req.url ?? '/', 'http://x').pathname;
    const withheld = AUTH_PATH.test(pathname);
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      const body = Buffer.concat(parts);
      const up = send(
        { host: target.hostname, port: target.port || (secure ? 443 : 80), method: req.method, path: req.url, headers: { ...req.headers, host: target.host } },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          const chunks: { t: number; b: string }[] = [];
          let done = false;
          const write = (how: string): void => {
            if (done) return;
            done = true;
            const ex: Exchange = {
              label: labelForPath(pathname), id, how, method: req.method, path: pathname, t0,
              reqHeaders: redactHeaders(req.headers), reqBody: withheld ? '' : body.toString('base64'),
              status: upRes.statusCode, resHeaders: redactHeaders(upRes.headers), chunks: withheld ? [] : chunks,
              ms: Date.now() - t0, ...(withheld ? { redacted: true } : {}),
            };
            appendFileSync(opts.out, `${JSON.stringify(ex)}\n`);
          };
          upRes.on('data', (c: Buffer) => {
            chunks.push({ t: Date.now() - t0, b: c.toString('base64') });
            res.write(c);
          });
          upRes.on('end', () => { res.end(); write('end'); });
          upRes.on('error', () => write('upstream-error'));
          res.on('close', () => write('client-close'));
        },
      );
      up.on('error', (e) => {
        const ex: Exchange = { label: labelForPath(pathname), id, path: pathname, t0, error: e.message, how: 'error' };
        appendFileSync(opts.out, `${JSON.stringify(ex)}\n`);
        res.destroy();
      });
      up.end(body);
    });
  });
  writeFileSync(opts.out, '', { flag: 'a' });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.listen, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ close: () => server.close(), port: typeof addr === 'object' && addr ? addr.port : opts.listen });
    });
  });
}

export async function cmdRecord(argv: string[]): Promise<number> {
  const opts = parseRecordArgs(argv);
  const proxy = await startRecordingProxy(opts);
  console.log(`recording 127.0.0.1:${proxy.port} -> ${new URL(opts.upstream).origin} into ${opts.out} (Ctrl-C to stop)`);
  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  proxy.close();
  return 0;
}
