import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { AppError, requireString } from '../errors.js';
import { isLoopbackHost } from '../connection-addresses.js';
import { FILE_SITE_ROUTE, proxiedRequest } from '../auth.js';
import path from 'node:path';
import { CODE_INDEX_BUDGET, FILE_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import type { CodeLocation, ImageOcrFileInput } from '@riffet/contracts';
import { attachmentInfo, type UploadChunk } from '../workspace/attachment-uploads.js';
import { previewImageData, readFileBounded } from '../workspace/index.js';
import { linkOfRequest } from '../links/socket.js';
import { resolveManagedWorktreePath, type ReadOptions } from '../workspace/scope.js';
import { MAX_VISUALIZATION_BYTES, renderVisualization, VISUALIZATION_CSP } from '../visualization.js';
import { contentDisposition } from '../workspace/download.js';
import { mediaPreviewPage, renderFilePreview } from '../previews/index.js';
import { parseImageMaxEdge, resizeImageForDisplay } from '../previews/image-resize.js';
import { MAX_PREVIEW_FILE_BYTES, previewKind } from '../previews/formats.js';
import type { PreviewQuery } from '../previews/document.js';
import { EMPTY_INDEX_MARKER, extractIndexable, likePattern, normalizeQuery, snippet } from '../search/messages.js';
import { mergeMessageHits } from '../search/merge.js';
import { sequence, pageSize } from './params.js';
import { recognizeOcrReply } from './ocr.js';
import type { RouteDeps } from './deps.js';
import { sendsQuickChat } from '../chat/quick-chat.js';
import { backendVisibleToClient, clientSupportsFeature, hiddenBackendIds, hidesPluginAgents } from '../native/client-features.js';

function uploadHeaders(request: FastifyRequest, owner: Array<string | undefined>): UploadChunk {
  const invalid = () => new AppError('INVALID_ATTACHMENT', 'Invalid attachment upload headers');
  const header = (name: string) => {
    const value = request.headers[`x-riffet-${name}`];
    if (typeof value !== 'string' || !value) throw invalid();
    return value;
  };
  const bytes = (name: string) => {
    const raw = header(name);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw invalid();
    return Number(raw);
  };
  const id = header('upload-id');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) throw invalid();
  let name: string;
  try { name = decodeURIComponent(header('file-name')); } catch { throw invalid(); }
  const key = createHash('sha256').update(JSON.stringify([...owner, id])).digest('hex');
  const abort = request.headers['x-riffet-upload-abort'];
  if (abort !== undefined && abort !== '1') throw invalid();
  return { ...attachmentInfo(name, header('file-type')), key, offset: bytes('upload-offset'), size: bytes('upload-size'), abort: abort === '1' };
}

