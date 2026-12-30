import { describe,it,expect,vi } from 'vitest';
import { createHash,createHmac,generateKeyPairSync } from 'node:crypto';
import QRCode from 'qrcode';
import { mkdtempSync,readFileSync,rmSync,statSync } from 'node:fs';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyRequest } from 'fastify';
import { Auth } from './auth.js';
import { createPairingCode } from './pairing.js';
import { createApp } from './app.js';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AdbRunner } from './riffet-mcp/adb.js';
import type { ApnsTransport } from './push/apns.js';
import { seedRun } from './store/testing.js';
import { VIRTUAL_SCREEN_BUDGET } from '../../../packages/contracts/src/budgets.js';

const TOKEN='test-access-token-with-more-than-24-characters';
function makeAuth() { const dir=mkdtempSync(join(tmpdir(),'riffet-devices-')); return {dir,auth:new Auth(dir,{token:TOKEN})}; }
function bearer(token?:string,csrf?:string) {
  return {headers:{...(token?{authorization:`Bearer ${token}`}:{}),...(csrf?{'x-csrf-token':csrf}:{})}} as unknown as FastifyRequest;
}

describe('paired device credentials',()=>{
  it('authenticates a bearer token without CSRF and never discloses a hash',()=>{
    const {dir,auth}=makeAuth();
    try {
      const issued=auth.issueDevice('iPhone');
      expect(issued.token).toMatch(/^wkn_[0-9a-f]{16}_.+$/);
      expect(issued.device).not.toHaveProperty('hash');
      expect(auth.authenticate(bearer(issued.token))).toEqual({kind:'device',deviceId:issued.device.id});
      // A device proves itself with the token, so even a mutating call owes no CSRF header.
      expect(()=>auth.authenticate(bearer(issued.token),true)).not.toThrow();
      const listed=auth.listDevices();
      expect(listed).toHaveLength(1);
      expect(Object.keys(listed[0]!)).not.toContain('hash');
      expect(JSON.stringify(listed)).not.toContain(issued.token);
      expect(statSync(join(dir,'devices.json')).mode & 0o777).toBe(0o600);
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
  it('rejects a tampered token and an unknown device id',()=>{
    const {dir,auth}=makeAuth();
    try {
      const issued=auth.issueDevice('iPad');
      const tampered=issued.token.slice(0,-1)+(issued.token.endsWith('A')?'B':'A');
      expect(()=>auth.authenticate(bearer(tampered))).toThrow();
      expect(()=>auth.authenticate(bearer(`wkn_${'0'.repeat(16)}_${'a'.repeat(43)}`))).toThrow();
      expect(auth.authenticate(bearer(issued.token)).kind).toBe('device');
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
  it('stops accepting a token once its device is revoked',()=>{
    const {dir,auth}=makeAuth();
    try {
      const issued=auth.issueDevice('Pixel');
      expect(auth.revokeDevice(issued.device.id)).toBe(true);
      expect(auth.revokeDevice(issued.device.id)).toBe(false);
      expect(()=>auth.authenticate(bearer(issued.token))).toThrow();
      expect(auth.listDevices()).toHaveLength(0);
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
});

describe('device pairing over HTTP',()=>{
  const host={host:'127.0.0.1:4317'};
  const FRONT_DOOR_TOKEN='front-door-test-master-token-with-more-than-24-characters';
  async function boot(allowedHosts?:string[]) {
    const stateDir=await mkdtemp(join(tmpdir(),'riffet-pair-app-'));
    // Token-free mode refuses any proxied request, so a front door needs a signed-in session.
    const {app}=await createApp({stateDir,...(allowedHosts?{token:FRONT_DOOR_TOKEN}:{auth:false}),allowedHosts,cliPath:'/nonexistent/cursor-agent'});
    const status=allowedHosts
      ?await app.inject({method:'POST',url:'/api/auth/login',headers:host,payload:{token:FRONT_DOOR_TOKEN}})
      :await app.inject({method:'GET',url:'/api/auth/status',headers:host});
    const cookie=String(status.headers['set-cookie']).split(';')[0]!;
    const session={...host,cookie,'x-csrf-token':(status.json() as {csrfToken:string}).csrfToken};
    return {app,session,stateDir,cleanup:async()=>{await app.close();await rm(stateDir,{recursive:true,force:true});}};
  }
  it('mints a pairing code whose QR carries the code and never the master token',async()=>{
    const {app,session,stateDir,cleanup}=await boot();
    const qr=vi.spyOn(QRCode,'toString');
    try {
      await app.listen({host:'127.0.0.1',port:0});
      const response=await app.inject({method:'POST',url:'/api/pairing/code',headers:session,payload:{name:'Desk'}});
      expect(response.statusCode).toBe(200);
      const body=response.json() as {code:string;expiresAt:number;qr:string;payload:string;host:string;hosts:string[];port:number;localOnly:boolean;baseUrl:string};
      expect(body.code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{8}$/);
      expect(body.expiresAt).toBeGreaterThan(Date.now());
      expect(body.qr).toContain('<svg');
      expect(body.hosts).toEqual(['127.0.0.1']);
      expect(body.host).toBe(body.hosts[0]);
      expect(body.localOnly).toBe(true);
      expect(body.port).toBe((app.server.address() as {port:number}).port);
      expect(body.baseUrl).toBe(`http://127.0.0.1:${body.port}`);
      expect(JSON.parse(String(qr.mock.calls[0]?.[0]))).toMatchObject({v:1,host:body.host,port:body.port,code:body.code});
      expect(body.payload).toBe(String(qr.mock.calls[0]?.[0]));
      // A device token is what pairing hands out; the master access token must never leave this route.
      const master=readFileSync(join(stateDir,'access-token'),'utf8').trim();
      expect(master.length).toBeGreaterThan(20);
      expect(body).not.toHaveProperty('token');
      expect(response.body).not.toContain(master);
      expect(body.qr).not.toContain(master);
      // The QR is only useful while the code is alive, and the code is single-use.
      expect((await app.inject({method:'POST',url:'/api/devices/pair',headers:host,payload:{code:body.code,name:'Desk Phone'}})).statusCode).toBe(200);
      expect((await app.inject({method:'POST',url:'/api/devices/pair',headers:host,payload:{code:body.code,name:'Replay'}})).statusCode).toBe(401);
    } finally { qr.mockRestore();await cleanup(); }
  });
  it('keeps an allowlisted TLS front door authority and rejects an unallowed host',async()=>{
    const {app,session,cleanup}=await boot(['riffet.example.test']);
    try {
      const headers={...session,host:'riffet.example.test','x-forwarded-proto':'https','x-forwarded-host':'attacker.invalid'};
      const response=await app.inject({method:'POST',url:'/api/pairing/code',headers,payload:{}});
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({host:'riffet.example.test',hosts:['riffet.example.test'],port:443,scheme:'https',baseUrl:'https://riffet.example.test:443',localOnly:false});
      expect(JSON.parse(response.json().payload)).not.toHaveProperty('fp');
      expect(response.body).not.toContain('attacker.invalid');
      const denied=await app.inject({method:'POST',url:'/api/pairing/code',headers:{...headers,host:'attacker.invalid'},payload:{}});
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error.code).toBe('INVALID_HOST');
    } finally { await cleanup(); }
  });
  it('pairs without a session, lists devices, and revokes them',async()=>{
    const {app,cleanup}=await boot();
    try {
      const pairing=createPairingCode();
      const paired=await app.inject({method:'POST',url:'/api/devices/pair',headers:host,payload:{code:` ${pairing.code.toLowerCase()} `,name:'My Phone'}});
      expect(paired.statusCode).toBe(200);
      const {device,token}=paired.json() as {device:{id:string;name:string};token:string};
      expect(device).toMatchObject({name:'My Phone'});
      expect(device).not.toHaveProperty('hash');
      expect(token).toMatch(/^wkn_/);
      // The code is single-use even though pairing succeeded.
      expect((await app.inject({method:'POST',url:'/api/devices/pair',headers:host,payload:{code:pairing.code,name:'Again'}})).statusCode).toBe(401);

      const auth={...host,authorization:`Bearer ${token}`};
      expect((await app.inject({method:'GET',url:'/api/devices',headers:{} })).statusCode).toBe(401);
      const listed=await app.inject({method:'GET',url:'/api/devices',headers:auth});
      expect(listed.statusCode).toBe(200);
      expect(JSON.stringify(listed.json())).not.toContain('hash');
      expect((listed.json() as {devices:unknown[]}).devices).toHaveLength(1);
      expect((await app.inject({method:'GET',url:'/api/bootstrap',headers:auth})).json()).toMatchObject({csrfToken:''});
      expect((await app.inject({method:'GET',url:'/api/auth/status',headers:auth})).json()).toEqual({authenticated:true,tokenRequired:false,kind:'device'});
      // A phone that lost this server's address checks a candidate without sending the token: only the record's holder can answer.
      const nonce='n'.repeat(24);
      const proved=await app.inject({method:'POST',url:'/api/devices/prove',headers:host,payload:{device:device.id,nonce}});
      expect(proved.statusCode).toBe(200);
      const key=createHash('sha256').update(token).digest('base64url');
      const provedBody=proved.json() as {proof:string;tls:{fingerprint:string;proof:string}};
      expect(provedBody.proof).toBe(createHmac('sha256',key).update(nonce).digest('base64url'));
      expect(provedBody.tls.fingerprint).toMatch(/^[0-9A-F]{64}$/);
      expect(provedBody.tls.proof).toBe(createHmac('sha256',key).update(`riffet-tls\n${nonce}\n${provedBody.tls.fingerprint}`).digest('base64url'));
      expect((await app.inject({method:'POST',url:'/api/devices/prove',headers:host,payload:{device:'unknown',nonce}})).statusCode).toBe(404);

      expect((await app.inject({method:'DELETE',url:`/api/devices/${device.id}`,headers:auth})).json()).toEqual({ok:true});
      expect((await app.inject({method:'GET',url:'/api/devices',headers:auth})).statusCode).toBe(401);
      expect((await app.inject({method:'DELETE',url:`/api/devices/${device.id}`,headers:auth})).statusCode).toBe(401);
    } finally { await cleanup(); }
  });
  it('throttles failed pairing attempts by client address',async()=>{
    const {app,cleanup}=await boot();
    try {
      const pairing=createPairingCode();
      for(let attempt=0;attempt<10;attempt++)
        expect((await app.inject({method:'POST',url:'/api/devices/pair',headers:host,payload:{code:'AAAAAAAA',name:'Throttled'}})).statusCode).toBe(401);
      const limited=await app.inject({method:'POST',url:'/api/devices/pair',headers:host,payload:{code:pairing.code,name:'Throttled'}});
      expect(limited.statusCode).toBe(429);
      expect(limited.json().error.code).toBe('PAIRING_RATE_LIMIT');
    } finally { await cleanup(); }
  });
  it('lets only a cookie session revoke all sessions, not a device bearer',async()=>{
    const {app,cleanup}=await boot();
    try {
      const issued=(await app.inject({method:'POST',url:'/api/devices/pair',headers:host,payload:{code:createPairingCode().code,name:'Phone'}})).json() as {token:string};
      const refused=await app.inject({method:'POST',url:'/api/auth/revoke-sessions',headers:{...host,authorization:`Bearer ${issued.token}`},payload:{}});
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error.code).toBe('COOKIE_SESSION_REQUIRED');
    } finally { await cleanup(); }
  });
  it('keeps every other /api path authenticated, including a shaped traversal path',async()=>{
    const {app,cleanup}=await boot();
    try {
      expect((await app.inject({method:'GET',url:'/api/auth/../devices',headers:host})).statusCode).not.toBe(200);
      expect((await app.inject({method:'GET',url:'/api/devices',headers:host})).statusCode).toBe(401);
      expect((await app.inject({method:'POST',url:'/api/auth/logout',headers:host,payload:{}})).statusCode).toBe(401);
    } finally { await cleanup(); }
  });
});

describe('device channel',()=>{
  const MASTER='device-channel-test-master-token-with-more-than-24-characters';
  const REPORT={platform:'android',appVersion:'1.0',capabilities:['clipboard.read','notify','future.capability'],allowControl:true};
  type Event={event:string;data:any};
  async function bootChannel(stateDir?:string,adbRunner?:AdbRunner) {
    const dir=stateDir??await mkdtemp(join(tmpdir(),'riffet-device-channel-'));
    const booted=await createApp({stateDir:dir,token:MASTER,cliPath:'/nonexistent/cursor-agent',adbRunner});
    await booted.dispatch.close();
    await booted.app.listen({host:'127.0.0.1',port:0});
    const port=(booted.app.server.address() as {port:number}).port;
    const headers=(token:string)=>({host:`127.0.0.1:${port}`,authorization:`Bearer ${token}`});
    const opened:Array<{close:()=>void}>=[];
    /** A device's stream, collecting its events. */
    const stream=async(token:string,path='/api/devices/me/stream')=>{
      const events:Event[]=[];
      const response=await new Promise<import('node:http').IncomingMessage>((resolve,reject)=>{
        const req=httpRequest({host:'127.0.0.1',port,path,headers:headers(token)},resolve);req.on('error',reject);req.end();
      });
      let buffer='';
      response.setEncoding('utf8');
      response.on('data',(chunk:string)=>{
        buffer+=chunk;
        let split:number;
        while((split=buffer.indexOf('\n\n'))>=0){
          const block=buffer.slice(0,split);buffer=buffer.slice(split+2);
          const event=/^event: (.+)$/m.exec(block)?.[1],data=/^data: (.+)$/m.exec(block)?.[1];
          if(event&&data)events.push({event,data:JSON.parse(data)});
        }
      });
      response.on('error',()=>undefined);
      const handle={status:response.statusCode,events,close:()=>response.destroy()};
      opened.push(handle);
      return handle;
    };
    const mcp=(sessionId:string)=>{
      const spec=booted.riffetMcp.server(sessionId)!;
      const token=(JSON.parse(readFileSync(spec.args[spec.args.indexOf('--credential')+1]!,'utf8')) as {credential:string}).credential;
      return (method:string,params?:unknown)=>booted.app.inject({method:'POST',url:'/api/riffet-mcp',headers:headers(token),payload:{method,params}}).then(response=>response.json().result);
    };
    const close=async()=>{for(const item of opened)item.close();await booted.app.close();};
    return {...booted,dir,port,headers,stream,mcp,close};
  }
  const until=async(check:()=>boolean,ms=3000)=>{const deadline=Date.now()+ms;while(!check()&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));expect(check()).toBe(true);};

  it('lists a Windows device with its reported window capture and appearance capabilities', async () => {
    const booted = await bootChannel();
    try {
      const { device, token } = booted.auth.issueDevice('Windows PC');
      const headers = booted.headers(token);
      const report = { ...REPORT, platform: 'windows', capabilities: ['window.capture', 'riffet.appearance'] };
      const reported = await booted.app.inject({ method: 'PUT', url: '/api/devices/me', headers, payload: report });
      expect(reported.statusCode, reported.body).toBe(200);

      const listed = await booted.app.inject({ method: 'GET', url: '/api/devices', headers });
      expect(listed.json().devices).toMatchObject([{ id: device.id, ...report }]);
    } finally {
      await booted.close();
      await rm(booted.dir, { recursive: true, force: true });
    }
  });

  it('lists native appearance in the main assistant before a device grant and checks the grant at each call', async () => {
    const booted = await bootChannel();
    const available = vi.spyOn(booted.nativeBackends, 'assertAvailable').mockImplementation(() => undefined);
    const status = vi.spyOn(booted.nativeBackends, 'status');
    try {
      const source = booted.auth.issueDevice('Source Riffet');
      const target = booted.auth.issueDevice('Target Riffet');
      const reported = await booted.app.inject({
        method: 'PUT', url: '/api/devices/me', headers: booted.headers(target.token),
        // Appearance is its own switch: it must work with control explicitly off.
        payload: { ...REPORT, platform: 'mac', capabilities: ['riffet.appearance'], allowControl: false },
      });
      expect(reported.statusCode, reported.body).toBe(200);
      const connection = await booted.stream(target.token);
      await until(() => booted.devices.online(target.device.id));

      const member = await booted.team.create({ name: 'Assistant', scope: { kind: 'global' } });
      const main = booted.store.createSession({ projectId: member.projectId, agentMemberId: member.id, kind: 'native', backendId: 'codex' });
      const rpc = booted.mcp(main.id);
      const name = 'device_riffet_appearance';
      expect((await rpc('tools/list')).tools).toEqual(expect.arrayContaining([expect.objectContaining({ name })]));

      const headers = booted.headers(source.token);
      const sessionUrl = `/api/sessions/${main.id}`;
      const accepted = await booted.app.inject({
        method: 'POST', url: `${sessionUrl}/native/send`, headers,
        payload: { commandId: 'owner-appearance', text: 'Set Target Riffet to dark' },
      });
      expect(accepted.statusCode, accepted.body).toBe(202);
      const run = booted.store.getRun(accepted.json().id);
      const nativeSessionId = 'native-appearance', turnId = 'turn-appearance';
      seedRun(booted.store, run.id, { state: 'running', native: { ...run.native!, delivery: 'observed', stage: 'executing', nativeSessionId, nativeTurnId: turnId } });
      status.mockReturnValue({ phase: 'busy', activeTurn: { nativeSessionId, turnId, ownerRunId: run.id } });
      const call = (change: Record<string, string> = {}) => rpc('tools/call', {
        name, arguments: { device: target.device.id, ...change },
      });
      for (const request of [undefined, { mode: 'dark' }]) {
        expect((await call(request)).content[0].text).toContain('TOOL_NOT_AVAILABLE');
      }
      expect(connection.events.filter(item => item.event === 'call')).toHaveLength(0);

      const select = (toolGroups: string[]) => booted.app.inject({ method: 'PATCH', url: sessionUrl, headers, payload: { toolGroups } });
      const selection = await select([`device:${target.device.id}`]);
      expect(selection.statusCode, selection.body).toBe(200);
      expect((await rpc('tools/list')).tools).toEqual(expect.arrayContaining([expect.objectContaining({ name })]));

      const change = { mode: 'dark' };
      const pending = call(change);
      await until(() => connection.events.some(item => item.event === 'call'));
      const delivered = connection.events.find(item => item.event === 'call')!.data;
      expect(delivered).toMatchObject({ capability: 'riffet.appearance', sessionId: main.id, args: change });
      const current = { themeId: 'paper', mode: 'dark', themes: [{ id: 'paper', name: 'Paper' }] };
      const confirmed = await booted.app.inject({
        method: 'POST', url: `/api/devices/me/calls/${delivered.callId}/result`, headers: booted.headers(target.token),
        payload: { ok: true, result: current },
      });
      expect(confirmed.statusCode, confirmed.body).toBe(200);
      expect((await pending).structuredContent).toMatchObject({ device: target.device.id, scope: 'device', ...current });

      const disabled = await booted.app.inject({
        method: 'PUT', url: '/api/devices/me', headers: booted.headers(target.token),
        payload: { ...REPORT, platform: 'mac', capabilities: [], allowControl: false },
      });
      expect(disabled.statusCode, disabled.body).toBe(200);
      expect((await call()).content[0].text).toContain('DEVICE_CAPABILITY_MISSING');

      const cleared = await select([]);
      expect(cleared.statusCode, cleared.body).toBe(200);
      expect((await call({ mode: 'light' })).content[0].text).toContain('TOOL_NOT_AVAILABLE');
      expect(connection.events.filter(item => item.event === 'call')).toHaveLength(1);
    } finally {
      status.mockRestore();
      available.mockRestore();
      await booted.close();
      await rm(booted.dir, { recursive: true, force: true });
    }
  });

  it('sends an appearance request only to the selected live connection and never replays it', async () => {
    const booted = await bootChannel();
    try {
      const { device, token } = booted.auth.issueDevice('Phone appearance');
      await booted.app.inject({
        method: 'PUT', url: '/api/devices/me', headers: booted.headers(token),
        payload: { ...REPORT, capabilities: ['riffet.appearance'] },
      });
      const change = { sessionId: 'test-appearance', deviceId: device.id, capability: 'riffet.appearance' as const, args: { mode: 'dark' }, timeoutMs: 3_000 };
      await expect(booted.devices.call(change)).resolves.toMatchObject({ error: { code: 'DEVICE_UNREACHABLE' } });
      const first = await booted.stream(token);
      const pending = booted.devices.call(change);
      await until(() => first.events.some(item => item.event === 'call' && item.data.capability === 'riffet.appearance'));
      const other = await booted.stream(token);
      first.close();
      await expect(pending).resolves.toMatchObject({ status: 'cancelled', error: { code: 'DEVICE_RESULT_UNKNOWN' } });
      expect(other.events.some(item => item.event === 'call')).toBe(false);
    } finally {
      await booted.close();
      await rm(booted.dir, { recursive: true, force: true });
    }
  });

  it('keeps a newer canvas observation when a previous wait returns late or is cancelled', async () => {
    const b = await bootChannel();
    const id = b.auth.issueDevice('Phone').device.id;
    const ids: string[] = [];
    const disconnect = b.devices.connect(id, (event, data) => {
      if (event === 'call') ids.push((data as { callId: string }).callId);
    });
    const request = (op: string, signal?: AbortSignal) => b.devices.call({
      sessionId: 'canvas', deviceId: id, capability: 'plugin.call', timeoutMs: 3000, signal,
      args: { pluginId: 'riffet.mobile.screen-agent', op, args: {} },
    });
    try {
      const stop = new AbortController();
      const cancelled = request('wait_visual', stop.signal);
      const late = request('wait_visual');
      const latest = request('capture_frame');
      const picture = { packageName: 'example.canvas', width: 400, height: 800 };
      b.devices.answer(id, ids[2]!, { ok: true, result: { ...picture, frameId: 'new' } });
      await latest;
      b.devices.answer(id, ids[1]!, { ok: true, result: { ...picture, frameId: 'old' } });
      stop.abort();
      await Promise.all([cancelled, late]);
      expect(b.devices.currentFrame(id, 'canvas')?.frameId).toBe('new');
      expect(b.devices.currentFrame(id, 'other')).toBeUndefined();
    } finally {
      disconnect();
      await b.close();
      await rm(b.dir, { recursive: true, force: true });
    }
  });

  it('retires only the silent control stream and never replays an interrupted screen action', async () => {
    const booted = await bootChannel();
    const id = booted.auth.issueDevice('Phone').device.id;
    const probeMs = VIRTUAL_SCREEN_BUDGET.statusTimeoutMs;
    const invoke = (op: string, timeoutMs: number = probeMs) => booted.devices.call({
      sessionId: 'recovery', deviceId: id, capability: 'plugin.call', timeoutMs,
      args: { pluginId: 'riffet.mobile.virtual-screen', op, args: {} },
    });
    const dial = () => {
      const calls: string[] = [];
      const close = vi.fn();
      const disconnect = booted.devices.connect(id, (event, data) => {
        if (event === 'call') calls.push((data as { callId: string }).callId);
      }, close);
      return { calls, close, disconnect };
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const old = dial();
    try {
      const short = invoke('capture', 1000);
      vi.advanceTimersByTime(1000);
      expect((await short).error?.code).toBe('DEVICE_TIMEOUT');
      const slow = invoke('capture');
      const answered = invoke('status');
      booted.devices.answer(id, old.calls.at(-1)!, { ok: true, result: {} });
      vi.advanceTimersByTime(probeMs);
      expect((await answered).status).toBe('answered');
      expect((await slow).error?.code).toBe('DEVICE_TIMEOUT');
      expect(old.close).not.toHaveBeenCalled();

      const stalled = invoke('status');
      const write = invoke('tap', probeMs * 2);
      const replacement = dial();
      try {
        vi.advanceTimersByTime(probeMs);
        expect((await stalled).error?.code).toBe('DEVICE_TIMEOUT');
        expect((await write).error?.code).toBe('DEVICE_RESULT_UNKNOWN');
        expect(old.close).toHaveBeenCalledOnce();
        old.disconnect(); // HTTP close can arrive after the next dial.
        expect(replacement.calls).toEqual([]);
        const fresh = invoke('status');
        booted.devices.answer(id, replacement.calls[0]!, { ok: true, result: {} });
        expect((await fresh).status).toBe('answered');
        expect(replacement.close).not.toHaveBeenCalled();
        expect(old.calls).toHaveLength(5);
      } finally { replacement.disconnect(); }
    } finally {
      old.disconnect();
      vi.useRealTimers();
      await booted.close();
      await rm(booted.dir, { recursive: true, force: true });
    }
  });

  // A device answers only its own calls, once; a call made while it was away waits for it, even across a restart.
  it('isolates devices, replays queued calls on reconnect and after a restart, and keeps the first answer',async()=>{
    let booted=await bootChannel();
    try {
      const a=booted.auth.issueDevice('Phone A'),b=booted.auth.issueDevice('Phone B');
      for(const device of [a,b]){
        const reported=await booted.app.inject({method:'PUT',url:'/api/devices/me',headers:booted.headers(device.token),payload:REPORT});
        expect(reported.json()).toMatchObject({id:device.device.id,platform:'android',capabilities:['clipboard.read','notify'],allowControl:true,online:false});
      }
      // Pairing the same installation again retires the earlier record; records without an id stay.
      const old=booted.auth.issueDevice('Old install'),fresh=booted.auth.issueDevice('New install');
      for(const device of [old,fresh])await booted.app.inject({method:'PUT',url:'/api/devices/me',headers:booted.headers(device.token),payload:{...REPORT,installationId:'install-1'}});
      expect(booted.auth.device(old.device.id)).toBeUndefined();
      expect([a,b,fresh].map(item=>booted.auth.device(item.device.id)?.id)).toEqual([a.device.id,b.device.id,fresh.device.id]);
      // A browser cookie is no device: it can neither report nor listen.
      const login=await booted.app.inject({method:'POST',url:'/api/auth/login',headers:{host:`127.0.0.1:${booted.port}`},payload:{token:MASTER}});
      const cookie={host:`127.0.0.1:${booted.port}`,cookie:String(login.headers['set-cookie']).split(';')[0]!,'x-csrf-token':login.json().csrfToken};
      expect((await booted.app.inject({method:'PUT',url:'/api/devices/me',headers:cookie,payload:REPORT})).statusCode).toBe(403);
      expect((await booted.app.inject({method:'GET',url:'/api/devices/me/stream',headers:cookie})).statusCode).toBe(403);

      const project=booted.store.createProject(booted.dir,'devices');
      const session=booted.store.createSession({projectId:project.id,kind:'native',toolGroups:[`device:${a.device.id}`]});
      const rpc=booted.mcp(session.id);
      const listed=(await rpc('tools/list')).tools as Array<{name:string;inputSchema:{properties:{device:{enum:string[]}}}}>;
      expect(listed.map(tool=>tool.name)).toContain('device_clipboard_read');
      expect(listed.find(tool=>tool.name==='device_clipboard_read')!.inputSchema.properties.device.enum).toEqual([a.device.id]);
      // Not this conversation's device.
      expect((await rpc('tools/call',{name:'device_notify',arguments:{device:b.device.id,body:'hi'}})).content[0].text).toContain('DEVICE_NOT_ALLOWED');

      // An app with control off holds only its lists open: online in the list, but calls do not reach it.
      const shownOnline=()=>booted.devices.list().find(item=>item.id===a.device.id)!.online;
      const lists=await booted.stream(a.token,'/api/lists/stream');
      await until(shownOnline);
      expect(booted.devices.online(a.device.id)).toBe(false);
      lists.close();
      await until(()=>!shownOnline());

      // Connected once, then gone: the call waits for the reconnect.
      const first=await booted.stream(a.token);
      await until(()=>booted.devices.online(a.device.id));
      first.close();
      await until(()=>!booted.devices.online(a.device.id));
      const pending=rpc('tools/call',{name:'device_clipboard_read',arguments:{timeoutSeconds:20}});
      await until(()=>booted.store.db.prepare('SELECT 1 FROM device_calls WHERE settled IS NULL').all().length>0);
      const other=await booted.stream(b.token);
      const again=await booted.stream(a.token);
      await until(()=>again.events.some(item=>item.event==='call'));
      const call=again.events.find(item=>item.event==='call')!.data as {callId:string;capability:string;sessionId:string};
      expect(call).toMatchObject({capability:'clipboard.read',sessionId:session.id});
      expect(other.events.some(item=>item.event==='call')).toBe(false);
      const answer=(token:string,payload:unknown)=>booted.app.inject({method:'POST',url:`/api/devices/me/calls/${call.callId}/result`,headers:booted.headers(token),payload:payload as object});
      expect((await answer(b.token,{ok:true,result:{text:'stolen'}})).statusCode).toBe(404);
      const receipt=await answer(a.token,{ok:true,result:{text:'copied text'}});
      expect(receipt.statusCode).toBe(200);
      // A retried answer, even a different one, gets the first receipt.
      expect((await answer(a.token,{ok:true,result:{text:'second'}})).json()).toEqual(receipt.json());
      const result=await pending;
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({result:{text:'copied text'}});
      expect(((await booted.app.inject({method:'GET',url:'/api/devices',headers:cookie})).json() as {devices:Array<{id:string;online:boolean}>}).devices)
        .toEqual(expect.arrayContaining([expect.objectContaining({id:a.device.id,online:true}),expect.objectContaining({id:b.device.id,online:true})]));

      // Queued while the server is down: the call is on disk and reaches the device after the restart.
      again.close();
      void booted.devices.call({sessionId:session.id,deviceId:a.device.id,capability:'notify',args:{body:'later'},timeoutMs:60_000});
      const stateDir=booted.dir;
      await booted.close();
      booted=await bootChannel(stateDir);
      const restarted=await booted.stream(a.token);
      await until(()=>restarted.events.some(item=>item.event==='call'&&item.data.capability==='notify'));
    } finally { await booted.close();await rm(booted.dir,{recursive:true,force:true}); }
  });

  // The adb shortcut picks the phone by its installation file, never by model, and runs only the two fixed grants.
  it('matches the adb entry by installation id, runs the two grants against it and reports a refused grant',async()=>{
    const calls:string[][]=[];
    let refuse=false;
    const runner:AdbRunner=async(_adb,args)=>{
      calls.push(args);
      if(args[0]==='devices')return{ok:true,output:'List of devices attached\nAAA\tdevice model:Pixel\nBBB\tdevice model:Pixel\n'};
      if(args[3]==='cat')return{ok:true,output:args[1]==='BBB'?'install-mine\n':'install-other'};
      if(args[3]==='pm')return refuse?{ok:false,output:"Exception occurred while executing 'grant':\njava.lang.SecurityException: GRANT_RUNTIME_PERMISSIONS\n  at x"}:{ok:true,output:''};
      return{ok:false,output:'Unknown operation string: ACCESS_RESTRICTED_SETTINGS'};
    };
    const booted=await bootChannel(undefined,runner);
    try {
      const phone=booted.auth.issueDevice('Phone');
      await booted.app.inject({method:'PUT',url:'/api/devices/me',headers:booted.headers(phone.token),payload:{...REPORT,installationId:'install-mine'}});
      const pkg='io.github.riffable.android';
      expect((await booted.app.inject({method:'GET',url:`/api/devices/me/adb?package=${pkg}`,headers:booted.headers(phone.token)})).json()).toEqual({state:'ready'});
      calls.length=0;
      const granted=await booted.app.inject({method:'POST',url:'/api/devices/me/adb/grant',headers:booted.headers(phone.token),payload:{packageName:pkg}});
      expect(granted.json()).toEqual({restrictedSettings:'unsupported'});
      expect(calls.filter(args=>args[0]==='-s'&&args[3]!=='cat')).toEqual([
        ['-s','BBB','shell','pm','grant',pkg,'android.permission.WRITE_SECURE_SETTINGS'],
        ['-s','BBB','shell','appops','set',pkg,'ACCESS_RESTRICTED_SETTINGS','allow'],
      ]);
      // Only the Riffet app can be granted anything, whatever package the caller names.
      calls.length=0;
      expect((await booted.app.inject({method:'POST',url:'/api/devices/me/adb/grant',headers:booted.headers(phone.token),payload:{packageName:'com.evil'}})).json().error.code).toBe('INVALID_PACKAGE_NAME');
      expect(calls).toEqual([]);
      refuse=true;
      const denied=await booted.app.inject({method:'POST',url:'/api/devices/me/adb/grant',headers:booted.headers(phone.token),payload:{packageName:pkg}});
      expect(denied.statusCode).toBe(409);
      expect(denied.json().error).toMatchObject({code:'ADB_GRANT_FAILED',message:'java.lang.SecurityException: GRANT_RUNTIME_PERMISSIONS'});
      const login=await booted.app.inject({method:'POST',url:'/api/auth/login',headers:{host:`127.0.0.1:${booted.port}`},payload:{token:MASTER}});
      const cookie={host:`127.0.0.1:${booted.port}`,cookie:String(login.headers['set-cookie']).split(';')[0]!,'x-csrf-token':login.json().csrfToken};
      const refused=await booted.app.inject({method:'GET',url:`/api/devices/me/adb?package=${pkg}`,headers:cookie});
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error.code).toBe('DEVICE_TOKEN_REQUIRED');
    } finally { await booted.close();await rm(booted.dir,{recursive:true,force:true}); }
  });

  // A device that never comes back must not hold the agent past its deadline, and must not receive the stale call later.
  it('ends a call at its deadline: DEVICE_UNREACHABLE when never delivered, DEVICE_TIMEOUT when delivered',async()=>{
    const booted=await bootChannel();
    try {
      const phone=booted.auth.issueDevice('Phone');
      await booted.app.inject({method:'PUT',url:'/api/devices/me',headers:booted.headers(phone.token),payload:REPORT});
      const project=booted.store.createProject(booted.dir,'deadline');
      const rpc=booted.mcp(booted.store.createSession({projectId:project.id,kind:'native',toolGroups:['riffet.core',`device:${phone.device.id}`]}).id);
      const offline=await rpc('tools/call',{name:'device_clipboard_read',arguments:{timeoutSeconds:1}});
      expect(offline.isError).toBe(true);
      expect(offline.content[0].text).toContain('DEVICE_UNREACHABLE');
      const online=await booted.stream(phone.token);
      await until(()=>booted.devices.online(phone.device.id));
      await new Promise(resolve=>setTimeout(resolve,50));
      expect(online.events.some(item=>item.event==='call')).toBe(false);
      const silent=await rpc('tools/call',{name:'device_notify',arguments:{body:'hello',timeoutSeconds:1}});
      expect(silent.content[0].text).toContain('DEVICE_TIMEOUT');
      const delivered=online.events.find(item=>item.event==='call')!.data as {callId:string};
      await until(()=>online.events.some(item=>item.event==='cancel'&&item.data.callId===delivered.callId));
      expect((await booted.app.inject({method:'POST',url:`/api/devices/me/calls/${delivered.callId}/result`,headers:booted.headers(phone.token),payload:{ok:true,result:{}}})).statusCode).toBe(409);
    } finally { await booted.close();await rm(booted.dir,{recursive:true,force:true}); }
  });

  // A wake-up in a conversation that uses a device asks that device to be awake for it, and stops asking once it is gone.
  it('leases a device for a wake-up and withdraws the lease when the wake-up is cancelled',async()=>{
    const booted=await bootChannel();
    try {
      const phone=booted.auth.issueDevice('Phone');
      const project=booted.store.createProject(booted.dir,'lease');
      const session=booted.store.createSession({projectId:project.id,kind:'native',toolGroups:['riffet.core',`device:${phone.device.id}`]});
      const plain=booted.store.createSession({projectId:project.id,kind:'native',toolGroups:['riffet.core']});
      const early=booted.orchestration.scheduleWakeup(session.id,{dueAt:new Date(Date.now()+10*60_000),note:'open the app\nthen more'});
      booted.orchestration.scheduleWakeup(plain.id,{dueAt:new Date(Date.now()+10*60_000),note:'no device'});
      const online=await booted.stream(phone.token);
      // Replayed on connect, only for conversations that use this device.
      await until(()=>online.events.some(item=>item.event==='lease'));
      expect(online.events.filter(item=>item.event==='lease').map(item=>item.data)).toEqual([{id:early.id,sessionId:session.id,at:early.dueAt,reason:'open the app'}]);
      const later=booted.orchestration.scheduleWakeup(session.id,{dueAt:new Date(Date.now()+20*60_000),note:'second'});
      await until(()=>online.events.some(item=>item.event==='lease'&&item.data.id===later.id));
      booted.orchestration.cancelWakeup(later.id,session.id);
      await until(()=>online.events.some(item=>item.event==='lease-cancel'&&item.data.id===later.id));
      expect(booted.devices.leases(phone.device.id).map(lease=>lease.id)).toEqual([early.id]);
    } finally { await booted.close();await rm(booted.dir,{recursive:true,force:true}); }
  });

  it('migrates legacy riffet-mcp:device-calls setting into device_calls rows and rejects late answers past deadline',async()=>{
    let booted=await bootChannel();
    const stateDir=booted.dir;
    try {
      const phone=booted.auth.issueDevice('Phone');
      const now=Date.now();
      const legacyCall={
        callId:'legacy-c1',sessionId:'s1',capability:'notify',args:{body:'hi'},
        createdAt:new Date(now-5000).toISOString(),deadline:new Date(now+60_000).toISOString(),
        deviceId:phone.device.id,status:'answered',settledAt:new Date(now-1000).toISOString(),
        receipt:{callId:'legacy-c1',outcome:{ok:true,result:{}},receivedAt:new Date(now-1000).toISOString()},
      };
      const expiredCall={
        callId:'legacy-expired',sessionId:'s1',capability:'clipboard.read',args:{},
        createdAt:new Date(now-10_000).toISOString(),deadline:new Date(now-1000).toISOString(),
        deviceId:phone.device.id,status:'pending',deliveredAt:new Date(now-9000).toISOString(),
      };
      booted.store.setSetting('riffet-mcp:device-calls',{'legacy-c1':legacyCall,'legacy-expired':expiredCall});
      await booted.close();
      booted=await bootChannel(stateDir);
      expect(booted.store.getSetting('riffet-mcp:device-calls',undefined)).toBeUndefined();
      expect(booted.devices.get('legacy-c1')?.receipt?.callId).toBe('legacy-c1');
      // Even if a timer has not fired yet, an answer or file upload arriving after deadline is refused with 409.
      const lateFile=await booted.app.inject({method:'POST',url:'/api/devices/me/calls/legacy-expired/files',headers:booted.headers(phone.token),payload:{name:'late.jpg',mimeType:'image/jpeg',dataBase64:Buffer.from('x').toString('base64')}});
      expect(lateFile.statusCode).toBe(409);
      expect(lateFile.json().error.code).toBe('DEVICE_CALL_CLOSED');
      const past=await booted.app.inject({method:'POST',url:'/api/devices/me/calls/legacy-expired/result',headers:booted.headers(phone.token),payload:{ok:true,result:{text:'too late'}}});
      expect(past.statusCode).toBe(409);
      expect(past.json().error.code).toBe('DEVICE_CALL_CLOSED');
    } finally { await booted.close();await rm(stateDir,{recursive:true,force:true}); }
  });
});

describe('background push',()=>{
  const MASTER='device-push-test-master-token-with-more-than-24-characters';
  const KEY_ID='ABCDE12345',TEAM_ID='TEAM123456';
  const pem=()=>generateKeyPairSync('ec',{namedCurve:'prime256v1'}).privateKey.export({type:'pkcs8',format:'pem'}).toString();
  type Sent={environment:string;token:string;headers:Record<string,string>;payload:any};
  async function bootPush(answer:(sent:Sent)=>{status:number;reason?:string},stateDir?:string) {
    const dir=stateDir??await mkdtemp(join(tmpdir(),'riffet-device-push-'));
    const sent:Sent[]=[];
    const transport:ApnsTransport=async request=>{const item={...request,payload:JSON.parse(request.body)};sent.push(item);return answer(item);};
    const booted=await createApp({stateDir:dir,token:MASTER,cliPath:'/nonexistent/cursor-agent',push:{transport,retryDelaysMs:[1,1],timing:{finishedDelayMs:30,debounceMs:1,interactionRetryMs:1}}});
    await booted.dispatch.close();
    const login=await booted.app.inject({method:'POST',url:'/api/auth/login',payload:{token:MASTER}});
    const cookie={cookie:String(login.headers['set-cookie']).split(';')[0]!,'x-csrf-token':login.json().csrfToken};
    return {...booted,dir,sent,cookie,close:()=>booted.app.close()};
  }
  const until=async(check:()=>boolean,ms=3000)=>{const deadline=Date.now()+ms;while(!check()&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,5));expect(check()).toBe(true);};
  const registration={token:'ab'.repeat(32),topic:'io.github.riffable.iphone',environment:'sandbox'};
  const report=(push:unknown)=>({platform:'ios',appVersion:'1.0',capabilities:['notify'],allowControl:false,push});
  // A turn: running long enough to be read, then idle with new activity.
  const finish=async(booted:Awaited<ReturnType<typeof bootPush>>,id:string)=>{
    booted.store.updateSession(id,{state:'running'});
    await new Promise(resolve=>setTimeout(resolve,20));
    booted.store.updateSession(id,{state:'idle',lastActivityAt:new Date(Date.now()+1000).toISOString()});
  };

  // The key is accepted and never returned; a registration outlives a restart, and a token APNs calls gone is forgotten.
  it('keeps the key private, persists the registration and forgets a gone token',async()=>{
    let booted=await bootPush(()=>({status:410,reason:'Unregistered'}));
    try {
      const phone=booted.auth.issueDevice('iPhone');
      const bearer={authorization:`Bearer ${phone.token}`};
      expect((await booted.app.inject({method:'PUT',url:'/api/devices/me',headers:bearer,payload:report(registration)})).json().push).toEqual({route:'none',reason:'no_key'});
      const key=pem();
      const saved=await booted.app.inject({method:'PUT',url:'/api/settings/push',headers:booted.cookie,payload:{keyId:KEY_ID,teamId:TEAM_ID,key}});
      expect(saved.json()).toEqual({configured:true,keyId:KEY_ID,teamId:TEAM_ID,status:'ok'});
      expect((await booted.app.inject({method:'PUT',url:'/api/settings/push',headers:booted.cookie,payload:{keyId:KEY_ID,teamId:TEAM_ID,key:'not a key'}})).statusCode).toBe(400);
      expect(statSync(join(booted.dir,'apns-key.json')).mode&0o777).toBe(0o600);
      const listed=await booted.app.inject({method:'GET',url:'/api/devices',headers:booted.cookie});
      expect(listed.json().devices.find((device:{id:string})=>device.id===phone.device.id).push).toEqual({route:'direct'});
      for(const body of [listed.body,(await booted.app.inject({method:'GET',url:'/api/settings/push',headers:booted.cookie})).body]){
        expect(body).not.toContain(registration.token);
        expect(body).not.toContain('PRIVATE KEY');
      }

      const stateDir=booted.dir;
      await booted.close();
      booted=await bootPush(()=>({status:410,reason:'Unregistered'}),stateDir);
      expect(booted.auth.devicePush(phone.device.id)).toEqual(registration);
      const project=booted.store.createProject(booted.dir,'push');
      const session=booted.store.createSession({projectId:project.id,kind:'native',title:'Refactor'});
      await finish(booted,session.id);
      await until(()=>booted.sent.length>0);
      expect(booted.sent[0]).toMatchObject({environment:'sandbox',token:registration.token,headers:{'apns-topic':registration.topic,'apns-push-type':'alert'}});
      expect(booted.sent[0]!.headers.authorization).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
      await until(()=>booted.auth.devicePush(phone.device.id)===undefined);
      expect(readFileSync(join(booted.dir,'devices.json'),'utf8')).not.toContain(registration.token);
      expect(booted.devices.list().find(device=>device.id===phone.device.id)?.push).toEqual({route:'none',reason:'no_token'});
      // An explicit null unregisters; absence keeps what is stored.
      await booted.app.inject({method:'PUT',url:'/api/devices/me',headers:bearer,payload:report(registration)});
      await booted.app.inject({method:'PUT',url:'/api/devices/me',headers:bearer,payload:report(undefined)});
      expect(booted.auth.devicePush(phone.device.id)).toEqual(registration);
      await booted.app.inject({method:'PUT',url:'/api/devices/me',headers:bearer,payload:report(null)});
      expect(booted.auth.devicePush(phone.device.id)).toBeUndefined();
    } finally { await booted.close();await rm(booted.dir,{recursive:true,force:true}); }
  });

  // One finish is one push, however often the same state is written again; a conversation read in time gets none.
  it('pushes a finished conversation once and skips one read before the delay',async()=>{
    const booted=await bootPush(()=>({status:200}));
    try {
      await booted.app.inject({method:'PUT',url:'/api/settings/push',headers:booted.cookie,payload:{keyId:KEY_ID,teamId:TEAM_ID,key:pem()}});
      const phone=booted.auth.issueDevice('iPhone');
      await booted.app.inject({method:'PUT',url:'/api/devices/me',headers:{authorization:`Bearer ${phone.token}`},payload:report(registration)});
      const project=booted.store.createProject(booted.dir,'push');
      const session=booted.store.createSession({projectId:project.id,kind:'native',title:'Refactor'});
      const read=booted.store.createSession({projectId:project.id,kind:'native',title:'Read'});
      await finish(booted,session.id);
      await finish(booted,read.id);
      booted.store.updateSession(read.id,{seenActivityAt:booted.store.getSession(read.id).lastActivityAt});
      for(const title of ['Refactor 2','Refactor 3'])booted.store.updateSession(session.id,{state:'idle',title});
      await until(()=>booted.sent.length>0);
      await new Promise(resolve=>setTimeout(resolve,150));
      expect(booted.sent).toHaveLength(1);
      expect(booted.sent[0]!.headers).toMatchObject({'apns-collapse-id':`${session.id}:finished`,'apns-priority':'10'});
      const {serverId}=(await booted.app.inject({url:'/health'})).json() as {serverId:string};
      expect(serverId).toMatch(/^[0-9a-f-]{36}$/);
      expect(booted.sent[0]!.payload).toMatchObject({server:serverId,sessionId:session.id,kind:'finished',configRevision:0,aps:{category:'riffet.finished','thread-id':session.id,alert:{title:'Refactor 3',subtitle:'push'}}});
    } finally { await booted.close();await rm(booted.dir,{recursive:true,force:true}); }
  });

  it('relays a peer conversation once per APNs address and preserves direct delivery after revocation', async () => {
    // Whichever entry claims the shared address first gets a definite rejection.
    let rejected = false;
    const answer = (sent: Sent) => {
      if (sent.payload.aps.alert.title === 'Reassign' && sent.token === registration.token && !rejected) {
        rejected = true;
        return { status: 400, reason: 'BadTopic' };
      }
      return { status: 200 };
    };
    const entry = await bootPush(answer);
    const second = await bootPush(answer);
    const source = await bootPush(() => ({ status: 200 }));
    const hosts = [entry, second, source];
    const phone = async (host: typeof entry, token: string, supportsRelay: boolean) => {
      const paired = host.auth.issueDevice('iPhone');
      const response = await host.app.inject({
        method: 'PUT', url: '/api/devices/me', headers: {
          authorization: `Bearer ${paired.token}`,
          ...(supportsRelay ? { 'x-riffet-features': 'link-push-v1,server-links-v1' } : {}),
        },
        payload: report({ ...registration, token }),
      });
      expect(response.statusCode).toBe(200);
    };
    const configure = async (host: typeof entry) => {
      const saved = await host.app.inject({ method: 'PUT', url: '/api/settings/push', headers: host.cookie, payload: { keyId: KEY_ID, teamId: TEAM_ID, key: pem() } });
      expect(saved.statusCode).toBe(200);
    };
    const event = (host: typeof entry, id: string) => host.sent.filter(sent => sent.payload.sessionId === id);
    try {
      await Promise.all(hosts.map(host => host.app.listen({ host: '127.0.0.1', port: 0 })));
      const url = `http://127.0.0.1:${(source.app.server.address() as AddressInfo).port}`;
      const sourceId = source.links.selfInfo().serverId;
      for (const host of [entry, second]) {
        const invite = source.links.createInvite({ inbound: true, url });
        await host.links.join({ link: invite.link, inbound: false });
        await until(() => host.links.servers().some(peer => peer.id === sourceId && peer.online && peer.outbound));
      }
      const entryStream = vi.spyOn(entry.links, 'requestStream');
      const secondStream = vi.spyOn(second.links, 'requestStream');
      await Promise.all([configure(entry), configure(second)]);
      await vi.waitFor(async () => {
        expect((await entryStream.mock.results[0]?.value)?.status).toBe(200);
        expect((await secondStream.mock.results[0]?.value)?.status).toBe(200);
      });
      await phone(entry, registration.token, true);
      await phone(second, registration.token, true);
      await phone(entry, 'cd'.repeat(32), false);
      await phone(entry, 'de'.repeat(32), true);
      const bare = await entry.app.inject({ url: '/api/push/linked', headers: { ...entry.cookie, 'x-riffet-link': sourceId } });
      expect(bare.statusCode).toBe(403);
      const forwarded = await entry.app.inject({ url: `/api/servers/${sourceId}/push/linked`, headers: entry.cookie });
      expect(forwarded.statusCode).toBe(403);

      const project = source.store.createProject(source.dir, 'linked push');
      const done = source.store.createSession({ projectId: project.id, kind: 'native', title: 'Relayed' });
      await finish(source, done.id);
      await until(() => event(entry, done.id).length + event(second, done.id).length === 2);
      await new Promise(resolve => setTimeout(resolve, 50));
      const relayed = [...event(entry, done.id), ...event(second, done.id)];
      expect(relayed.map(sent => sent.token).sort()).toEqual([registration.token, 'de'.repeat(32)].sort());
      expect(relayed.every(sent => sent.payload.targetServer === sourceId && sent.payload.kind === 'finished')).toBe(true);
      expect(event(entry, done.id).every(sent => sent.payload.server === entry.links.selfInfo().serverId)).toBe(true);
      expect(event(second, done.id).every(sent => sent.payload.server === second.links.selfInfo().serverId)).toBe(true);
      expect(relayed[0]!.headers['apns-collapse-id']).toBe(relayed[1]!.headers['apns-collapse-id']);

      const reassigned = source.store.createSession({ projectId: project.id, kind: 'native', title: 'Reassign' });
      await finish(source, reassigned.id);
      const shared = (host: typeof entry) => event(host, reassigned.id).filter(item => item.token === registration.token);
      await until(() => shared(entry).length === 1 && shared(second).length === 1);
      expect(rejected).toBe(true);
      expect(event(entry, reassigned.id).filter(item => item.token === 'de'.repeat(32))).toHaveLength(1);

      await configure(source);
      await phone(source, registration.token, false);
      const direct = source.store.createSession({ projectId: project.id, kind: 'native', title: 'Direct and relayed' });
      await finish(source, direct.id);
      await until(() => event(source, direct.id).length === 1 && event(entry, direct.id).length === 1);
      expect(event(source, direct.id)[0]!.token).toBe(registration.token);
      expect(event(entry, direct.id)[0]!.token).toBe('de'.repeat(32));
      expect(event(second, direct.id)).toHaveLength(0);

      source.links.update(entry.links.selfInfo().serverId, { inbound: false });
      await until(() => entry.links.servers().some(peer => peer.id === sourceId && !peer.outbound));
      const revoked = source.store.createSession({ projectId: project.id, kind: 'native', title: 'After revocation' });
      await finish(source, revoked.id);
      await until(() => event(source, revoked.id).length === 1);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(event(entry, revoked.id)).toHaveLength(0);
      expect(event(second, revoked.id)).toHaveLength(0);
    } finally {
      for (const host of hosts) { await host.close(); await rm(host.dir, { recursive: true, force: true }); }
    }
  }, 30_000);
});
