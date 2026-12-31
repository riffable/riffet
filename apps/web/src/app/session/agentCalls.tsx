import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { AGENT_CALL_BUDGET, catalogEntry, catalogParams, parseSelection, resolveCatalogSelection, type AgentCall, type AgentMember, type NativeBackendId, type Session } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import { IconChevronRight, IconSquare } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Spinner, StatusDot } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { backendLabel, sessionBackend } from '@/lib/backends';
import { cachedCatalog } from '@/lib/catalog-cache';
import { isActiveSession, isWaitingSession, sessionActivityAt } from '@/lib/session-order';
import { useVisibleInterval } from '@/lib/use-visible-interval';
import { toast } from '@/lib/toast';
import { cn, cleanLabel, errorMessage, isRecord, str } from '@/lib/utils';
import { RowOutcome } from './Activities';
import { useLists, useOptionalStores } from '../state/stores';
import { MemberAvatar } from '../team/MemberAvatar';
import type { TimelineItem } from './model';
import { selectionTags } from './ModelPicker';
import { Disclosure } from './Timeline';
import { activeToolStates, parseToolOutput, toolView } from './toolView';

const AGENT_CALL_PUSH_FALLBACK_MS = 30_000;
const AGENT_CALL_PUSH_DEBOUNCE_MS = 120;

/*
 * One conversation's Agent calling another (docs/AGENT-CALLS.md §6): the `@` menu's Agents, and the row an
 * `agent_call` is drawn as in the caller's transcript, leading to the called conversation.
 */

const PREFIXED_TOOL = /^(?:mcp__riffet__|riffet\s*[·.:/]\s*)(agent_(?:call|wait|stop|list))$/;
const BARE_TOOL = /^(agent_(?:call|wait|stop|list))$/;
const TERMINAL_CALL_STATES = new Set(['completed', 'failed', 'cancelled']);

function matchesBareAgentInput(name: 'agent_call' | 'agent_wait' | 'agent_stop' | 'agent_list', data: Record<string, unknown>): boolean {
  const rawInput = data.rawInput ?? data.input;
  if (!isRecord(rawInput) || Object.keys(rawInput).length === 0) return true;
  if (name === 'agent_call') return typeof rawInput.prompt === 'string' || typeof rawInput.agent === 'string' || typeof rawInput.call === 'string';
  if (name === 'agent_wait' || name === 'agent_stop') return typeof rawInput.call === 'string';
  return rawInput.agent === undefined || typeof rawInput.agent === 'string';
}

/** Which of Riffet's agent tools a tool row is, by the name its CLI reports it under. */
export function agentToolName(data: Record<string, unknown>): 'agent_call' | 'agent_wait' | 'agent_stop' | 'agent_list' | undefined {
  for (const key of ['toolName', 'name', 'title'] as const) {
    const value = str(data[key])?.trim();
    if (!value) continue;
    const prefixed = value.match(PREFIXED_TOOL);
    if (prefixed) return prefixed[1] as 'agent_call' | 'agent_wait' | 'agent_stop' | 'agent_list';
    const bare = value.match(BARE_TOOL);
    if (bare) {
      const name = bare[1] as 'agent_call' | 'agent_wait' | 'agent_stop' | 'agent_list';
      if (matchesBareAgentInput(name, data)) return name;
    }
  }
  return undefined;
}

/** Whether a tool row should render standalone as an Agent call / delivered result row outside `ToolRun`. */
export function isAgentCallRow(data: Record<string, unknown>): boolean {
  const name = agentToolName(data);
  if (name === 'agent_call') return true;
  if (name !== 'agent_wait') return false;
  const output = parsedCallOutput(data);
  const state = str(output?.state);
  return state !== undefined && TERMINAL_CALL_STATES.has(state);
}

interface CallsIndex {
  byId: ReadonlyMap<string, AgentCall>;
  byPrompt: ReadonlyMap<string, readonly AgentCall[]>;
  hasWorking: boolean;
}

interface CallsSource extends CallsIndex {
  /** The caller's project, whose model lists the composer already read: they name a call's model. */
  projectId: string;
  /** The called conversation currently visible beside this one, if any. */
  activeCallId?: string;
  open?: (callId: string) => void;
  /** A row that names no known call yet asks for the list again. */
  refresh(): void;
  /** An active row can arrive before the call list includes it. */
  watchMissing(): () => void;
}

export const AgentCallsContext = createContext<CallsSource | null>(null);