export function registerWorkspaceRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const {store,settings,workspace,nativeBackends,allowOutsideRead,auth}=deps;
  const localFileActions = (request: FastifyRequest) => isLoopbackHost(request.ip) && !proxiedRequest(request.headers);
  // Team data belongs to this server. A link can read ordinary project files, not private member homes.
  const readOptions = (request: FastifyRequest, projectId: string): ReadOptions => {
    const allowOutside = allowOutsideRead(request.headers);
    if (!allowOutside || linkOfRequest(request.raw)) return { allowOutside };
    return { allowOutside, canReadMember: id => {
      const member = deps.team?.()?.find(id);
      return member?.scope.kind === 'project' && member.scope.projectIds?.includes(projectId) === true;
    } };
  };
  const projectFile = (request: FastifyRequest<{Params:{id:string}}>, filePath: unknown, allowRoot = false) =>
    workspace.worktreeFile(store.getProject(request.params.id),requireString(filePath,'path',8192),allowRoot);
  const absoluteLocations = async (root:string,locations:CodeLocation[]) => {
    const paths=new Map([...new Set(locations.map(location=>location.path))].map(relative=>[
      relative,resolveManagedWorktreePath(root,relative,workspace.stateDir).catch(()=>undefined),
    ]));
    const checked=await Promise.all(locations.map(async location=>{
      const path=await paths.get(location.path);
      return path?{...location,path}:undefined;
    }));
    return checked.filter(location=>location!==undefined);
  };
  let backfill:Promise<void>|undefined;
  app.get<{Params:{id:string};Querystring:{path?:string;limit?:string;offset?:string;cursor?:string}}>('/api/projects/:id/files',async(request)=>workspace.files(store.getProject(request.params.id),{path:request.query.path,limit:pageSize(request.query.limit),offset:sequence(request.query.offset),cursor:request.query.cursor},readOptions(request, request.params.id)));
  app.get<{Params:{id:string};Querystring:{q?:string;limit?:string;offset?:string}}>('/api/projects/:id/find',async(request)=>workspace.find(store.getProject(request.params.id),{q:request.query.q??'',limit:pageSize(request.query.limit),offset:sequence(request.query.offset)}));
  /** Aborted when the client goes away before the answer, so its ripgrep scans stop with it. */
  const untilGone = (reply: FastifyReply) => { const controller = new AbortController(); reply.raw.once('close', () => { if (!reply.raw.writableFinished) controller.abort(); }); return controller.signal; };
  // Bare hits by default; `detail=1` answers `SearchResults` (`more`, `incomplete`) for clients that must tell "no more" from "stopped".
  const flag=(value?:string)=>value==='1'||value==='true';
  app.get<{Params:{id:string};Querystring:{q?:string;limit?:string;offset?:string;path?:string;case?:string;word?:string;regex?:string;include?:string;exclude?:string;detail?:string}}>('/api/projects/:id/search',async(request,reply)=>{
    const {query}=request;
    const result=await workspace.search(store.getProject(request.params.id),{q:requireString(query.q,'q',500),limit:pageSize(query.limit),offset:sequence(query.offset),...(query.path?{path:requireString(query.path,'path',8192)}:{}),caseSensitive:flag(query.case),word:flag(query.word),regex:flag(query.regex),include:query.include?.slice(0,2000),exclude:query.exclude?.slice(0,2000)},untilGone(reply));
    return flag(query.detail)?result:result.hits;
  });
  app.get<{Params:{id:string};Querystring:{path?:string;line?:string;column?:string;word?:string}}>('/api/projects/:id/code/definition',async(request,reply)=>{
    const file=await projectFile(request,request.query.path);
    const result=await workspace.definition(file.project,{path:file.path,line:Number(request.query.line),column:Number(request.query.column),word:requireString(request.query.word,'word',200)},untilGone(reply));
    return file.project.id===request.params.id?result:{locations:await absoluteLocations(file.project.cwd,result.locations)};
  });
  app.get<{Params:{id:string};Querystring:{q?:string;types?:string;limit?:string}}>('/api/projects/:id/code/symbols',async(request)=>workspace.symbolSearch(store.getProject(request.params.id),request.query.q===undefined?'':requireString(request.query.q,'q',200),{types:request.query.types==='1'||request.query.types==='true',limit:Math.min(CODE_INDEX_BUDGET.maxSearchResults,Math.max(1,Math.floor(Number(request.query.limit))||CODE_INDEX_BUDGET.searchResults))}));
  app.get<{Params:{id:string};Querystring:{path?:string}}>('/api/projects/:id/code/outline',async(request)=>{
    const file=await projectFile(request,request.query.path);
    const result=await workspace.outline(file.project,file.path);
    return file.project.id===request.params.id?result:{...result,path:file.path};
  });
  app.get<{Params:{id:string}}>('/api/projects/:id/code/index',async(request)=>workspace.codeIndexStatus(store.getProject(request.params.id)));
  app.post<{Params:{id:string}}>('/api/projects/:id/code/index',async(request)=>workspace.rebuildCodeIndex(store.getProject(request.params.id)));
  app.post<{Params:{id:string};Body:{lease?:unknown;watching?:unknown}}>('/api/projects/:id/code/index/watch',async(request)=>workspace.watchCodeIndex(store.getProject(request.params.id),requireString(request.body?.lease,'lease',64),request.body?.watching!==false));
  app.get<{Params:{id:string}}>('/api/projects/:id/code/modules',async(request)=>workspace.codeModules(store.getProject(request.params.id)));
  app.get<{Params:{id:string};Querystring:{path?:string;word?:string;scope?:string}}>('/api/projects/:id/code/references',async(request,reply)=>{
    const file=await projectFile(request,request.query.path);
    const result=await workspace.references(file.project,{path:file.path,word:requireString(request.query.word,'word',200),scope:request.query.scope==='module'?'module':'project'},untilGone(reply));
    return file.project.id===request.params.id?result:{...result,locations:await absoluteLocations(file.project.cwd,result.locations)};
  });
  /**
   * Conversation search across every project.
   *
   * Questions come from the persisted runs, so they cover the whole history for every provider
   * without reading one. Answers and tool calls come from `message_index`, filled whenever a
   * transcript passes through this server. Nothing here reads a provider on its own: see
   * `NativeBackendService.indexableTranscript`.
   */
  app.get<{Querystring:{q?:string;limit?:string;sessionId?:string}}>('/api/search/messages',async(request)=>{
    const query=normalizeQuery(request.query.q);
    if(!query)return{query:'',hits:[],pending:0};
    const quickChats=sendsQuickChat(request);
    const limit=request.query.limit===undefined?50:pageSize(request.query.limit);
    const sessionId=request.query.sessionId===undefined?undefined:requireString(request.query.sessionId,'sessionId',512);
    const pattern=likePattern(query);
    // A client without quick chat or pi support must not see those conversations. Hiding them after
    // each source's LIMIT would let recent chats crowd older matches out of the result entirely.
    const hidden=hiddenBackendIds(request.headers);
    const excludeTaskWorkspaces=!clientSupportsFeature(request.headers,'projectless-tasks');
    const excludedBackendIds=[...(quickChats?[]:['chat']),...hidden];
    const hits=mergeMessageHits([store.searchPrompts(pattern,limit,sessionId,excludedBackendIds,excludeTaskWorkspaces,hidesPluginAgents(request.headers)),store.searchIndexedMessages(pattern,limit,sessionId,excludedBackendIds,excludeTaskWorkspaces,hidesPluginAgents(request.headers))],limit)
      // The 助理's background runs quote other conversations in their briefs, and a discussion's seats quote each other:
      // they are that work, not the owner's history.
      .filter(hit=>{try{const kind=store.getSession(hit.sessionId).origin?.kind;return kind!=='assistant'&&kind!=='council'&&kind!=='room';}catch{return true;}})
      .map(hit=>({sessionId:hit.sessionId,projectId:hit.projectId,sessionTitle:hit.sessionTitle,archived:hit.archived,backendId:hit.backendId,messageId:hit.messageId,kind:hit.kind,at:hit.at,snippet:snippet(hit.text,query),...(hit.runId?{runId:hit.runId}:{})}));
    const backendIds=nativeBackends.readOnlyTranscriptBackendIds().filter(backendId=>(quickChats||!nativeBackends.isModelChat(backendId))&&backendVisibleToClient(request.headers,backendId));
    const pending=store.countSessionsMissingMessages(backendIds,sessionId,excludeTaskWorkspaces);
    // One pass at a time: a search typed key by key must not start a reader per keystroke.
    if(pending&&!backfill){
      // Background work: the caller gets what is ready and asks again while anything is missing,
      // so a long backlog never makes the search box wait.
      backfill=(async()=>{
        for(const session of store.sessionsMissingMessages(backendIds,SEARCH_BACKFILL_BATCH,sessionId,excludeTaskWorkspaces)){
          try{
            const rows=extractIndexable(session.id,await nativeBackends.indexableTranscript(session.id));
            // A conversation that read back empty still gets a row, so it stops being "missing" and
            // every later search does not read it again. A read that fails stays missing, so it is
            // retried — that is the difference between "nothing there" and "could not look".
            store.indexMessages(rows.length?rows:[{sessionId:session.id,messageId:EMPTY_INDEX_MARKER,kind:'tool',text:'',at:new Date().toISOString()}]);
          }
          catch{/* a conversation that cannot be read now is retried by a later search */}
        }
      })().catch(()=>undefined).finally(()=>{backfill=undefined;});
    }
    return{query,hits,pending};
  });
  app.get<{Params:{id:string};Querystring:{path:string}}>('/api/projects/:id/file',async(request)=>{
    const access=readOptions(request,request.params.id);
    const file=await projectFile(request,request.query.path,access.allowOutside);
    const preview=await workspace.preview(file.project,file.path,{...access,diagrams:deps.diagrams.declarations()});
    if(file.project.id===request.params.id)return preview;
    // The parent project still owns the preview tab. Preserve the absolute address for later reads.
    return {...preview,path:file.path,editable:false};
  });
  const readProjectImage = async (request: FastifyRequest<{Params:{id:string}}>, filePath: unknown) => {
    const {attachments:harnessImageHomes,generated:generatedImageHomes}=nativeBackends.catalog.imageHomes();
    const file=await projectFile(request,filePath);
    return workspace.readPreviewImage(file.project,file.path,{...readOptions(request, file.project.id),harnessImageHomes,generatedImageHomes});
  };
  app.get<{Params:{id:string};Querystring:{path:string;maxEdge?:string}}>('/api/projects/:id/file/image',async(request,reply)=>{
    const {mimeType,data}=await readProjectImage(request,request.query.path);
    const output=await resizeImageForDisplay(data,mimeType,parseImageMaxEdge(request.query.maxEdge));
    reply.header('Content-Type',mimeType).header('Content-Disposition','inline').header('X-Content-Type-Options','nosniff');
    // SVG is inert as an image, but a direct document navigation must remain isolated too.
    if(mimeType==='image/svg+xml')reply.header('Content-Security-Policy',"sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'");
    return reply.send(output);
  });
  app.post<{Params:{id:string};Body:ImageOcrFileInput}>('/api/projects/:id/file/ocr',{bodyLimit:64*1024},(request,reply)=>
    recognizeOcrReply(reply,async()=>{
      const version=request.body?.version===undefined?undefined:requireString(request.body.version,'version',128);
      const image=await readProjectImage(request,request.body?.path);
      if(version&&/^[0-9a-f]{64}$/i.test(version)&&createHash('sha256').update(image.data).digest('hex')!==version.toLowerCase()){
        throw new AppError('OCR_IMAGE_CHANGED','Image has changed since it was opened',409);
      }
      return image;
    }));
  app.get<{Params:{id:string};Querystring:{path:string;download?:string;render?:string;page?:string} & PreviewQuery}>('/api/projects/:id/file/raw',async(request,reply)=>{
    const target=await projectFile(request,request.query.path);
    const access=readOptions(request, target.project.id);
    const file=await workspace.rawFile(target.project,target.path,access);
    if(request.query.render==='preview'&&request.query.download!=='1'&&previewKind(file.name,undefined,deps.diagrams.declarations())==='media'){
      // Streamed through a file-site address: the player runs in an opaque origin without the session cookie.
      const token=auth.issueFileSite(request,{projectId:target.project.id,root:path.dirname(file.path),only:file.name});
      const page=mediaPreviewPage(file.name,`../../../file-sites/${token}/${encodeURIComponent(file.name)}`,request.query);
      return reply.type('text/html; charset=utf-8').header('Content-Security-Policy',page.csp)
        .header('Referrer-Policy','no-referrer').header('X-Content-Type-Options','nosniff').header('Cache-Control','no-store').send(page.html);
    }
    if(request.query.render==='preview'&&request.query.download!=='1'){
      const data=await readFileBounded(file.path,MAX_PREVIEW_FILE_BYTES);
      const page=await renderFilePreview(data,file.name,request.query,async source=>{
        if(/^attachment:[a-f0-9-]{36}$/i.test(source))return previewImageData((await workspace.readAttachment(source.slice('attachment:'.length))).data);
        const relative=decodeURIComponent(source.split(/[?#]/,1)[0]!);
        const absolute=path.resolve(path.dirname(file.path),relative);
        if(target.project.id===request.params.id)return workspace.readPreviewImage(target.project,absolute,access);
        const image=await resolveManagedWorktreePath(target.project.cwd,absolute,workspace.stateDir);
        return workspace.readPreviewImage(target.project,image);
      },deps.diagrams);
      return reply.type('text/html; charset=utf-8').header('Content-Security-Policy',page.csp)
        .header('Referrer-Policy','no-referrer').header('X-Content-Type-Options','nosniff').header('Cache-Control','no-store').send(page.html);
    }
    if(request.query.render==='site'&&request.query.download!=='1'){
      if(!file.contentType.startsWith('text/html'))throw new AppError('INVALID_SITE','A page preview must be an HTML file',415,undefined,{ subject: 'file' });
      // `page` reopens another page of the same site, so the root stays the folder of the file first opened.
      const page=request.query.page===undefined?file.name:requireString(request.query.page,'page',8192);
      if(page.includes('\0')||page.split('/').some(part=>!part||part==='.'||part==='..'))throw new AppError('INVALID_PATH','page must be a path inside the page\'s folder');
      const token=auth.issueFileSite(request,{projectId:target.project.id,...await workspace.siteScope(target.project,file.path)});
      // Relative to `/api/projects/:id/file/raw`, so a deployment prefix carries over.
      return reply.redirect(`../../../file-sites/${token}/${page.split('/').map(encodeURIComponent).join('/')}`,302);
    }
    if(request.query.render==='visualize'&&request.query.download!=='1'){
      if(!file.contentType.startsWith('text/html'))throw new AppError('INVALID_VISUALIZATION','A visualization preview must be an HTML file',415,undefined,{ subject: 'file' });
      const source=(await readFileBounded(file.path,MAX_VISUALIZATION_BYTES)).toString('utf8');
      return reply.type('text/html; charset=utf-8').header('Content-Security-Policy',VISUALIZATION_CSP)
        .header('Referrer-Policy','no-referrer').header('X-Content-Type-Options','nosniff').header('Cache-Control','no-store')
        .send(await renderVisualization(source,file.name,request.query.scheme));
    }
    const attachment=request.query.download==='1'||!file.inline;
    reply.header('Content-Type',file.contentType).header('Content-Length',String(file.size)).header('Last-Modified',file.mtime.toUTCString())
      .header('Cache-Control','private, no-cache').header('X-Content-Type-Options','nosniff')
      .header('Content-Disposition',contentDisposition(attachment?'attachment':'inline',file.name));
    // An opened file runs in an opaque origin, away from the app's session. Chrome will not render
    // a PDF in a sandbox, and its viewer is isolated already.
    if(!file.contentType.startsWith('application/pdf'))reply.header('Content-Security-Policy',`sandbox ${FILE_SITE_SANDBOX}`);
    return sendFile(request,reply,file);
  });
  // A previewed page and the files its links name. Visibility was checked when the token was minted
  // under `/api/projects/:id`; the page's requests cannot carry the client's feature declaration.
  app.get<{Params:{'*':string}}>(FILE_SITE_ROUTE,async(request,reply)=>{
    const split=request.params['*'].indexOf('/');
    const relative=split>0?request.params['*'].slice(split+1):request.params['*'];
    // Opaque-origin fetches and module scripts are CORS requests; they carry no credentials.
    reply.header('Access-Control-Allow-Origin','*').header('Content-Security-Policy',`sandbox ${FILE_SITE_SANDBOX}; frame-ancestors 'self'`);
    try{
      const scope=split>0?auth.fileSite(request.params['*'].slice(0,split),request):undefined;
      if(!scope)throw new AppError('UNAUTHENTICATED','This preview has expired; reopen the file',401);
      const file=await workspace.siteFile(store.getProject(scope.projectId),scope.root,relative,{...readOptions(request, scope.projectId),only:scope.only});
      // Revalidated rather than refetched: a page's shared assets come back on every link followed.
      const etag=`W/"${file.size.toString(36)}-${Math.floor(file.mtime.getTime()).toString(36)}"`;
      reply.header('Cache-Control','private, no-cache').header('ETag',etag).header('Last-Modified',file.mtime.toUTCString());
      if(request.headers['if-none-match']===etag)return reply.code(304).send();
      reply.header('Content-Type',file.contentType).header('Content-Disposition',contentDisposition(file.inline?'inline':'attachment',file.name));
      if(file.contentType.startsWith('text/html')&&file.size<=MAX_PREVIEW_FILE_BYTES)
        return reply.send(reportsLocation((await readFileBounded(file.path,MAX_PREVIEW_FILE_BYTES)).toString('utf8')));
      return sendFile(request,reply,file);
    }catch(error){
      // A link followed inside the preview gets a page rather than a JSON envelope; an expired one
      // tells the panel, which opens the same page again under a fresh token.
      const page=['document','iframe'].includes(String(request.headers['sec-fetch-dest']));
      if(!page||!(error instanceof AppError))throw error;
      return reply.code(error.statusCode).type('text/html; charset=utf-8').send(sitePageError(error.statusCode,relative));
    }
  });
  app.get<{Params:{id:string};Querystring:{path?:string;check?:string}}>('/api/projects/:id/archive',async(request,reply)=>{
    const archive=await workspace.archive(store.getProject(request.params.id),request.query.path??'');
    if(request.query.check==='1')return {name:archive.name,files:archive.files,bytes:archive.bytes};
    reply.header('Content-Type','application/zip').header('Cache-Control','no-store').header('Content-Disposition',contentDisposition('attachment',archive.name));
    return reply.send(archive.stream());
  });
  app.post<{Params:{id:string};Body:{path:string;line?:number}}>('/api/projects/:id/open',async(request)=>{
    const file=await projectFile(request,request.body?.path);
    return workspace.openInEditor(file.project,file.path,request.body.line,settings.getSettings().editorCommand,readOptions(request, file.project.id));
  });
  // Changes to project files (`workspace/write.ts`); a save names the version it was edited from.
  app.put<{Params:{id:string};Body:{path:string;content:string;expectedHash:string}}>('/api/projects/:id/file',async(request)=>workspace.writes.save(store.getProject(request.params.id),{path:requireString(request.body?.path,'path',8192),content:request.body.content,expectedHash:requireString(request.body.expectedHash,'expectedHash',128)}));
  app.post<{Params:{id:string};Body:{path:string;kind:'file'|'directory'}}>('/api/projects/:id/file/create',async(request)=>workspace.writes.create(store.getProject(request.params.id),{path:requireString(request.body?.path,'path',8192),kind:request.body.kind}));
  app.post<{Params:{id:string};Body:{from:string;to:string}}>('/api/projects/:id/file/move',async(request)=>workspace.writes.move(store.getProject(request.params.id),{from:requireString(request.body?.from,'from',8192),to:requireString(request.body.to,'to',8192)}));
  app.post<{Params:{id:string};Body:{path:string;permanent?:boolean}}>('/api/projects/:id/file/delete',async(request)=>workspace.writes.remove(store.getProject(request.params.id),{path:requireString(request.body?.path,'path',8192),permanent:request.body.permanent===true}));
  app.post<{Params:{id:string};Body:{restoreId:string}}>('/api/projects/:id/file/restore',async(request)=>workspace.writes.restore(store.getProject(request.params.id),requireString(request.body?.restoreId,'restoreId',64)));
  app.get<{Params:{id:string}}>('/api/projects/:id/reveal',async(request)=>{
    store.getProject(request.params.id);
    return {supported:process.platform==='darwin'&&localFileActions(request)};
  });
  app.post<{Params:{id:string};Body:{path:string}}>('/api/projects/:id/reveal',async(request)=>{
    if(!localFileActions(request))throw new AppError('LOCAL_ACCESS_ONLY','Finder actions only accept direct local connections',403);
    const file=await projectFile(request,request.body?.path);
    return workspace.revealInFinder(file.project,file.path,readOptions(request, file.project.id));
  });
  // Keep octet-stream local to the two existing, authenticated chat routes. The parser bounds
  // each request even without Content-Length. JSON bodies keep their existing Fastify limit.
  app.register(async scope => {
    scope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: FILE_BUDGET.attachmentChunkBytes },
      (_request, body, done) => done(null, body));
    type Body = Buffer | Parameters<typeof workspace.upload>[1];
    const receive = async (request: FastifyRequest<{ Params: { id?: string }; Body: Body }>, reply: FastifyReply) => {
      const project = request.params.id ? store.getProject(request.params.id) : undefined;
      if (!Buffer.isBuffer(request.body)) return workspace.upload(project, request.body);
      const context = auth.authenticate(request, true);
      const owner = [context.kind, context.linkServerId ?? context.deviceId ?? context.cookie, project?.id];
      const chunk = uploadHeaders(request, owner);
      const result = await workspace.uploads.chunk(project, chunk, request.body);
      return result ?? reply.code(204).send();
    };
    scope.post<{ Params: { id?: string }; Body: Body }>('/api/projects/:id/attachments', receive);
    scope.post<{ Params: { id?: string }; Body: Body }>('/api/attachments', receive);
  });
  app.get<{Params:{id:string}}>('/api/attachments/:id/metadata',async(request)=>workspace.readAttachmentMetadata(request.params.id));
  app.post<{Params:{id:string}}>('/api/attachments/:id/ocr',{bodyLimit:1024},(request,reply)=>
    recognizeOcrReply(reply,async()=>{
      const {attachment,data}=await workspace.readAttachment(request.params.id);
      return {data,mimeType:attachment.mimeType};
    }));
  app.get<{Params:{id:string};Querystring:{render?:string;maxEdge?:string} & PreviewQuery}>('/api/attachments/:id',async(request,reply)=>{
    const attachment=await workspace.readAttachmentMetadata(request.params.id);
    if(request.query.render!=='preview' && !/^image\//i.test(attachment.mimeType)){
      reply.header('Content-Type',attachment.mimeType).header('Content-Disposition',`attachment; filename*=UTF-8''${encodeURIComponent(attachment.name)}`)
        .header('X-Content-Type-Options','nosniff').header('ETag',`"${attachment.id}"`);
      return sendFile(request,reply,attachment);
    }
    const {data}=await workspace.readAttachment(request.params.id);
    if(request.query.render==='preview'){
      const page=await renderFilePreview(data,attachment.name,request.query,async source=>{
        if(!/^attachment:[a-f0-9-]{36}$/i.test(source))throw new AppError('INVALID_PATH','Attachment image references require an attachment id',400);
        return previewImageData((await workspace.readAttachment(source.slice('attachment:'.length))).data);
      },deps.diagrams);
      return reply.type('text/html; charset=utf-8').header('Content-Security-Policy',page.csp)
        .header('Referrer-Policy','no-referrer').header('X-Content-Type-Options','nosniff').header('Cache-Control','no-store').send(page.html);
    }
    const inlineImage=/^image\/(?:png|jpeg|gif|webp|avif|bmp)$/i.test(attachment.mimeType);
    const maxEdge=inlineImage?parseImageMaxEdge(request.query.maxEdge):undefined;
    const output=await resizeImageForDisplay(data,attachment.mimeType,maxEdge);
    reply.header('Content-Type',attachment.mimeType).header('Content-Length',String(output.length)).header('X-Content-Type-Options','nosniff')
      .header('Content-Disposition',`${inlineImage?'inline':'attachment'}; filename*=UTF-8''${encodeURIComponent(attachment.name)}`);
    return reply.send(output);
  });
}
/**
 * The file's bytes, or the one range a player or viewer asks for (RFC 9110 §14). AVPlayer will not
 * play a file it cannot seek, and a browser's player only seeks within what it has downloaded unless
 * the server answers ranges. Several ranges in one request are answered with the whole file, which
 * the RFC allows; no client here asks for them.
 */
