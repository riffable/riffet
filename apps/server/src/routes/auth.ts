import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isIP } from 'node:net';
import QRCode from 'qrcode';
import { connectionAddresses } from '../connection-addresses.js';
import { AppError } from '../errors.js';
import { requireDeviceName } from '../auth.js';
import { createPairingCode, pairingPayload, redeemPairingCode } from '../pairing.js';
import { peerCertificateFingerprint } from '../access/tls.js';
import { linkWebOfRequest } from '../links/socket.js';
import { PROTOCOL_INFO, summarizeWorkItem } from '../../../../packages/contracts/src/index.js';
import type { ServerInfo } from '../../../../packages/contracts/src/index.js';
import { withoutQuickChats } from '../chat/quick-chat.js';
import type { ModelChatPredicate } from '../backends/types.js';
import { clientSupportsFeature, projectVisibleToClient, visibleProjectsForClient, visibleProjectItemsForClient, visibleSessionsForClient } from '../native/client-features.js';
import type { RouteDeps } from './deps.js';

export function registerAuthRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const {store,auth,terminal,effectiveSettings}=deps;
  /**
   * Who a request is from, for rate limits. A proxy on this machine (tailscale serve, nginx) makes
   * every caller look like loopback, so one bad actor would lock everyone out; its own
   * `X-Forwarded-For` hop is the address it saw. Only a loopback peer is believed: anyone else
   * could write the header themselves.
   */
  const clientKey=(request:FastifyRequest)=>{
    // A browser a linked server relayed has no address here; it is counted by the link it came through.
    const relayedWeb=linkWebOfRequest(request.raw);
    if(relayedWeb)return `link:${relayedWeb}`;
    if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.ip))return request.ip;
    const forwarded=String(request.headers['x-forwarded-for']??'').split(',').at(-1)?.trim();
    return forwarded&&isIP(forwarded)?forwarded:request.ip;
  };
  const attempts=new Map<string,{count:number;at:number}>();
  const pairAttempts=new Map<string,{count:number;at:number}>();
  /** Counts one attempt per address per minute; stale entries are dropped so the map stays bounded. */
  const countAttempt=(map:Map<string,{count:number;at:number}>,key:string)=>{
    const current=Date.now();
    if(map.size>=1024)for(const [address,item] of map)if(current-item.at>=60_000)map.delete(address);
    const entry=map.get(key),fresh=entry&&current-entry.at<60_000;
    const count=fresh?entry.count+1:1;
    // A full table of fresh entries evicts its oldest rather than stop counting new addresses.
    if(!entry&&map.size>=4096)map.delete(map.keys().next().value!);
    map.set(key,{count,at:fresh?entry.at:current});
    return count;
  };
  // Unauthenticated routes parse their body before any check runs; they only ever carry a token or a code.
  const PUBLIC_BODY_LIMIT=4096;
  // Both redemption channels share a budget and the same one-use code store.
  const pairDevice=(request:FastifyRequest,code:unknown,name:unknown)=>{
    const key=clientKey(request);
    if (countAttempt(pairAttempts,key)>10) throw new AppError('PAIRING_RATE_LIMIT','Too many pairing attempts; retry in one minute',429);
    const label=requireDeviceName(name);
    if (!redeemPairingCode(code)) {
      deps.recordSecurity(request,'pairing-failed',{subject:label});
      throw new AppError('INVALID_PAIRING_CODE','The pairing code is incorrect or has expired',401);
    }
    pairAttempts.delete(key);
    // Paired over TLS with a certificate of its own, the device's token works only with that certificate (docs/TRANSPORT-SECURITY.md §2).
    const issued=auth.issueDevice(label,peerCertificateFingerprint(request.raw.socket));
    deps.recordSecurity(request,'device-paired',{subject:issued.device.name,subjectId:issued.device.id});
    return issued;
  };
  app.get('/api/auth/status',async(request,reply)=>{
    try { if(auth.authenticate(request).kind==='device')return {authenticated:true,tokenRequired:auth.tokenRequired,kind:'device'}; } catch {}
    const cookie=auth.cookie(request);
    const tokenRequired=auth.tokenRequired || !!linkWebOfRequest(request.raw);
    if(!tokenRequired&&!cookie)return {authenticated:true,tokenRequired:false,csrfToken:auth.login(reply,request)};
    return {authenticated:Boolean(cookie),tokenRequired,csrfToken:cookie?auth.csrf(cookie):undefined};
  });
  app.post<{Body:{token?:unknown;code?:unknown;name?:unknown;webLogin?:unknown}}>('/api/auth/login',{bodyLimit:PUBLIC_BODY_LIMIT},async(request,reply)=>{
    const peer=linkWebOfRequest(request.raw);
    if (request.body&&Object.hasOwn(request.body,'webLogin')) {
      const links=deps.links?.();
      if (!peer || !links?.redeemWebLogin(peer,request.body.webLogin)) throw new AppError('UNAUTHENTICATED','Web login expired or was revoked',401);
      const csrfToken=auth.login(reply,request,undefined,peer);
      deps.recordSecurity(request,'link-web-login',{subjectId:peer,subject:links.list().find(link=>link.serverId===peer)?.name ?? peer});
      return {authenticated:true,tokenRequired:true,csrfToken};
    }
    if (request.body&&Object.hasOwn(request.body,'code')) {
      const {device}=pairDevice(request,request.body.code,request.body.name??'Web 浏览器');
      // The browser receives only an HttpOnly cookie, never a bearer credential.
      return {authenticated:true,tokenRequired:auth.tokenRequired,device,csrfToken:auth.login(reply,request,device.id)};
    }
    if(!auth.tokenRequired&&!peer)return {authenticated:true,tokenRequired:false,csrfToken:auth.login(reply,request)};
    const key=clientKey(request);
    if (countAttempt(attempts,key)>10) throw new AppError('LOGIN_RATE_LIMIT','Too many login attempts; retry in one minute',429);
    if (!auth.verifyToken(request.body?.token)) {
      deps.recordSecurity(request,'login-failed');
      throw new AppError('INVALID_TOKEN','Access token is incorrect',401);
    }
    attempts.delete(key); return {authenticated:true,tokenRequired:true,csrfToken:auth.login(reply,request)};
  });
  app.post('/api/auth/logout',async(request,reply)=>{auth.require(request,true);auth.logout(reply,request);return {authenticated:false};});
  // Ends every browser session at once, for a cookie that may have leaked; the caller signs in again.
  app.post('/api/auth/revoke-sessions',async(request)=>{
    // A device bearer must not be able to sign out every browser; only a signed-in cookie may.
    if(auth.authenticate(request,true).kind!=='cookie')throw new AppError('COOKIE_SESSION_REQUIRED','Sign in from a browser session to revoke all sessions',403);
    auth.revokeAllSessions();deps.recordSecurity(request,'sessions-revoked');return {ok:true};
  });
  app.post<{Body:{name?:string}}>('/api/pairing/code',async(request)=>{
    auth.authenticate(request,true);
    const listener=app.server.address();
    // The browser's *.localhost port belongs to the relaying computer. A phone must dial this server itself.
    const relayed=linkWebOfRequest(request.raw);
    const connection=connectionAddresses({bindHost:typeof listener==='object'&&listener?listener.address:'127.0.0.1',
      port:typeof listener==='object'&&listener?listener.port:0,scheme:relayed?'http':pairingScheme(request),
      authority:relayed?undefined:request.headers.host,allowedHosts:auth.allowedHosts});
    const pairing=createPairingCode();
    // A proxy can terminate TLS itself. Its certificate cannot be inferred from the listener's.
    const frontDoor=connection.scheme==='https'&&request.protocol!=='https';
    const payload=pairingPayload(connection,pairing.code,frontDoor?undefined:deps.tlsFingerprint,request.body?.name);
    // Only the short-lived code travels in the QR; the master access token is never handed out here.
    // `payload` is the exact string `qr` encodes, so a native client can draw its own QR instead of parsing the SVG.
    return {code:pairing.code,expiresAt:pairing.expiresAt,qr:await QRCode.toString(payload,{type:'svg'}),payload,tlsFingerprint:deps.tlsFingerprint,...connection};
  });
  app.post<{Body:{code:unknown;name:unknown}}>('/api/devices/pair',{bodyLimit:PUBLIC_BODY_LIMIT},async(request)=>{
    return pairDevice(request,request.body?.code,request.body?.name);
  });
  // A phone whose server changed address asks each candidate this before sending it the token (docs/MOBILE.md「Mac 换地址」).
  app.post<{Body:{device?:unknown;nonce?:unknown}}>('/api/devices/prove',{bodyLimit:PUBLIC_BODY_LIMIT},async(request)=>{
    const {device,nonce}=request.body??{};
    if(typeof device!=='string'||typeof nonce!=='string'||!/^[A-Za-z0-9_-]{16,128}$/.test(nonce))throw new AppError('INVALID_DEVICE_PROOF','device and a 16–128 character nonce are required',400);
    const proof=auth.proveDevice(device,nonce);
    if(!proof)throw new AppError('DEVICE_NOT_FOUND','No such paired device',404);
    const fingerprint=deps.tlsFingerprint.replace(/:/g,'');
    return {proof,tls:{fingerprint,proof:auth.proveTls(device,nonce,fingerprint)}};
  });
  // `currentId` is the caller's own record (a paired browser or phone), so a list can say which one removing would sign out.
  app.get('/api/devices',async(request)=>{const {deviceId}=auth.authenticate(request);return {devices:deps.devices.list(),...(deviceId?{currentId:deviceId}:{})};});
  app.delete<{Params:{id:string}}>('/api/devices/:id',async(request)=>{
    const name=auth.device(request.params.id)?.name;
    // Recorded before the revocation, while the caller (perhaps this very device) is still who it says.
    if(name!==undefined)deps.recordSecurity(request,'device-revoked',{subject:name,subjectId:request.params.id});
    if(!auth.revokeDevice(request.params.id))throw new AppError('DEVICE_NOT_FOUND','No such paired device',404);
    return {ok:true};
  });
  app.get<{Querystring:{before?:string;limit?:string}}>('/api/security/events',async(request)=>{
    const limit=request.query.limit===undefined?undefined:Number(request.query.limit);
    return {events:deps.securityAudit.list({...(request.query.before?{before:request.query.before}:{}),...(limit!==undefined&&Number.isFinite(limit)?{limit}:{})})};
  });
  app.get('/api/bootstrap',async(request)=>{
    const context=auth.authenticate(request);
    const projects=store.listProjects();
    const projectsById=new Map(projects.map(project=>[project.id,project]));
    const workItemSummaries=deps.workItems.list().filter(item=>{const project=item.projectId?projectsById.get(item.projectId):undefined;return !project||projectVisibleToClient(request.headers,project);}).map(summarizeWorkItem);
    const linked=Boolean(request.headers['x-riffet-link']);
    const team=deps.team?.();
    const members=linked
      ? clientSupportsFeature(request.headers,'linked-team-v1') ? {linkedTeamMembers:team?.linkedMembers(deps.settings.getSettings().teamMemberOrder)??[]} : {}
      : {teamMembers:team?.list()};
    const chatVisible: ModelChatPredicate = id => deps.nativeBackends.isModelChat(id);
    return {diagrams:deps.diagrams.availability(),projects:visibleProjectsForClient(request.headers,withoutQuickChats(projects,request,chatVisible)),sessions:visibleSessionsForClient(request.headers,withoutQuickChats(store.listSessions(),request,chatVisible),id=>projectsById.get(id)),terminals:visibleProjectItemsForClient(request.headers,terminal.listSnapshot(),id=>projectsById.get(id)),workItemSummaries,...members,...linkedServers(request,deps,context.webPeer),revisions:{sessions:store.listRevision,terminals:store.terminalsRevision,projects:store.projectRevision,workItems:store.workItemsRevision},settings:await effectiveSettings(request.headers),owner:deps.owner.get(),access:deps.clientAccess(request),protocol:PROTOCOL_INFO,csrfToken:context.kind==='cookie'&&context.cookie?auth.csrf(context.cookie):''};
  });
}
/**
 * The scheme a phone must dial. Normally plain HTTP, because the server itself has no TLS: the
 * recommended remote topology puts a TLS-terminating front door (`tailscale serve`, a reverse
 * proxy) in front of it, and that front door is the only party that knows the phone will speak
 * HTTPS. It reports itself with `X-Forwarded-Proto`.
 *
 * Honouring that header is safe here without Fastify's `trustProxy`: every `/api/` request has
 * already passed `checkOrigin`, so reaching this handler means the `Host` was one the operator
 * allowed. A forged header could at worst make a QR advertise a scheme this server does not serve,
 * which fails to connect rather than exposing anything.
 */
/**
 * This server's id and the servers linked with it, so a workbench paints every server's lists from its first frame
 * (docs/SERVER-LINKS.md §4). A request that came through a link is never told this server's links.
 */
function linkedServers(request: FastifyRequest, deps: RouteDeps, webPeer?: string): { serverId?: string; servers?: ServerInfo[] } {
  const links = deps.links?.();
  if (!links || request.headers['x-riffet-link']) return {};
  const servers = links.servers(!!webPeer);
  return { serverId: servers[0]!.id, servers };
}

function pairingScheme(request: FastifyRequest): 'http' | 'https' {
  if (request.protocol==='https') return 'https';
  const forwarded=String(request.headers['x-forwarded-proto']??'').split(',')[0]?.trim().toLowerCase();
  return forwarded==='https'?'https':'http';
}