const working = (call: AgentCall) => call.state === 'working' || call.state === 'input-required';
const NO_CALLS: CallsIndex = { byId: new Map(), byPrompt: new Map(), hasWorking: false };

function indexCalls(calls: AgentCall[], previous: CallsIndex): CallsIndex {
  const byId = new Map<string, AgentCall>();
  const byPrompt = new Map<string, AgentCall[]>();
  let hasWorking = false;
  for (const call of calls) {
    const known = previous.byId.get(call.id);
    const entry = known && JSON.stringify(known) === JSON.stringify(call) ? known : call;
    byId.set(entry.id, entry);
    // Calls arrive oldest first. Keep every match so repeated prompts do not clobber earlier active rows.
    for (const turn of entry.turns) {
      let group = byPrompt.get(turn.prompt);
      if (!group) byPrompt.set(turn.prompt, group = []);
      if (!group.includes(entry)) group.push(entry);
    }
    hasWorking ||= working(entry);
  }
  const sameGroups = byPrompt.size === previous.byPrompt.size && [...byPrompt].every(([key, group]) => {
    const prev = previous.byPrompt.get(key);
    return prev !== undefined && prev.length === group.length && group.every((call, index) => prev[index] === call);
  });
  if (byId.size === previous.byId.size && sameGroups
    && [...byId].every(([key, call]) => previous.byId.get(key) === call)) return previous;
  return { byId, byPrompt, hasWorking };
}

/**
 * The calls a conversation made, read while one of them runs or a row asks. Polled, at
 * `AGENT_CALL_BUDGET.cardPollMs` while a call or an active row is unresolved and the page is shown.
 */
export function AgentCallsProvider({ sessionId, projectId, activeCallId, onOpenSession, children }: { sessionId: string; projectId: string; activeCallId?: string; onOpenSession?: (id: string) => void; children: ReactNode }) {
  const lists = useOptionalStores()?.lists;
  const [loaded, setLoaded] = useState<{ sessionId: string; calls: CallsIndex }>();
  const [missing, setMissing] = useState(0);
  const validator = useRef<{ sessionId: string; etag?: string }>(undefined);
  const inFlight = useRef<{ sessionId: string; controller: AbortController }>(undefined);
  const lastAsk = useRef<{ sessionId: string; at: number }>(undefined);
  const lastReadAt = useRef(0);
  const openRef = useRef(onOpenSession);
  openRef.current = onOpenSession;
  const refresh = useCallback(() => {
    if (inFlight.current?.sessionId === sessionId) return;
    inFlight.current?.controller.abort();
    const controller = new AbortController();
    const request = { sessionId, controller };
    inFlight.current = request;
    lastReadAt.current = Date.now();
    const etag = validator.current?.sessionId === sessionId ? validator.current.etag : undefined;
    if (validator.current?.sessionId !== sessionId) validator.current = undefined;
    void api.agentCalls(sessionId, etag, controller.signal).then(result => {
      if (controller.signal.aborted || result.unchanged) return;
      validator.current = { sessionId, etag: result.etag };
      setLoaded(previous => {
        const known = previous?.sessionId === sessionId ? previous.calls : NO_CALLS;
        const calls = indexCalls(result.data.calls, known);
        return previous?.sessionId === sessionId && calls === known ? previous : { sessionId, calls };
      });
    }, () => undefined).finally(() => {
      if (inFlight.current === request) inFlight.current = undefined;
    });
  }, [sessionId]);
  const ask = useCallback(() => {
    const at = performance.now();
    if (lastAsk.current?.sessionId === sessionId && at - lastAsk.current.at < AGENT_CALL_BUDGET.cardPollMs) return;
    lastAsk.current = { sessionId, at };
    refresh();
  }, [sessionId, refresh]);
  const calls = loaded?.sessionId === sessionId ? loaded.calls : NO_CALLS;
  const watchMissing = useCallback(() => {
    setMissing(count => count + 1);
    return () => setMissing(count => count - 1);
  }, []);
  const open = useMemo(() => onOpenSession ? (id: string) => openRef.current?.(id) : undefined, [onOpenSession]);
  useEffect(() => () => {
    if (lastAsk.current?.sessionId === sessionId) lastAsk.current = undefined;
    if (inFlight.current?.sessionId === sessionId) {
      inFlight.current.controller.abort();
      inFlight.current = undefined;
    }
  }, [sessionId]);
  useEffect(() => {
    if (!lists?.onAgentCallsChanged) return;
    let timer: number | undefined;
    const unsubscribe = lists.onAgentCallsChanged(event => {
      if (event && event.callerSessionId !== sessionId) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(refresh, AGENT_CALL_PUSH_DEBOUNCE_MS);
    });
    return () => { window.clearTimeout(timer); unsubscribe(); };
  }, [lists, sessionId, refresh]);
  useVisibleInterval(() => {
    if (lists?.isStreamOpen(sessionId) && Date.now() - lastReadAt.current < AGENT_CALL_PUSH_FALLBACK_MS) return;
    refresh();
  }, AGENT_CALL_BUDGET.cardPollMs, missing > 0 || calls.hasWorking);
  const value = useMemo<CallsSource>(() => ({
    ...calls,
    projectId,
    ...(activeCallId ? { activeCallId } : {}),
    ...(open ? { open } : {}),
    refresh: ask,
    watchMissing,
  }), [calls, projectId, activeCallId, open, ask, watchMissing]);
  return <AgentCallsContext.Provider value={value}>{children}</AgentCallsContext.Provider>;
}

