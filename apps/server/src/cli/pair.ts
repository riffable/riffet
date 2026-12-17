import { isIP } from 'node:net';
import { create as createQr } from 'qrcode';
import { isLoopbackHost, isWildcardHost } from '../connection-addresses.js';
import { pairingPayload } from '../pairing.js';
import { CliError, MARK, err, out, printJson, printLines, width } from './ui.js';
import { accessToken, requireActive, stateDir } from './context.js';

export interface PairingDaemon { host: string; port: number; instanceId: string }
export interface CliPairing {
  localUrl: string;
  urls: string[];
  code: string;
  expiresAt: number;
  qrPayload: string;
}
function url(host: string,port: number,scheme='http'): string {
  return `${scheme}://${host.includes(':')?`[${host}]`:host}:${port}`;
}
/** `--url`: the origin clients reach this server by (a VPN name, an SSH tunnel, an HTTPS front door). */
export function publicOrigin(value: string): URL {
  let parsed: URL;
  try { parsed=new URL(/^https?:\/\//i.test(value)?value:`http://${value}`); } catch { throw new CliError(`--url is not an address: ${value}`); }
  if(!['http:','https:'].includes(parsed.protocol)||parsed.username||parsed.password||parsed.pathname!=='/'||parsed.search||parsed.hash)throw new CliError('--url takes only a scheme, host and port, such as https://riffet.example.com');
  return parsed;
}
export function localServerUrl(record: PairingDaemon): string {
  return url(isWildcardHost(record.host)?'127.0.0.1':record.host,record.port);
}
/** Authenticate locally, then issue exactly one short-lived code. The master token is never returned. */
export async function requestCliPairing(record: PairingDaemon,token: string,fetcher: typeof fetch=fetch,options: {url?: URL}={}): Promise<CliPairing> {
  // A tunnel or front door reaches a loopback listener, so a named address lifts the LAN requirement.
  if(isLoopbackHost(record.host)&&!options.url)throw new CliError('Riffet only listens on this computer, so other devices cannot reach it',['riffet restart --host 0.0.0.0','Behind a tunnel or proxy: `riffet pair --url <address>`']);
  const localUrl=localServerUrl(record);
  const login=await fetcher(`${localUrl}/api/auth/login`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token}),signal:AbortSignal.timeout(3000)});
  if(!login.ok)throw new CliError(`The running server refused the access token (HTTP ${login.status})`,['Check that --state-dir points at the directory this server uses']);
  const {csrfToken}=await login.json() as {csrfToken?:unknown};
  const cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).find(value=>value.startsWith('cw_session='));
  if(typeof csrfToken!=='string'||!cookie)throw new CliError('The running server did not return a login session');
  const response=await fetcher(`${localUrl}/api/pairing/code`,{method:'POST',headers:{'content-type':'application/json',cookie,'x-csrf-token':csrfToken},body:'{}',signal:AbortSignal.timeout(3000)});
  if(!response.ok)throw new CliError(`Could not issue a pairing code (HTTP ${response.status})`,['riffet restart']);
  const body=await response.json() as {code?:unknown;expiresAt?:unknown;hosts?:unknown;host?:unknown;port?:unknown;scheme?:unknown;payload?:unknown;tlsFingerprint?:unknown;localOnly?:boolean};
  if(typeof body.code!=='string'||!body.code||typeof body.expiresAt!=='number'||body.expiresAt<=Date.now())throw new CliError('The running server returned an invalid or expired pairing code');
  const fp=typeof body.tlsFingerprint==='string'?body.tlsFingerprint:undefined;
  if(options.url){
    const scheme=options.url.protocol==='https:'?'https':'http';
    const host=options.url.hostname.replace(/^\[|\]$/g,'');
    const port=options.url.port?Number(options.url.port):scheme==='https'?443:80;
    // An explicit tunnel or proxy may terminate TLS itself. Only the listener's own addresses attest its certificate.
    const direct=port===body.port&&Array.isArray(body.hosts)&&body.hosts.includes(host);
    return {localUrl,urls:[options.url.origin],code:body.code,expiresAt:body.expiresAt,qrPayload:pairingPayload({scheme,hosts:[host],port},body.code,direct?fp:undefined)};
  }
  const unreachable=()=>new CliError('This computer has no network address other devices can reach',['Connect to a network, then `riffet pair` again']);
  if(body.localOnly)throw unreachable();
  // Use the same bytes as the web SVG. In particular, keep the certificate and any future fields.
  if(body.payload!==undefined){
    const invalid=()=>new CliError('The running server returned an invalid pairing QR');
    if(typeof body.payload!=='string')throw invalid();
    let qr;
    try { qr=JSON.parse(body.payload); } catch { throw invalid(); }
    const scheme=qr?.scheme===undefined?'http':qr.scheme;
    if(qr?.v!==1||qr.code!==body.code||!Number.isInteger(qr.port)||qr.port<1||qr.port>65535||!['http','https'].includes(scheme))throw invalid();
    if(qr.hosts!==undefined&&!Array.isArray(qr.hosts))throw invalid();
    const hosts=[...new Set<string>([qr.host,...(qr.hosts??[])])];
    if(hosts.some(host=>typeof host!=='string'||!host))throw invalid();
    if(hosts.some(host=>isLoopbackHost(host)||isWildcardHost(host)))throw unreachable();
    return {localUrl,urls:hosts.map(host=>url(host,qr.port,scheme)),code:body.code,expiresAt:body.expiresAt,qrPayload:body.payload};
  }
  // Compatibility with servers that only returned addresses and a code.
  const wildcard=isWildcardHost(record.host);
  const hosts=Array.isArray(body.hosts)?body.hosts.filter((host):host is string=>typeof host==='string'&&Boolean(host)&&!isLoopbackHost(host)&&!isWildcardHost(host)):[];
  // A listener bound to one interface cannot serve the other interfaces returned by older servers.
  const candidates=[...new Set(wildcard?hosts:hosts.filter(host=>host.toLowerCase()===record.host.toLowerCase()))];
  if(!wildcard&&!candidates.length)candidates.push(record.host);
  // Prefer a literal LAN address, which works even if a client cannot resolve the Mac's mDNS name.
  if(typeof body.host==='string'&&candidates.includes(body.host)){
    candidates.splice(candidates.indexOf(body.host),1);candidates.unshift(body.host);
  }else candidates.sort((left,right)=>Number(isIP(right)===4)-Number(isIP(left)===4));
  if(!candidates.length)throw unreachable();
  const scheme=body.scheme==='https'?'https':'http';
  const port=typeof body.port==='number'&&Number.isInteger(body.port)&&body.port>0&&body.port<=65535?body.port:record.port;
  const urls=candidates.map(host=>url(host,port,scheme));
  const qrPayload=pairingPayload({scheme,hosts:candidates,port},body.code,fp);
  return {localUrl,urls,code:body.code,expiresAt:body.expiresAt,qrPayload};
}
// Each character holds four quadrants (top left, top right, bottom left, bottom right).
// A module spans two half-columns in a regular terminal, three in Riffet's taller default cells.
const quadrants = ' ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█';

