import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { Attachment, DiscussionCreateRequest, DiscussionSource, ModelInfo, Run, Session } from '@contracts';
import { IconChevronDown, IconEllipsis, IconMaximize, IconMessagesSquare, IconMinimize, IconTrash2, IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { FeedbackNotice } from '@/components/ui/feedback-notice';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { api, HttpError, type NativeSessionCreateResult } from '@/lib/api';
import { sessionBackend, useBackendLabel } from '@/lib/backends';
import { catalogParams, catalogSelection, parseSelection, serializeSelection } from '@/lib/models';
import { cn, errorMessage, newId } from '@/lib/utils';
import { Composer } from './Composer';
import { TranscriptView } from './TranscriptView';
import { AnswerBringBackContext, WorkingIndicator } from './Timeline';
import { useSessionSync } from './useSessionSync';
import { useSessionTranscript } from './useSessionTranscript';
import { isUncertainRequest } from './nativeOutbox';
import { markTargetOf, SessionMarksContext } from './marks';
import type { TimelineItem } from './model';
import { ImageSourceContext, sessionImageSource } from './imageSource';
import { FileAccessContext } from './fileAccess';
import { SubagentContext, SubagentStoreContext, NativeJobStoreContext } from './subagents';
import { ActivityContext, useActivityControls } from './Activities';
import { OverlayScopeContext, useOverlayState } from '@/lib/overlay-navigation';
import { readNativeOutbox, writeNativeOutbox, removeNativeOutbox } from '@/lib/native-outbox-storage';
import { ModelPicker } from './ModelPicker';
import { isSessionDeleted, onSessionsDeleted } from '@/lib/session-deletion';
import { requestSessionDeletion, useDeletionLoading } from '../SessionDeletion';
import { useLists } from '../state/stores';
import { runStatusIn } from '../../../../../packages/timeline/src/standing';

export interface DiscussionDraft { id: string; source: DiscussionSource; request?: DiscussionCreateRequest }
export type DiscussionTarget = { draft: DiscussionDraft } | { session: Session; run?: Run };
const pendingKey = (parentId: string) => `riffet.discussion-create.${parentId}`;
const draftSourceKey = (parentId: string) => `riffet.discussion-source.${parentId}`;
const selectedKey = (parentId: string) => `riffet.discussion-selected.${parentId}`;

function readSource(parentId: string): DiscussionDraft | undefined {
  try {
    const draft = JSON.parse(sessionStorage.getItem(draftSourceKey(parentId)) ?? 'null') as DiscussionDraft | null;
    return draft && typeof draft.id === 'string' && typeof draft.source?.anchor?.messageId === 'string'
      && typeof draft.source.quote?.exact === 'string' && typeof draft.source.quote.prefix === 'string'
      && typeof draft.source.quote.suffix === 'string' ? draft : undefined;
  } catch { return undefined; }
}

function readSelected(parentId: string): string | undefined {
  try { return sessionStorage.getItem(selectedKey(parentId)) ?? undefined; }
  catch { return undefined; }
}

function selectStored(parentId: string, sessionId?: string): void {
  try {
    if (sessionId) sessionStorage.setItem(selectedKey(parentId), sessionId);
    else sessionStorage.removeItem(selectedKey(parentId));
  } catch { /* The current discussion still remains selected in memory. */ }
}

function readPending(parentId: string): DiscussionDraft | undefined {
  try {
    const copies = readNativeOutbox([pendingKey(parentId)]).filter(item => item.key === pendingKey(parentId));
    if (new Set(copies.map(item => item.value)).size > 1) return undefined;
    const value = JSON.parse(copies[0]?.value ?? 'null') as Partial<DiscussionCreateRequest> | null;
    if (!value || typeof value.clientSessionId !== 'string' || typeof value.commandId !== 'string' || typeof value.text !== 'string'
      || typeof value.anchor?.messageId !== 'string' || typeof value.quote?.exact !== 'string'
      || typeof value.quote.prefix !== 'string' || typeof value.quote.suffix !== 'string') return undefined;
    const request = value as DiscussionCreateRequest;
    return { id: request.clientSessionId, source: { anchor: request.anchor, quote: request.quote }, request };
  } catch { return undefined; }
}

/** The first question, from either composer. A lost receipt keeps the original ids for recovery. */
async function postDiscussion(parentId: string, request: DiscussionCreateRequest) {
  const result = await api.createDiscussion(parentId, request);
  removeNativeOutbox(pendingKey(parentId));
  return result;
}

/** /btw takes the latest answer as its source. Its snapshot is captured by the server, as for a selection. */
export async function discussionFromLatest(
  timeline: readonly TimelineItem[], question: string, parentId: string,
): Promise<(DiscussionSource & { session?: Session }) | undefined> {
  const text = question.trim();
  if (!text) {
    const draft = readPending(parentId) ?? readSource(parentId);
    if (draft) return draft.source;
  }
  const answer = timeline.findLast(item => item.kind === 'assistant' && /[\p{L}\p{N}]/u.test(item.text));
  const target = answer && markTargetOf(answer);
  if (!target) return undefined;
  const exact = target.text.trim().slice(0, 240);
  const source = { anchor: target.anchor, quote: { exact, prefix: '', suffix: '' } };
  if (!text) return source;
  // A typed question owns a separate id. Any unsent side-panel draft keeps its passage and input.
  const key = pendingKey(parentId);
  if (readNativeOutbox([key]).some(item => item.key === key)) {
    throw new Error(i18n._(msg`暂时无法确认是否已发送，请先检查状态`));
  }
  const request = { ...source, clientSessionId: newId(), commandId: newId(), text };
  writeNativeOutbox(key, JSON.stringify(request));
  try {
    const { session } = await postDiscussion(parentId, request);
    return { ...source, session };
  } catch (failure) {
    // Opening the panel picks up the pending request. A definite rejection leaves the main draft intact.
    if (isUncertainRequest(failure)) return source;
    removeNativeOutbox(key);
    throw failure;
  }
}

/** Parent-scoped UI state. Closing the panel keeps its target; the server owns sent discussions. */
export function useSideDiscussion(parent: Session, active: boolean, onSessionChanged: (session: Session) => void, onTargetDeleted?: () => void) {
  const [threads, setThreads] = useState<Session[]>([]);
  const [target, setTarget] = useState<DiscussionTarget>();
  const [listError, setListError] = useState('');
  const listRequest = useRef<AbortController>(undefined);
  const mounted = useRef(true);
  const parentId = useRef(parent.id);
  parentId.current = parent.id;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const refresh = useCallback(async () => {
    listRequest.current?.abort();
    const controller = new AbortController();
    listRequest.current = controller;
    setListError('');
    try {
      const sessions = await api.discussions(parent.id, controller.signal);
      if (!controller.signal.aborted) {
        const live = sessions.filter(item => !isSessionDeleted(item.id));
        setThreads(live);
        const selected = readSelected(parent.id);
        const saved = selected && live.find(session => session.id === selected);
        if (saved) setTarget(current => current ?? { session: saved });
      }
    } catch (error) {
      if (!controller.signal.aborted) setListError(errorMessage(error));
    } finally {
      if (listRequest.current === controller) listRequest.current = undefined;
    }
  }, [parent.id]);
  useEffect(() => {
    setThreads([]);
    const pending = readPending(parent.id) ?? (readSelected(parent.id) ? undefined : readSource(parent.id));
    setTarget(pending ? { draft: pending } : undefined);
  }, [parent.id]);
  useEffect(() => {
    if (!active) return;
    void refresh();
    return () => listRequest.current?.abort();
  }, [active, refresh]);
  // A side chat deleted here or elsewhere leaves the list, and the panel stops showing it.
  useEffect(() => onSessionsDeleted((ids) => {
    setThreads(current => current.filter(item => !ids.includes(item.id)));
    if (target && 'session' in target && ids.includes(target.session.id)) { setTarget(undefined); onTargetDeleted?.(); }
  }), [target, onTargetDeleted]);
  const start = useCallback((source: DiscussionSource) => {
    // An uncertain creation remains the same request until it has a receipt.
    const pending = readPending(parent.id);
    const stored = readSource(parent.id);
    // Before the first send there is one draft per parent. Changing its passage retains its input.
    const draft = pending ?? { id: stored?.id ?? newId(), source };
    if (!pending || !stored) {
      try { sessionStorage.setItem(draftSourceKey(parent.id), JSON.stringify({ id: draft.id, source: draft.source })); } catch { /* Composer reports unavailable draft storage. */ }
    }
    selectStored(parent.id);
    setTarget({ draft });
  }, [parent.id]);
  const created = useCallback((result: NativeSessionCreateResult) => {
    if (result.session.origin?.sessionId !== parentId.current) return;
    const ownsDraft = readSource(parent.id)?.id === result.session.id;
    try { if (ownsDraft) sessionStorage.removeItem(draftSourceKey(parent.id)); } catch { /* The durable discussion remains discoverable. */ }
    if (!mounted.current) {
      if (ownsDraft && !readSelected(parent.id)) selectStored(parent.id, result.session.id);
      onSessionChanged(result.session);
      return;
    }
    listRequest.current?.abort();
    setThreads(current => [result.session, ...current.filter(item => item.id !== result.session.id)]);
    setTarget(current => {
      if (current && ('session' in current || current.draft.id !== result.session.id)) return current;
      selectStored(parent.id, result.session.id);
      return { session: result.session, run: result.run };
    });
    onSessionChanged(result.session);
  }, [parent.id, onSessionChanged]);
  const changed = useCallback((session: Session) => {
    if (session.origin?.sessionId !== parentId.current) return;
    setThreads(current => current.map(item => item.id === session.id ? session : item));
    setTarget(current => current && 'session' in current && current.session.id === session.id ? { ...current, session } : current);
    onSessionChanged(session);
  }, [onSessionChanged]);
  const reopen = useCallback((session: Session) => {
    selectStored(parent.id, session.id);
    setTarget({ session });
  }, [parent.id]);
  return { threads, target, listError, start, created, changed, reopen, refresh };
}

type DiscussionController = ReturnType<typeof useSideDiscussion>;

export function DiscussionPanel({ parent, discussion, active, enterBehavior, onLocateSource, onBringBack, onClose, expandedSize, onToggleSize, className }: {
  parent: Session;
  discussion: DiscussionController;
  active: boolean;
  enterBehavior?: string;
  onLocateSource: (source: DiscussionSource) => void;
  onBringBack: (text: string) => void;
  onClose: () => void;
  expandedSize: boolean;
  onToggleSize: () => void;
  className?: string;
}) {
  const { t } = useLingui();
  const target = discussion.target;
  const source = target && ('draft' in target ? target.draft.source : target.session.origin?.discussion);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => setExpanded(false), [source?.quote.exact]);
  const title = target && 'session' in target ? target.session.title : t`侧边聊天`;
  const deletable = useLists(state => state.sessionDelete);
  const chat = target && 'session' in target ? target.session : undefined;
  const deleting = useDeletionLoading(chat?.id ?? '');
  return (
    <div className={cn('flex min-h-0 min-w-0 flex-col', className)}>
      <div className="flex h-12 shrink-0 items-center gap-1.5 px-3">
        <IconMessagesSquare className="size-4 shrink-0 text-fg-3" />
        {discussion.threads.length > 0 ? <DropdownMenu onOpenChange={open => { if (open) void discussion.refresh(); }}>
          <Tip label={title}><DropdownMenuTrigger className="flex min-w-0 flex-1 items-center gap-1 rounded-control px-1 py-1 text-left text-sm font-medium text-fg outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-focus"><span className="min-w-0 truncate">{title}</span><IconChevronDown className="size-3 shrink-0 text-fg-3" /></DropdownMenuTrigger></Tip>
          <DropdownMenuContent align="start" className="max-h-80 w-72 overflow-y-auto">
            {discussion.threads.map(session => <DropdownMenuItem key={session.id} onSelect={() => discussion.reopen(session)} className="min-w-0"><span className="truncate">{session.title}</span></DropdownMenuItem>)}
          </DropdownMenuContent>
        </DropdownMenu> : <span className="min-w-0 flex-1 truncate text-sm font-medium">{title}</span>}
        {deletable && chat && <DropdownMenu>
          <Tip label={t`更多操作`}><DropdownMenuTrigger asChild><Button size="icon-sm" variant="quiet" aria-label={t`更多操作`}><IconEllipsis className="size-4" /></Button></DropdownMenuTrigger></Tip>
          <DropdownMenuContent align="end">
            <DropdownMenuItem variant="danger" disabled={deleting} onSelect={() => void requestSessionDeletion(chat)}><IconTrash2 /><Trans>删除…</Trans></DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>}
        <Tip label={expandedSize ? t`恢复大小` : t`放大聊天`}><Button size="icon-sm" variant="quiet" aria-label={expandedSize ? t`恢复大小` : t`放大聊天`} onClick={onToggleSize}>{expandedSize ? <IconMinimize className="size-4" /> : <IconMaximize className="size-4" />}</Button></Tip>
        <Tip label={t`关闭侧边聊天`}><Button size="icon-sm" variant="quiet" aria-label={t`关闭侧边聊天`} onClick={onClose}><IconX className="size-4" /></Button></Tip>
      </div>
      {source && <div className="shrink-0 px-3 pb-2">
        <div className="flex items-start gap-1 rounded-container bg-subtle p-2.5">
          <Tip label={t`回到原文`}>
            <button type="button" aria-label={t`回到原文`} onClick={() => onLocateSource(source)} className="min-w-0 flex-1 rounded-small text-left text-xs text-fg-2 outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-focus">
              <span className={cn('block whitespace-pre-wrap wrap-anywhere', expanded ? 'max-h-28 overflow-y-auto' : 'line-clamp-2')}>{source.quote.exact}</span>
            </button>
          </Tip>
          <Tip label={expanded ? t`收起` : t`展开`}><Button size="icon-xs" variant="quiet" aria-label={expanded ? t`收起` : t`展开`} onClick={() => setExpanded(value => !value)}><IconChevronDown className={cn('size-3.5', expanded && 'rotate-180')} /></Button></Tip>
        </div>
      </div>}
      <FeedbackNotice scope={parent.id} message={discussion.listError} tone="warning" className="mx-3 mt-3" action={() => <Button size="xs" onClick={() => void discussion.refresh()}><Trans>重试</Trans></Button>} />
      {target && 'draft' in target
        ? <NewDiscussion key={target.draft.id} parent={parent} draft={target.draft} active={active} enterBehavior={enterBehavior} onCreated={discussion.created} />
        : active && (target
          ? <DiscussionConversation key={target.session.id} session={target.session} initialRun={target.run} enterBehavior={enterBehavior} onSessionChanged={discussion.changed} onBringBack={onBringBack} />
          : <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-sm text-fg-3"><Trans>选中回答中的文字开始聊天</Trans></div>)}
    </div>
  );
}

/** Closing releases the conversation's transcript and keeps the selected thread or unsent draft. */
export function SideDiscussionPanel({ parent, source, openRequest, active, enterBehavior, onClose, onSessionChanged, onOpenSource, onBringBack, onRequestConsumed }: {
  parent: Session;
  source?: DiscussionSource;
  /** A discussion to show, e.g. one picked from the session's info; each new `nonce` is a new request. */
  openRequest?: { session: Session; nonce: number };
  active: boolean;
  enterBehavior?: string;
  onClose: () => void;
  onSessionChanged: (session: Session) => void;
  onOpenSource: (source: DiscussionSource) => void;
  onBringBack: (text: string) => void;
  onRequestConsumed: () => void;
}) {
  const { t } = useLingui();
  const discussion = useSideDiscussion(parent, active, onSessionChanged, onClose);
  const pane = useRef<HTMLDivElement>(null);
  const [expandedSize, setExpandedSize] = useState(false);
  const { target } = discussion;
  const conversation = target && 'session' in target;
  const switching = source || (openRequest && (!conversation || target.session.id !== openRequest.session.id));
  const targetKey = target ? ('draft' in target ? `draft:${target.draft.id}` : `session:${target.session.id}`) : undefined;
  const overlay = useOverlayState({ open: active, onOpenChange: open => { if (!open) onClose(); } });
  useEffect(() => {
    if (!active) return;
    const frame = requestAnimationFrame(() => pane.current?.querySelector<HTMLTextAreaElement>('[data-composer-input]')?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [active, targetKey]);
  useEffect(() => {
    if (!active) return;
    if (source) discussion.start(source);
    else if (openRequest) discussion.reopen(openRequest.session);
    else return;
    onRequestConsumed();
  }, [active, source, openRequest, discussion.start, discussion.reopen, onRequestConsumed]);
  useEffect(() => {
    if (active && !source && !openRequest && !discussion.target && discussion.threads[0]) discussion.reopen(discussion.threads[0]);
  }, [active, source, openRequest, discussion.target, discussion.threads, discussion.reopen]);
  if (!active && (!target || conversation)) return null;
  return <OverlayScopeContext.Provider value={overlay.scope}><div ref={pane}
    role="dialog" aria-label={t`侧边聊天`} tabIndex={-1} data-composer-drop="none"
    className={cn('absolute bottom-3 right-3 z-(--z-dock) flex max-h-[calc(100%-24px)] max-w-[calc(100%-24px)] flex-col overflow-hidden rounded-floating bg-elevated text-fg shadow-pop outline-none',
      expandedSize ? 'h-[calc(100%-24px)] w-[560px]' : conversation ? 'h-[560px] w-[400px]' : 'h-[320px] w-[400px]',
      active ? 'animate-in fade-in-0 slide-in-from-right-2 duration-[var(--duration-fast)]' : 'hidden!')}
  ><DiscussionPanel parent={parent} discussion={discussion} active={active && !switching} enterBehavior={enterBehavior} onLocateSource={onOpenSource} onBringBack={onBringBack} onClose={onClose} expandedSize={expandedSize} onToggleSize={() => setExpandedSize(value => !value)} className="flex-1" /></div></OverlayScopeContext.Provider>;
}

function NewDiscussion({ parent, draft, active, enterBehavior, onCreated }: {
  parent: Session; draft: DiscussionDraft; active: boolean; enterBehavior?: string; onCreated: (result: NativeSessionCreateResult) => void;
}) {
  const { t } = useLingui();
  const [recovered] = useState(() => {
    const stored = readPending(parent.id);
    return draft.request ?? (stored?.id === draft.id ? stored.request : undefined);
  });
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [uncertain, setUncertain] = useState(Boolean(recovered));
  const models = useDiscussionModels(parent, active);
  const [chosen, setChosen] = useState<{ scope: string; model: string }>();
  const modelScope = `${parent.backendId}:${parent.backendProfileId}:${parent.model}`;
  const chosenModel = chosen?.scope === modelScope ? chosen.model : recovered?.model;
  const pending = useRef(recovered);
  const [restored, setRestored] = useState<{ text: string; attachments: Attachment[]; onPersisted?: () => void; nonce: number }>();
  const consumeRestored = useCallback((consumed: object) => setRestored((current) => current === consumed ? undefined : current), []);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const send = async (text: string, onStored?: () => boolean) => {
    if (sending) return false;
    const request = pending.current ?? { ...draft.source, clientSessionId: draft.id, commandId: newId(), text, ...(chosenModel ? { model: chosenModel } : {}) };
    try { writeNativeOutbox(pendingKey(parent.id), JSON.stringify(request)); }
    catch (failure) { setError(errorMessage(failure, t`无法保存待发送消息，请检查浏览器存储空间`)); return false; }
    pending.current = request;
    setSending(true);
    setError('');
    try {
      if (onStored && !onStored()) throw new HttpError(409, t`草稿无法保存到浏览器，刷新后会丢失`, 'CLIENT_DRAFT_NOT_PERSISTED');
      const result = await postDiscussion(parent.id, request);
      onCreated(result);
      return true;
    } catch (failure) {
      const unknown = isUncertainRequest(failure);
      if (!unknown) {
        if (uncertain || onStored) setRestored({ text: request.text, attachments: [], onPersisted: () => removeNativeOutbox(pendingKey(parent.id)), nonce: Date.now() });
        pending.current = undefined; try { if (!uncertain && !onStored) removeNativeOutbox(pendingKey(parent.id)); } catch { /* Keep the original id if storage becomes unavailable. */ } }
      if (!mounted.current) return false;
      setUncertain(unknown);
      setError(unknown ? '' : errorMessage(failure, t`无法发起侧边聊天`));
      return unknown;
    } finally { if (mounted.current) setSending(false); }
  };
  const check = async () => {
    const request = pending.current;
    if (!request || sending) return;
    setSending(true);
    try {
      const found = (await api.sessions()).find(item => item.id === request.clientSessionId);
      const run = found ? (await api.runs(found.id, request.commandId)).find(item => item.sessionId === found.id && item.commandId === request.commandId) : undefined;
      if (!found || !run || !mounted.current) return;
      removeNativeOutbox(pendingKey(parent.id));
      onCreated({ session: found, run });
    } catch (failure) { if (mounted.current) setError(errorMessage(failure, t`无法检查状态，请稍后重试`)); }
    finally { if (mounted.current) setSending(false); }
  };
  return <>
    <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
      <div className="flex min-h-full flex-col justify-end">
      <FeedbackNotice scope={`${parent.id}:${draft.id}`} message={!uncertain && error} tone="danger" className="mb-2" />
      <Composer
        projectId={parent.projectId}
        serverObjectId={parent.id}
        draftKey={`discussion:${draft.id}`}
        disabled={sending || uncertain}
        autoFocus={active}
        embedded
        windowDrop={false}
        attachmentsAllowed={false}
        placeholder={t`输入消息`}
        restoreDraft={restored}
        onRestoreDraftConsumed={consumeRestored}
        enterBehavior={enterBehavior}
        fileMentions={false}
        references={[]}
        onReferencesChange={() => {}}
        endPickers={<DiscussionModel models={models} value={chosenModel ?? models.model} disabled={sending || uncertain} onChange={model => setChosen({ scope: modelScope, model })} />}
        mobileSettingsLabel={parseSelection(chosenModel ?? models.model).model.split(':').slice(2).join(':') || t`主会话模型`}
        submitDisabled={sending || uncertain}
        onSubmit={async (text, _attachments, _references, onStored) => send(text, onStored)}
        onError={setError}
        feedback={uncertain ? <div className="rounded-container bg-subtle px-3 py-2 text-xs text-fg-3"><p className="line-clamp-2 break-words text-fg-2">{pending.current?.text}</p><div className="mt-1 flex flex-wrap items-center gap-3"><span><Trans>暂时无法确认是否已发送</Trans></span><button type="button" disabled={sending} onClick={() => void check()} className="underline underline-offset-2 disabled:opacity-50"><Trans>检查状态</Trans></button><button type="button" disabled={sending} onClick={() => void send(pending.current!.text)} className="underline underline-offset-2 disabled:opacity-50"><Trans>重试发送</Trans></button></div>{error && <p className="mt-1 text-danger">{error}</p>}</div> : undefined}
      />
      </div>
    </div>
  </>;
}

/** Scope is resolved by the server, so no client fallback can switch the provider. */
function useDiscussionModels(session: Session, active = true) {
  const scope = `${session.id}:${session.backendProfileId}:${session.model}`;
  const [catalog, setCatalog] = useState<{ scope: string; model: string; models: ModelInfo[]; providerName: string }>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController>(undefined);
  const refresh = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError('');
    try {
      const next = await api.discussionModels(session.id, controller.signal);
      if (!controller.signal.aborted) setCatalog({ ...next, scope });
    } catch (failure) { if (!controller.signal.aborted) setError(errorMessage(failure)); }
    finally {
      if (request.current === controller) {
        request.current = undefined;
        if (!controller.signal.aborted) setLoading(false);
      }
    }
  }, [session.id, scope]);
  useEffect(() => {
    if (!active) return;
    void refresh();
    return () => request.current?.abort();
  }, [active, refresh]);
  const current = catalog?.scope === scope ? catalog : undefined;
  // Nothing known for this scope yet counts as loading from the first render, before the effect has started the request.
  return { model: current?.model, catalog: current?.models ?? [], providerName: current?.providerName, loading: loading || (!current && !error), error, refresh };
}

function DiscussionModel({ models, value, disabled, onChange }: {
  models: ReturnType<typeof useDiscussionModels>; value?: string; disabled?: boolean; onChange: (model: string) => void;
}) {
  const { t } = useLingui();
  const selection = parseSelection(value);
  const choices = models.catalog.map(model => ({ id: model.value, label: model.name }));
  if (selection.model && !choices.some(item => item.id === selection.model)) choices.unshift({ id: selection.model, label: selection.model.split(':').slice(2).join(':') });
  const params = catalogParams(models.catalog, selection.model, selection.params);
  const select = (model: string, overrides = selection.params) => {
    const selected = parseSelection(catalogSelection(models.catalog, model, overrides));
    onChange(serializeSelection(selected.model, { ...selected.params, ...(selection.params.fast ? { fast: selection.params.fast } : {}) }));
  };
  return <Tip label={models.providerName ?? t`主会话模型`}><div className="min-w-0 max-w-full"><ModelPicker models={choices} value={selection.model} params={params} onChange={model => select(model)} onParamChange={(id, next) => select(selection.model, { ...selection.params, [id]: next })} disabled={disabled || models.loading && !value} loading={models.loading && !models.catalog.length} error={models.error} onRetry={() => void models.refresh()} /></div></Tip>;
}

function DiscussionConversation({ session, initialRun, enterBehavior, onSessionChanged, onBringBack }: {
  session: Session; initialRun?: Run; enterBehavior?: string; onSessionChanged: (session: Session) => void; onBringBack: (text: string) => void;
}) {
  const { t } = useLingui();
  const [error, setError] = useState('');
  const [switchingModel, setSwitchingModel] = useState(false);
  const labelOf = useBackendLabel();
  const models = useDiscussionModels(session);
  const [restoreDraft, setRestoreDraft] = useState<{ text: string; attachments: []; onPersisted?: () => void; nonce: number }>();
  const consumeRestoreDraft = useCallback((consumed: object) => setRestoreDraft((current) => current === consumed ? undefined : current), []);
  const native = useSessionSync(session, { onSessionChanged, onError: setError, notificationsEnabled: false, initialRun });
  const activeTurn = native.control?.activeTurn;
  const stopping = native.interrupting || activeTurn?.phase === 'stopping';
  const working = stopping || native.sending || (native.control ? Boolean(activeTurn)
    : native.status.phase === 'busy' || native.runs.some(run => run.native ? runStatusIn(run, 'running') : run.state === 'running'));
  const busy = stopping || (working && activeTurn?.phase !== 'attention');
  const turnProgress = !stopping && native.connected && !native.status.interaction && !native.status.requiredAction
    && activeTurn?.phase === 'running' ? activeTurn.progress : undefined;
  const transcript = useSessionTranscript(native, { working, busy, compacting: false });
  const activities = useActivityControls(session.id, () => native.activities);
  const source = useMemo(() => sessionImageSource(session.projectId, session.id), [session.projectId, session.id]);
  return <>
    <SessionMarksContext.Provider value={undefined}>
    <AnswerBringBackContext.Provider value={onBringBack}>
    <ImageSourceContext.Provider value={source}>
    <FileAccessContext.Provider value={{ projectId: session.projectId }}>
    <SubagentContext.Provider value={null}>
    <SubagentStoreContext.Provider value={native.subagents}>
    <NativeJobStoreContext.Provider value={native.jobs}>
    <ActivityContext.Provider value={activities}>
      <TranscriptView
        embedded
        sessionId={session.id}
        timeline={transcript.visibleTimeline}
        timelineVersion={native.timelineVersion}
        resetVersion={native.resetVersion}
        loaded={native.loaded}
        catchingUp={native.catchingUp}
        historyLoad={native.historyLoad}
        onRetryHistory={native.retryConnection}
        running={working}
        activeTurnId={native.status.activeTurnId}
        onOpenPath={() => {}}
        hasMoreHistory={native.history?.hasMore}
        loadingEarlier={native.loadingHistory}
        onLoadEarlier={native.loadOlder}
        hasMoreLater={native.hasMoreLater}
        loadingLater={native.loadingLater}
        onLoadLater={native.loadLater}
        onReaderEnd={native.readerAtEnd}
        onJumpToLatest={native.jumpToLatest}
        onLoadTurn={native.loadTurn}
        onFind={native.findInLane}
        onLoadPlace={native.loadPlace}
        onExpandRow={native.expandRow}
        onRetryNativeRun={native.retryNativeRun}
        onCheckNativeRun={native.checkNativeRun}
        onContinueNativeRun={native.continueNativeRun}
        nativeRecoveries={native.recoveries}
        onCancelNativeRun={native.cancelNativeRun}
        onRestoreNativeRun={async run => {
          const restoredRun = await native.recoverNativeRun(run);
          if (restoredRun) setRestoreDraft({ text: restoredRun.text, attachments: [], onPersisted: restoredRun.onPersisted, nonce: Date.now() });
        }}
        progress={busy ? <WorkingIndicator connected={native.connected} label={stopping ? t`停止中` : undefined} progress={turnProgress} agentLabel={labelOf(sessionBackend(session))} /> : undefined}
      />
    </ActivityContext.Provider>
    </NativeJobStoreContext.Provider>
    </SubagentStoreContext.Provider>
    </SubagentContext.Provider>
    </FileAccessContext.Provider>
    </ImageSourceContext.Provider>
    </AnswerBringBackContext.Provider>
    </SessionMarksContext.Provider>
    <div className="flex shrink-0 flex-col gap-2 px-3 pb-3">
      <FeedbackNotice scope={session.id} message={error} tone="danger" />
      <Composer
        projectId={session.projectId}
        serverObjectId={session.id}
        serverOffline={native.statusKnown && !native.connected}
        onRetryConnection={native.retryConnection}
        draftKey={session.id}
        autoFocus
        embedded
        windowDrop={false}
        attachmentsAllowed={false}
        placeholder={t`输入消息`}
        enterBehavior={enterBehavior}
        fileMentions={false}
        references={[]}
        onReferencesChange={() => {}}
        endPickers={<DiscussionModel models={models} value={session.model} disabled={working || switchingModel || native.hasUnknownSubmission || Boolean(session.archivedAt)} onChange={model => {
          setSwitchingModel(true); setError('');
          void api.nativeSetModel(session.id, model).then(onSessionChanged).catch(failure => setError(errorMessage(failure))).finally(() => setSwitchingModel(false));
        }} />}
        mobileSettingsLabel={parseSelection(session.model).model.split(':').slice(2).join(':')}
        running={working}
        onStop={() => void native.cancel()}
        stopWhileSubmitting={native.mayStopStartingRun}
        stopping={stopping}
        stopDisabled={stopping || Boolean(session.archivedAt) || native.statusKnown && !native.connected
          || !native.mayStopStartingRun && (native.control ? activeTurn?.canStop !== true : native.status.phase !== 'busy' && native.status.phase !== 'attention')}
        submitDisabled={working || switchingModel || !native.connected || native.hasUnknownSubmission || Boolean(session.archivedAt)}
        restoreDraft={restoreDraft}
        onRestoreDraftConsumed={consumeRestoreDraft}
        onSubmit={async (prompt, attachments, references, onStored) => { setError(''); return native.send(prompt, attachments, references, onStored); }}
        onError={setError}
      />
    </div>
  </>;
}