function parseJsonStringField(text: string, field: string): string | undefined {
  const match = new RegExp(`"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`).exec(text);
  if (!match) return undefined;
  try { return JSON.parse(`"${match[1]}"`) as string; } catch { return match[1]; }
}

function parseCallJsonPrefix(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('{')) return undefined;
  const call = parseJsonStringField(trimmed, 'call');
  const state = parseJsonStringField(trimmed, 'state');
  if (!call && !state) return undefined;
  const agent = parseJsonStringField(trimmed, 'agent');
  const model = parseJsonStringField(trimmed, 'model');
  let answer = parseJsonStringField(trimmed, 'answer');
  if (answer === undefined) {
    const answerMatch = /"answer"\s*:\s*"((?:\\.|[^"\\]){1,512})/.exec(trimmed);
    if (answerMatch) {
      const raw = answerMatch[1]!.replace(/\\$/, '');
      try { answer = JSON.parse(`"${raw}"`) as string; } catch { answer = raw.replace(/\\n/g, '\n'); }
    }
  }
  return {
    ...(call ? { call } : {}),
    ...(state ? { state } : {}),
    ...(agent ? { agent } : {}),
    ...(model ? { model } : {}),
    ...(answer ? { answer } : {}),
  };
}

function parsedOutput(rawOutput: unknown): Record<string, unknown> | undefined {
  return parseToolOutput(rawOutput, (record) => typeof record.call === 'string', parseCallJsonPrefix);
}

export function parsedCallOutput(data: Record<string, unknown>): Record<string, unknown> | undefined {
  return parsedOutput(data.rawOutput ?? data.output) ?? parsedOutput(data.content);
}