function sendFile(request: FastifyRequest, reply: FastifyReply, file: { path: string; size: number }) {
  reply.header('Accept-Ranges','bytes');
  const range=byteRange(request.headers.range,file.size);
  // `If-Range` names the version the client holds; a file changed since gets the whole new file. Only a
  // strong validator matches (§13.1.5): a weak ETag never does.
  const ifRange=request.headers['if-range'];
  const etag=reply.getHeader('etag');
  const current=ifRange===undefined||ifRange===reply.getHeader('last-modified')||(typeof etag==='string'&&!etag.startsWith('W/')&&ifRange===etag);
  if(range==='unsatisfiable'&&current)return reply.code(416).header('Content-Range',`bytes */${file.size}`).send();
  // Bounded at the size sent in `Content-Length`: a file still being written must not run past it.
  if(!range||range==='unsatisfiable'||!current)return reply.header('Content-Length',String(file.size)).send(file.size?createReadStream(file.path,{start:0,end:file.size-1}):'');
  return reply.code(206).header('Content-Range',`bytes ${range.start}-${range.end}/${file.size}`).header('Content-Length',String(range.end-range.start+1))
    .send(createReadStream(file.path,{start:range.start,end:range.end}));
}
/** A single `bytes=` range resolved against the size; anything else is ignored and the whole file sent. */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | undefined {
  const match=/^bytes=(\d*)-(\d*)$/.exec(header?.trim()??'');
  if(!match||(!match[1]&&!match[2]))return undefined;
  if(!match[1]){
    const suffix=Number(match[2]);
    if(!suffix||!size)return 'unsatisfiable';
    return {start:Math.max(0,size-suffix),end:size-1};
  }
  const start=Number(match[1]);
  if(start>=size)return 'unsatisfiable';
  const end=match[2]?Math.min(Number(match[2]),size-1):size-1;
  return end<start?undefined:{start,end};
}
/** What an opened or previewed file may do: run in an opaque origin, away from the app's session. */
const FILE_SITE_SANDBOX='allow-scripts allow-popups allow-forms allow-modals allow-downloads';
/**
 * Tells the embedding panel which page the preview now shows. The script goes inside `<head>` (or
 * after the doctype), so it never switches the page into quirks mode and runs before a page CSP.
 */
function reportsLocation(html: string, status = 200): string {
  const script=`<script>try{if(parent!==window)parent.postMessage({type:"riffet-file-site",path:location.pathname,status:${status}},"*")}catch(e){}</script>`;
  const anchor=/<head(?:\s[^>]*)?>/i.exec(html)??/<html(?:\s[^>]*)?>/i.exec(html)??/<!doctype[^>]*>/i.exec(html);
  if(!anchor)return script+html;
  const at=anchor.index+anchor[0].length;
  return html.slice(0,at)+script+html.slice(at);
}
/** The status and the path asked for, in place of the page; the panel header already names the folder. */
function sitePageError(status: number, relative: string): string {
  const escaped=relative.replace(/[&<>"]/g,character=>`&#${character.charCodeAt(0)};`);
  return reportsLocation(`<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:13px ui-monospace,SFMono-Regular,Menlo,monospace;color:GrayText}</style></head><body>${status} · ${escaped}</body></html>`,status);
}
/** Conversations read to fill the search index in one request, so a search stays responsive. */
const SEARCH_BACKFILL_BATCH = 6;