export function formatCliPairing(pairing: CliPairing): string[] {
  const columns = process.stdout.columns || 80;
  const info = [out.dim('Code') + '  ' + out.bold(out.accent(pairing.code)), '', ...pairing.urls.map(value => out.url(value))];
  const margin = 2;
  const tall = process.env.RIFFET_SHELL_INTEGRATION === '1';
  const infoWidth = Math.max(...info.map(width));
  function layout(level: 'M' | 'L') {
    const { modules } = createQr(pairing.qrPayload, { errorCorrectionLevel: level });
    const size = modules.size + 2 * margin;
    const halfColumns = Math.min(size * (tall ? 3 : 2), columns * 2);
    const qrWidth = Math.ceil(halfColumns / 2);
    const indent = ' '.repeat(Math.min(2, columns - qrWidth));
    const rows = Math.ceil(size / 2);
    const side = rows >= info.length && indent.length + qrWidth + 3 + infoWidth <= columns;
    return { modules, size, halfColumns, indent, rows, side };
  }
  // Keep standard error correction whenever the symbol and countdown fit the viewport.
  const normal = layout('M');
  const fits = normal.size <= columns && normal.rows + (normal.side ? 0 : info.length) + 1 <= (process.stdout.rows || 24);
  const { modules, size, halfColumns, indent, rows, side } = fits ? normal : layout('L');
  if (size > columns) return info;
  const top = Math.floor((rows - info.length) / 2);
  // The ANSI "white" in a light theme can be nearly as dark as its black. Use the fixed color cube when available.
  const ink = process.stdout.hasColors?.(256) ? '\x1b[38;5;16;48;5;231m' : '\x1b[30;107m';
  const bit = (x: number, y: number) => {
    const col = Math.floor((x + 0.5) * size / halfColumns) - margin, row = y - margin;
    return col < 0 || col >= modules.size || row < 0 || row >= modules.size ? 0 : modules.get(row, col);
  };
  const lines: string[] = [];
  for (let y = 0; y < size; y += 2) {
    let line = '';
    for (let x = 0; x < halfColumns; x += 2) {
      const upper = bit(x, y) | (bit(x + 1, y) << 1);
      const lower = bit(x, y + 1) | (bit(x + 1, y + 1) << 1);
      line += quadrants[upper | (lower << 2)];
    }
    const label = side && info[lines.length - top];
    lines.push(indent + ink + line + '\x1b[0m' + (label ? '   ' + label : ''));
  }
  return side ? lines : [...info.map(line => line && indent + line), ...lines];
}

const remaining = (expiresAt: number) => {
  const seconds = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

/** `riffet pair`. In a terminal the expiry counts down until the code lapses or Ctrl+C. */
export async function pair(options: { stateDir: string; json?: boolean; url?: string }): Promise<void> {
  const dir = stateDir(options.stateDir);
  const url = options.url ? publicOrigin(options.url) : undefined;
  const record = await requireActive(dir);
  const pairing = await requestCliPairing(record, accessToken(dir), fetch, { url });
  if (options.json) { printJson(pairing); return; }
  if (!process.stdout.isTTY) {
    printLines([...pairing.urls.map(value => `address ${value}`), `code ${pairing.code}`, `expires ${new Date(pairing.expiresAt).toISOString()}`]);
    return;
  }
  printLines(formatCliPairing(pairing));
  const status = () => {
    const time = `  ${err.dim('Expires in')} ${err.bold(remaining(pairing.expiresAt))}`;
    const detail = err.dim(' · one use · share only with a device you trust');
    return width(time + detail) <= (process.stderr.columns || 80) ? time + detail : time;
  };
  process.stderr.write(status());
  await new Promise<void>(done => {
    const close = () => { clearInterval(timer); process.off('SIGINT', interrupt); process.stderr.write('\n'); done(); };
    const interrupt = () => close();
    const timer = setInterval(() => {
      if (Date.now() >= pairing.expiresAt) {
        process.stderr.write(`\r\x1b[2K  ${err.warn(MARK.warn)} ${err.dim('Expired')}  ${err.dim(MARK.arrow)} ${err.cmd('riffet pair')}`);
        close();
        return;
      }
      process.stderr.write('\r\x1b[2K' + status());
    }, 1000);
    process.once('SIGINT', interrupt);
  });
}