const firstReadableLine = (text: string) => text.split('\n').map(line => line.replace(/[`*_#>]/g, '').trim()).find(Boolean);

/** What a call runs on, as the model menu's trigger says it: the model's name, then its effort and Fast. */
function modelLine(call: AgentCall, projectId: string): string | undefined {
  if (!call.model) return undefined;
  const catalog = cachedCatalog(`${projectId}:${call.backendId}:${call.backendProfileId ?? 'default'}`)?.models ?? [];
  const resolved = catalog.length ? (resolveCatalogSelection(catalog, call.model) ?? call.model) : call.model;
  const { model, params } = parseSelection(resolved);
  const info = catalogEntry(catalog, model);
  if (!info) return [model, params.effort].filter(Boolean).join(' ');
  const tags = selectionTags(catalogParams(catalog, info.value, params));
  return [cleanLabel(info.name), tags.effort, tags.fast && 'Fast', tags.max && 'MAX'].filter(Boolean).join(' ');
}

/** An `agent_call` or settled `agent_wait` in the caller's transcript: who was asked or replied, and how it is going; it opens the called conversation. */
export const AgentCallRow = memo(function AgentCallRow({ item, stale }: { item: Extract<TimelineItem, { kind: 'tool' }>; stale?: boolean }) {
  const source = useContext(AgentCallsContext);
  const view = useMemo(() => toolView(item.event), [item.event]);
  const tool = agentToolName(item.event.data);
  const input = isRecord(view.rawInput) ? view.rawInput : undefined;
  const output = useMemo(() => parsedCallOutput(item.event.data), [item.event.data]);
  const reportedCallId = str(output?.call) ?? str(input?.call);
  const prompt = str(input?.prompt)?.trim();
  const rowActive = activeToolStates.has(view.status) && !stale;
  const promptCandidates = !reportedCallId && prompt ? source?.byPrompt.get(prompt) : undefined;
  const call = reportedCallId
    ? source?.byId.get(reportedCallId)
    : promptCandidates
      ? (rowActive ? promptCandidates.findLast(working) : undefined) ?? promptCandidates.at(-1)
      : undefined;
  const missing = Boolean(source) && !call;
  const refresh = source?.refresh;
  const watchMissing = source?.watchMissing;
  useEffect(() => {
    if (!missing) return;
    refresh?.();
    if (rowActive) return watchMissing?.();
  }, [missing, refresh, watchMissing, reportedCallId, rowActive]);
  return <AgentCallCard itemKey={item.key} kind={tool === 'agent_wait' ? 'wait' : 'call'} call={call} input={input} output={output} status={view.status}
    rowActive={rowActive} current={Boolean(call && source?.activeCallId && call.id === source.activeCallId)} projectId={source?.projectId} open={source?.open} refresh={source?.refresh} />;
});

export const AgentCallCard = memo(function AgentCallCard({ itemKey, kind, call, input, output, status, rowActive, current, projectId, open, onStop, refresh }: {
  itemKey: string;
  kind: 'call' | 'wait';
  call?: AgentCall;
  input?: Record<string, unknown>;
  output?: Record<string, unknown>;
  status: string;
  rowActive: boolean;
  current?: boolean;
  projectId?: string;
  open?: (id: string) => void;
  /** Specimens supply a no-op; live cards use the real stop request. */
  onStop?: (callId: string) => void | Promise<void>;
  refresh?: () => void;
}) {
  const { t } = useLingui();
  const [expanded, setExpanded] = useState(false);
  const [stopping, setStopping] = useState(false);
  const outputState = str(output?.state) as AgentCall['state'] | undefined;
  const state = kind === 'wait'
    ? (outputState ?? (status === 'failed' ? 'failed' : 'completed'))
    : (call?.state ?? (rowActive ? 'working' : outputState ?? (status === 'failed' ? 'failed' : 'completed')));
  const running = state === 'working';
  const teamMembers = useLists((state) => state.teamMembers);
  const rawAgent = str(input?.agent);
  const rawMemberId = rawAgent?.startsWith('member/') ? rawAgent.slice('member/'.length) : undefined;
  const memberId = call?.memberId ?? rawMemberId;
  const member = memberId ? teamMembers.find(item => item.id === memberId) : undefined;
  const backend = call?.backendId ?? (!rawMemberId ? (rawAgent?.split('/')[0] as NativeBackendId | undefined) : undefined);
  const fullPrompt = str(input?.prompt)?.trim();
  const fullAnswer = kind === 'wait' ? str(output?.answer)?.trim() : undefined;
  const answerPreview = fullAnswer ? firstReadableLine(fullAnswer) : undefined;
  const title = kind === 'wait'
    ? (answerPreview ?? call?.title ?? t`调用 Agent`)
    : (fullPrompt?.split('\n').map(line => line.trim()).find(Boolean) ?? call?.title ?? t`调用 Agent`);
  const runsOn = call && projectId !== undefined ? modelLine(call, projectId) : undefined;
  const actorName = member?.name ?? call?.memberName ?? (backend ? backendLabel(backend) : undefined) ?? str(output?.agent) ?? 'Agent';
  const name = [actorName, runsOn].filter(Boolean).join(' · ');
  const latest = kind === 'call' && running && call?.latest ? call.latest : undefined;
  const previewText = kind === 'wait' ? fullAnswer : fullPrompt;
  const callId = call?.id ?? str(output?.call) ?? str(input?.call);
  const canOpen = Boolean(open && callId);
  const canExpand = Boolean(previewText || (call && (running || state === 'input-required')));
  const statusBadge = state === 'input-required'
    ? <span className="text-xs text-warning">{t`等你确认`}</span>
    : state === 'cancelled'
      ? <span className="text-xs text-fg-4">{t`已停止`}</span>
      : kind === 'wait' && state === 'completed'
        ? <span className="text-xs text-fg-4">{t`已回复`}</span>
        : undefined;
  const stopCall = async () => {
    if (!call || stopping) return;
    setStopping(true);
    try {
      await (onStop ? onStop(call.id) : api.cancelSession(call.id));
      refresh?.();
    } catch (error) {
      toast.error(errorMessage(error, t`无法停止回复`));
    } finally {
      setStopping(false);
    }
  };
  // The identity stays put while the call runs. The conversation itself owns the detailed activity and controls.
  return (
    <div data-agent-call={callId && itemKey} className="flex min-w-0 flex-col">
      <div className="flex min-w-0 items-center">
        <div className="min-w-0 flex-1">
          <Disclosure
            touchCompact
            opensPage={canOpen}
            showChevron={!canExpand}
            current={canOpen && current}
            expandable={!canOpen && canExpand}
            icon={member ? <MemberAvatar member={member} size={16} /> : backend ? <AgentLogo backend={backend} size={14} /> : <StatusDot tone={state === 'failed' ? 'danger' : 'idle'} />}
            title={title}
            detail={name}
            inline={state === 'failed' ? <RowOutcome failed /> : undefined}
            status={statusBadge}
            open={expanded}
            onToggle={() => {
              if (open && callId) open(callId);
              else if (canExpand) setExpanded(value => !value);
            }}
          />
        </div>
        {canOpen && canExpand && (
          <Tip label={expanded ? t`收起` : kind === 'wait' ? t`查看回复` : t`查看请求`}>
            <Button
              size="icon-xs"
              variant="quiet"
              className="shrink-0 text-fg-4 no-hover:min-h-11 no-hover:min-w-11"
              aria-label={expanded ? t`收起` : kind === 'wait' ? t`查看回复` : t`查看请求`}
              aria-expanded={expanded}
              onClick={() => setExpanded(value => !value)}
            >
              <IconChevronRight className={cn('transition-transform duration-[var(--duration-base)] ease-out-soft motion-reduce:transition-none', expanded && 'rotate-90')} />
            </Button>
          </Tip>
        )}
      </div>
      {canExpand && <Collapse open={expanded}>
        <div className="ml-6 mb-1.5 mt-1 flex min-w-0 flex-col gap-1.5 rounded-container bg-subtle/50 px-3 py-2.5">
          {previewText && <p className="max-h-48 min-w-0 overflow-y-auto whitespace-pre-wrap break-words pr-2 text-sm leading-6 text-fg-2 select-text">{previewText}</p>}
          {latest && <p className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-xs text-fg-3 select-text">{latest}</p>}
          {call && (running || state === 'input-required') && (
            <div className="flex justify-end">
              <Button size="xs" variant="danger-ghost" busy={stopping} onClick={() => void stopCall()}>
                <IconSquare />{t`停止`}
              </Button>
            </div>
          )}
        </div>
      </Collapse>}
      {!expanded && latest && <p className="ml-6 min-w-0 truncate text-xs text-fg-3">{latest}</p>}
    </div>
  );
});

export type CallSessionStatus = 'waiting' | 'running' | 'failed' | 'idle';

export function callSessionStatus(call: Pick<Session, 'state'>): CallSessionStatus {
  if (isWaitingSession(call)) return 'waiting';
  if (isActiveSession(call)) return 'running';
  if (call.state === 'failed') return 'failed';
  return 'idle';
}

/** Waiting calls first, then running ones, then the rest by newest activity. */
export function sortCalledSessions(calls: readonly Session[]): Session[] {
  return [...calls].sort((left, right) => {
    const waitingDiff = Number(isWaitingSession(right)) - Number(isWaitingSession(left));
    if (waitingDiff !== 0) return waitingDiff;
    const activeDiff = Number(isActiveSession(right)) - Number(isActiveSession(left));
    if (activeDiff !== 0) return activeDiff;
    return (Date.parse(sessionActivityAt(right)) || 0) - (Date.parse(sessionActivityAt(left)) || 0)
      || (Date.parse(right.createdAt) || 0) - (Date.parse(left.createdAt) || 0);
  });
}

export function useCallStatusLabel() {
  const { t } = useLingui();
  return useCallback((status: CallSessionStatus): string | undefined => {
    if (status === 'waiting') return t`等你确认`;
    if (status === 'running') return t`运行中`;
    if (status === 'failed') return t`失败`;
    return undefined;
  }, [t]);
}

export function CallSessionIcon({ call, member, size = 14 }: { call: Session; member?: AgentMember; size?: number }) {
  const status = callSessionStatus(call);
  if (status === 'running') return <Spinner className="size-3.5 text-fg-3" />;
  if (status === 'waiting') return <StatusDot tone="warning" />;
  if (status === 'failed') return <StatusDot tone="danger" />;
  return member ? <MemberAvatar member={member} size={size} /> : <AgentLogo backend={sessionBackend(call)} size={size} />;
}
