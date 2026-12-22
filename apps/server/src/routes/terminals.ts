import { requireBackendVisibleToClient, visibleProjectItemsForClient } from '../native/client-features.js';
import { LEGACY_DEFAULT_BACKEND_ID } from '../session-identity.js';
import { isNativeBackendId } from '../backends/registry.js';
import type { FastifyInstance } from 'fastify';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { AppError, requireString } from '../errors.js';
import {
  TERMINAL_BINARY_PROTOCOL, TERMINAL_BUDGET, TERMINAL_NO_REPLIES_PROTOCOL, TERMINAL_PROTOCOL, TERMINAL_SCROLLBACK_ROWS, LEGACY_AGENT_TERMINAL_KIND,
  type TerminalClientMessage, type TerminalPatchInput, type TerminalServerMessage, type TerminalSignalName, type TerminalSignalTarget,
} from '../../../../packages/contracts/src/index.js';
import { revisionedList } from './params.js';
import type { RouteDeps } from './deps.js';
import { localRequest } from '../auth.js';
import { readTerminalAppearance, resolveTerminalAppearance, sameTerminalAppearance } from '../terminal/appearance.js';
import { decodeClientBinaryFrame, encodeOutputFrame, encodePingFrame, encodePongFrame, encodeSnapshotFrame } from '../terminal/wire.js';
import { registerTerminalAttachmentRoutes } from './terminal-attachments.js';
import { guardWebSocket } from '../safe-boundary.js';

/** A protocol 3 socket may hold this much unsent data before it is closed: a few seeds and the output between them. */
const TERMINAL_SOCKET_BUFFER_LIMIT=TERMINAL_BUDGET.socketBufferBytes;

function parseQueryInt(raw:unknown,name:string,min:number):number{
  if(typeof raw!=='string')throw new AppError('INVALID_TERMINAL_QUERY',`${name} must be an integer`,400);
  const trimmed=raw.trim();
  if(!trimmed||!/^-?\d+$/.test(trimmed))throw new AppError('INVALID_TERMINAL_QUERY',`${name} must be an integer`,400);
  const parsed=Number(trimmed);
  if(!Number.isSafeInteger(parsed)||parsed<min)throw new AppError('INVALID_TERMINAL_QUERY',`${name} must be a safe integer >= ${min}`,400);
  return parsed;
}

export function registerTerminalRoutes(app: FastifyInstance, deps: RouteDeps): void {
  registerTerminalAttachmentRoutes(app, deps);
  const {store,auth,terminal,nativeBackends,dispatch}=deps;
  app.get('/api/terminals',async(request,reply)=>revisionedList(request,reply,store.terminalsRevision,()=>visibleProjectItemsForClient(request.headers,terminal.listSnapshot(),id=>store.findProject(id))));
  app.get<{Params:{id:string}}>('/api/terminals/:id',async(request)=>{
    const info=await terminal.get(request.params.id);
    if('warmup' in info)throw new AppError('TERMINAL_NOT_FOUND','Terminal not found',404);
    return info;
  });
  app.patch<{ Params: { id: string }; Body: TerminalPatchInput }>('/api/terminals/:id', async request =>
    terminal.patch(request.params.id, request.body));
  app.get<{ Params: { id: string } }>('/api/terminals/:id/processes', async request => terminal.inspectProcesses(request.params.id));
  app.post<{ Params: { id: string }; Body: { signal: TerminalSignalName; target: TerminalSignalTarget } }>('/api/terminals/:id/signal', async request =>
    terminal.signalProcesses(request.params.id, request.body));
  app.get<{ Params: { id: string } }>('/api/terminals/:id/recording', async request => terminal.recordingStatus(request.params.id));
  app.post<{ Params: { id: string } }>('/api/terminals/:id/recording', async request => terminal.startRecording(request.params.id));
  app.delete<{ Params: { id: string } }>('/api/terminals/:id/recording', async request => terminal.stopRecording(request.params.id));
  app.get<{ Params: { id: string } }>('/api/terminals/:id/recording/download', async (request, reply) => {
    const missing = () => new AppError('TERMINAL_RECORDING_NOT_FOUND', 'Terminal recording not found', 404);
    const path = terminal.recordingFilePath(request.params.id);
    if (!path) throw missing();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => { throw missing(); });
    try {
      const stats = await file.stat();
      if (!stats.isFile() || stats.nlink !== 1 || (stats.mode & 0o777) !== 0o600 || stats.size === 0) throw missing();
      return reply.type('application/x-asciicast')
        .header('Content-Disposition', `attachment; filename="${basename(path)}"`)
        .send(file.createReadStream({ end: stats.size - 1 }));
    } catch (error) {
      await file.close();
      throw error;
    }
  });
  app.post<{ Params: { id: string } }>('/api/terminals/:id/snapshot', async request => {
    const info = await terminal.saveSnapshot(request.params.id);
    if (!info) throw new AppError('TERMINAL_SNAPSHOT_UNAVAILABLE', 'A live shell outside password input is required to save a snapshot', 409);
    return info;
  });
  app.get<{ Params: { id: string } }>('/api/terminals/:id/snapshot', async request => {
    const info = terminal.getSnapshot(request.params.id);
    if (!info) throw new AppError('TERMINAL_SNAPSHOT_NOT_FOUND', 'Terminal snapshot not found', 404);
    return info;
  });
  app.post<{Body:{projectId:string;sessionId?:string;kind?:'shell'|'cursor'|'login';title?:string;args?:string[];backendId?:string;profileId?:string;cwd?:string}}>('/api/terminals',async(request)=>{
    const body=request.body,project=store.getProject(requireString(body?.projectId,'projectId',100));
    if(body.sessionId&&store.getSession(body.sessionId).projectId!==project.id)throw new AppError('INVALID_TERMINAL','Conversation belongs to another project');
    if(body.kind===LEGACY_AGENT_TERMINAL_KIND)throw new AppError('CURSOR_SESSION_REQUIRED','Start native Cursor through a native conversation so workspace ownership and recovery are tracked',400);
    if(body.kind!==undefined&&!['shell','login'].includes(body.kind))throw new AppError('INVALID_TERMINAL_KIND','Choose a shell or login terminal');
    const appearance=readTerminalAppearance(request.headers);
    // Only named fields reach the terminal service: a launch specification is never taken from a request.
    if(body.kind==='login'){
      // Clients that predate several backends send no backend: the login they mean is the first one's.
      const backendId=body.backendId===undefined?LEGACY_DEFAULT_BACKEND_ID:isNativeBackendId(body.backendId)?body.backendId:(()=>{throw new AppError('INVALID_BACKEND','Choose a supported native backend');})();
      requireBackendVisibleToClient(request.headers,backendId);
      const launchSpec=await nativeBackends.admin.loginLaunchSpec(backendId,project);
      return terminal.create(project,{kind:'login',...(body.sessionId?{sessionId:body.sessionId}:{}),title:body.title??launchSpec.title,appearance,launchSpec});
    }
    return terminal.create(project,{kind:body.kind,...(body.sessionId?{sessionId:body.sessionId}:{}),...(body.title!==undefined?{title:body.title}:{}),...(body.args!==undefined?{args:body.args}:{}),...(body.profileId!==undefined?{profileId:body.profileId}:{}),...(body.cwd!==undefined?{cwd:body.cwd}:{}),appearance});
  });
  // A viewer's theme. It becomes the conversation's colours for later launches and is applied to
  // the running pane now: recoloured in place, or by relaunching a CLI that probes colours once.
  app.post<{Params:{id:string};Body:{foreground?:unknown;background?:unknown}}>('/api/terminals/:id/appearance',async(request)=>{
    const appearance=resolveTerminalAppearance({foreground:request.body?.foreground as string,background:request.body?.background as string})!;
    const current=await terminal.get(request.params.id);
    if('warmup' in current)throw new AppError('TERMINAL_NOT_FOUND','Terminal not found',404);
    if(current.state==='exited'||sameTerminalAppearance(current.appearance,appearance))return current;
    if(current.sessionId){
      const session=store.getSession(current.sessionId);
      const updated=sameTerminalAppearance(session.terminalAppearance,appearance)?session:store.updateSession(session.id,{terminalAppearance:appearance});
      if(updated.terminalId===current.id&&await nativeBackends.relaunchForAppearance(updated)){
        return terminal.get(store.getSession(session.id).terminalId??current.id);
      }
    }
    return terminal.setAppearance(current.id,appearance);
  });
  app.post<{Params:{id:string};Body:{clientId:string;takeover?:boolean}}>('/api/terminals/:id/claim',async(request)=>terminal.claim(request.params.id,requireString(request.body?.clientId,'clientId',200),Boolean(request.body.takeover)));
  app.get<{Params:{id:string};Querystring:{startRow?:string;rowCount?:string;mode?:string;screen?:string;unwrap?:string;trim?:string}}>('/api/terminals/:id/scrollback',async(request)=>{
    const startRow=request.query.startRow!==undefined?parseQueryInt(request.query.startRow,'startRow',0):0;
    const rowCount=request.query.rowCount!==undefined?Math.min(parseQueryInt(request.query.rowCount,'rowCount',0),5000):200;
    let mode:'vt'|'plain'|undefined;
    if(request.query.mode!==undefined){
      if(request.query.mode!=='vt'&&request.query.mode!=='plain')throw new AppError('INVALID_TERMINAL_QUERY','mode must be vt or plain',400);
      mode=request.query.mode;
    }
    let screen:'primary'|'alternate'|undefined;
    if(request.query.screen!==undefined){
      if(request.query.screen!=='primary'&&request.query.screen!=='alternate')throw new AppError('INVALID_TERMINAL_QUERY','screen must be primary or alternate',400);
      screen=request.query.screen;
    }
    const unwrap=request.query.unwrap!==undefined?(request.query.unwrap==='true'||request.query.unwrap==='1'):undefined;
    const trim=request.query.trim!==undefined?(request.query.trim==='true'||request.query.trim==='1'):undefined;
    return terminal.readScrollbackRange(request.params.id,{startRow,rowCount,...(mode!==undefined?{mode}:{}),...(screen!==undefined?{screen}:{}),...(unwrap!==undefined?{unwrap}:{}),...(trim!==undefined?{trim}:{})});
  });
  app.get<{Params:{id:string};Querystring:{q?:string;maxMatches?:string}}>('/api/terminals/:id/search',async(request)=>{
    const q=typeof request.query.q==='string'?request.query.q:'';
    const maxMatches=request.query.maxMatches!==undefined?Math.min(parseQueryInt(request.query.maxMatches,'maxMatches',1),5000):undefined;
    return terminal.search(request.params.id,q,maxMatches);
  });
  app.get<{Params:{id:string};Querystring:{limit?:string}}>('/api/terminals/:id/commands',async(request)=>{
    const limit=request.query.limit!==undefined?Math.min(parseQueryInt(request.query.limit,'limit',1),256):undefined;
    const blocks=await terminal.commandBlocks(request.params.id,limit);
    return {blocks};
  });
  app.get<{Params:{id:string}}>('/api/terminals/:id/diagnostics',async(request)=>terminal.gridDiagnostics(request.params.id));
  app.post<{Params:{id:string}}>('/api/terminals/:id/interrupt',async(request)=>{await terminal.interrupt(request.params.id);return terminal.get(request.params.id);});
  app.delete<{Params:{id:string}}>('/api/terminals/:id',async(request)=>{
    const current=await terminal.get(request.params.id);
    if(current.sessionId&&current.kind==='native'){
      const activeRuns=store.listActiveRuns(current.sessionId).some(run=>!['queued','preparing'].includes(run.native!.delivery));
      if(activeRuns)await dispatch.interrupt(current.sessionId);
      await nativeBackends.dispose(current.sessionId);
    }
    await terminal.stop(request.params.id);return terminal.get(request.params.id);
  });
  app.get<{Params:{id:string};Querystring:{protocol?:string;streamMode?:string;paceMs?:string;maxScrollbackRows?:string;initialClaim?:string}}>('/api/terminals/:id/ws',{websocket:true},guardWebSocket('terminal-ws',(socket,request)=>{
    const id=request.params.id;store.getTerminal(id);
    // This machine's own windows open terminals all day; one from elsewhere is worth a line (docs/TRANSPORT-SECURITY.md §7).
    if(!localRequest(request))deps.recordSecurity(request,'terminal-opened',{subjectId:id,once:id});
    let clientId:string|undefined,epoch:number|undefined,closed=false;
    const unwatch=auth.onRevoke(request,()=>{closed=true;stopHeartbeat();socket.terminate();});
    socket.once('close',unwatch);
    let chain=Promise.resolve();
    // Names the message an error answers, so a client tells a user's own action from its background requests.
    const reply=(error:unknown,requestType?:TerminalClientMessage['type'])=>{
      const e=error as AppError;
      if(socket.readyState===1)socket.send(JSON.stringify({type:'error',code:e.code??'TERMINAL_ERROR',message:e.message,...(requestType?{request:requestType}:{})} satisfies TerminalServerMessage));
    };
    const rawProtocol=Number(request.query.protocol);
    const protocol=Number.isInteger(rawProtocol)&&rawProtocol>=TERMINAL_PROTOCOL
      ? Math.min(rawProtocol,TERMINAL_NO_REPLIES_PROTOCOL)
      : TERMINAL_PROTOCOL;
    const binaryProtocol=protocol>=TERMINAL_BINARY_PROTOCOL;
    const streamMode:'raw'|'sync_paced'=request.query.streamMode==='sync_paced'?'sync_paced':'raw';
    const rawPaceMs=typeof request.query.paceMs==='string'&&request.query.paceMs.trim()!==''?Number(request.query.paceMs):undefined;
    const paceMs=rawPaceMs!==undefined&&Number.isInteger(rawPaceMs)&&rawPaceMs>=4&&rawPaceMs<=250?rawPaceMs:undefined;
    const rawMaxScrollbackRows=typeof request.query.maxScrollbackRows==='string'&&request.query.maxScrollbackRows.trim()!==''?Number(request.query.maxScrollbackRows):undefined;
    const maxScrollbackRows=rawMaxScrollbackRows!==undefined&&Number.isInteger(rawMaxScrollbackRows)&&rawMaxScrollbackRows>=0&&rawMaxScrollbackRows<=TERMINAL_SCROLLBACK_ROWS
      ? rawMaxScrollbackRows
      : undefined;
    let initialClaim=request.query.initialClaim==='1';
    let heartbeatTimer:NodeJS.Timeout|undefined;
    let heartbeatTimeout:NodeJS.Timeout|undefined;
    const clearHeartbeatTimeout=()=>{if(heartbeatTimeout){clearTimeout(heartbeatTimeout);heartbeatTimeout=undefined;}};
    const stopHeartbeat=()=>{if(heartbeatTimer){clearInterval(heartbeatTimer);heartbeatTimer=undefined;}clearHeartbeatTimeout();};
    if(binaryProtocol){
      heartbeatTimer=setInterval(()=>{
        if(closed||socket.readyState!==1||heartbeatTimeout)return;
        socket.send(encodePingFrame(Date.now()));
        heartbeatTimeout=setTimeout(()=>{
          heartbeatTimeout=undefined;
          if(!closed&&socket.readyState===1){closed=true;socket.terminate();}
        },TERMINAL_BUDGET.heartbeatTimeoutMs);
        heartbeatTimeout.unref?.();
      },TERMINAL_BUDGET.heartbeatMs);
      heartbeatTimer.unref?.();
    }
    const checkSocketReady=()=>{
      if(socket.readyState!==1)return false;
      // Protocol 3+ sheds a viewer that stops reading by reseeding it (see TerminalService.subscribe);
      // this is only the bound on what a stalled socket may hold, since each reseed queues a snapshot.
      if(socket.bufferedAmount>TERMINAL_SOCKET_BUFFER_LIMIT){socket.close(1013,'Terminal output exceeded this connection buffer; reconnect to restore the screen');return false;}
      return true;
    };
    const unsubscribe=terminal.subscribe(id,event=>{
      if(!checkSocketReady())return;
      if(binaryProtocol){
        if(event.type==='output'){socket.send(encodeOutputFrame(event.sequence,event.streamId??'',event.data));return;}
        if(event.type==='snapshot'){socket.send(encodeSnapshotFrame(event.sequence,event.cols,event.rows,event.streamId,event.data));return;}
      }
      socket.send(JSON.stringify(event));
    },{
      protocol,
      streamMode,
      initialClaim,
      ...(paceMs!==undefined?{paceMs}:{}),
      ...(maxScrollbackRows!==undefined?{maxScrollbackRows}:{}),
      ...(binaryProtocol?{
        sendBinaryOutput:(seq,streamId,bytes)=>{if(!checkSocketReady())return;socket.send(encodeOutputFrame(seq,streamId,bytes));},
        sendBinarySnapshot:(seq,cols,rows,streamId,bytes)=>{if(!checkSocketReady())return;socket.send(encodeSnapshotFrame(seq,cols,rows,streamId,bytes));},
      }:{}),
    });
    socket.on('message',(raw,isBinary)=>{
      clearHeartbeatTimeout();
      if(binaryProtocol&&isBinary){
        const buffer=Buffer.isBuffer(raw)?raw:Array.isArray(raw)?Buffer.concat(raw):Buffer.from(raw as ArrayBuffer);
        const frame=decodeClientBinaryFrame(buffer);
        if(!frame)return;
        if(frame.type==='ping'){if(!closed&&socket.readyState===1)socket.send(encodePongFrame(frame.timestamp));return;}
        if(frame.type==='pong')return;
        chain=chain.then(async()=>{
          if(closed)return;
          auth.authenticate(request);
          if(frame.clientId!==clientId||frame.epoch!==epoch)throw new AppError('TERMINAL_LEASE_REQUIRED','Claim terminal control before sending input',409);
          if(frame.data.length>128*1024)throw new AppError('INPUT_TOO_LARGE','Paste at most 128 KiB at once');
          await terminal.input(id,frame.clientId,frame.epoch,frame.data);
        }).catch(error=>reply(error,'input'));
        return;
      }
      // Acks only settle a counter. Behind a long claim/paste/resize they would arrive late and make a
      // client that keeps up look as if it had stopped reading, so they skip the chain.
      let parsed:TerminalClientMessage|undefined;
      try{parsed=JSON.parse(raw.toString()) as TerminalClientMessage;}catch{/* Reported from the chain, in order. */}
      if(parsed?.type==='ack'){if(!closed&&Number.isFinite(parsed.chars))unsubscribe.ack(parsed.chars);return;}
      let requestType:TerminalClientMessage['type']|undefined;
      chain=chain.then(async()=>{
        if(closed)return;
        // Messages already queued before revocation must not acquire control or write input.
        auth.authenticate(request);
        const message=parsed??JSON.parse(raw.toString()) as TerminalClientMessage;
        requestType=message.type;
        if(message.type==='claim'){
          const opening=initialClaim;
          initialClaim=false;
          try{
            const info=await terminal.claim(id,requireString(message.clientId,'clientId',200),Boolean(message.takeover),opening?()=>closed:undefined);
            clientId=message.clientId;
            epoch=info.epoch;
            if(closed){await terminal.release(id,clientId,epoch).catch(()=>undefined);return;}
            if(opening&&message.cols!==undefined&&message.rows!==undefined){
              requestType='resize';
              await terminal.resize(id,clientId,epoch,message.cols,message.rows);
            }
          }finally{
            // A rejected claim still gets a read-only snapshot.
            if(opening)unsubscribe.claimSettled();
          }
        }
        else if(message.type==='input'){
          if(message.clientId!==clientId||message.epoch!==epoch)throw new AppError('TERMINAL_LEASE_REQUIRED','Claim terminal control before sending input',409);
          if(typeof message.data!=='string'||message.data.length>128*1024)throw new AppError('INPUT_TOO_LARGE','Paste at most 128 KiB at once');await terminal.input(id,message.clientId,message.epoch,message.data);
        }
        else if(message.type==='paste'){
          if(message.clientId!==clientId||message.epoch!==epoch)throw new AppError('TERMINAL_LEASE_REQUIRED','Claim terminal control before pasting',409);
          if(typeof message.data!=='string')throw new AppError('INVALID_TERMINAL_INPUT','Paste text must be a string');
          // paste-buffer turns each LF into a CR and leaves CR alone, so CRLF would press Enter twice.
          await terminal.pasteAttachmentsWithLease(id,message.clientId,message.epoch,message.data.replace(/\r\n?/g,'\n'));
        }
        else if(message.type==='resize'){
          if(message.clientId!==clientId||message.epoch!==epoch)throw new AppError('TERMINAL_LEASE_REQUIRED','Claim terminal control before resizing',409);
          await terminal.resize(id,message.clientId,message.epoch,message.cols,message.rows);
        }
        else if(message.type==='release'){await terminal.release(id,message.clientId,message.epoch);clientId=undefined;epoch=undefined;}
        else throw new AppError('INVALID_MESSAGE','Unknown terminal message');
      }).catch(error=>reply(error,requestType));
    });
    socket.on('close',()=>{closed=true;stopHeartbeat();unsubscribe();if(clientId&&epoch!==undefined)void terminal.release(id,clientId,epoch).catch(()=>undefined);});
  }));
}
