import { createContext, lazy, Suspense, useContext, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { WorkflowRun } from '@contracts';
import { IconChevronDown, IconChevronRight, IconUsers } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { ListRow } from '@/components/ui/list-row';
import { api } from '@/lib/api';
import { toast } from '@/lib/toast';
import { errorMessage } from '@/lib/utils';
import { MOBILE_LAYOUT_QUERY, useMediaQuery } from '@/lib/use-media-query';
import { useStores } from '../state/stores';
import { current, progress, Status } from '../automations/workflows/shared';
import { useCollaborationNavigation } from '../automations/workflows/navigation';
import { refreshCollaborations, type SessionCollaboration } from '../automations/workflows/sessionRuns';
import { quoteIntoComposer } from './composerQuotes';
import { UserMessage } from './Timeline';

const Graph = lazy(() => import('../automations/workflows/WorkflowGraph').then(m => ({ default: m.WorkflowGraph })));
export const CollaborationRowsContext = createContext<ReadonlyMap<string, SessionCollaboration[]>>(new Map());

/** Anchor to the next user prompt, inside its measured row. Newer runs follow the last turn. */
export function CollaborationRows({ before = '' }: { before?: string }) {
  const entries = useContext(CollaborationRowsContext).get(before);
  if (!entries?.length) return null;
  return <div className="space-y-5 py-3">{entries.map(entry => 'id' in entry
    ? <RunCard key={entry.id} run={entry} />
    : <DraftCard key={entry.sessionId + entry.createdAt} draft={entry} />)}</div>;
}

function DraftCard({ draft }: { draft: Exclude<SessionCollaboration, WorkflowRun> }) {
  const { t } = useLingui();
  const open = useCollaborationNavigation();
  const [busy, setBusy] = useState(false);
  const { projectId, sessionId, plan, input, createdAt } = draft;
  const sourceDraft = { sessionId, createdAt };
  const add = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.saveWorkflow({ projectId, plan, sourceDraft });
      toast.success(t`已添加到 Agent 协作`);
    } catch (error) {
      toast.error(errorMessage(error, t`无法保存协作方式`));
    } finally {
      refreshCollaborations(sessionId);
      setBusy(false);
    }
  };
  return <div className="rounded-card border border-line p-1">
    <ListRow leading={<IconUsers />} disabled={busy} meta={t`编辑`}
      onClick={() => open({ projectId, sessionId, draft: { plan, input, sourceDraft } })}
      actions={<Button size="xs" variant="secondary" busy={busy} onClick={add}>{t`添加到协作`}</Button>}>
      <span className="mr-2 text-xs text-fg-3 max-md:hidden">{t`Agent 草稿`}</span>{plan.name}
    </ListRow>
  </div>;
}

function RunCard({ run }: { run: WorkflowRun }) {
  const { t } = useLingui();
  const { workspace, nav, lists } = useStores();
  const mobile = useMediaQuery(MOBILE_LAYOUT_QUERY);
  const open = useCollaborationNavigation();
  const [expanded, setExpanded] = useState<boolean>();
  const [full, setFull] = useState(false);
  const shown = expanded ?? (run.status === 'running' || run.status === 'waiting');
  const detail = () => {
    if (!mobile && workspace.openCollaboration(run.projectId, run.id)) return;
    open({ projectId: run.projectId, runId: run.id });
  };
  const visit = (stepId: string) => {
    const step = run.plan.steps.find(item => item.id === stepId);
    const attempt = step && current(run, step);
    const sessionId = attempt?.sessionId || attempt?.sourceSessionId;
    const target = lists.get().sessions.find(s => s.id === sessionId);
    if (!target) return detail();
    if (!mobile && workspace.openSession(target.id, { split: true, keep: true })) return;
    void nav.navigate(() => nav.set(nav.resolveSelection(target)));
  };
  const last = run.attempts.findLast(a => !a.supersededAt && a.output);
  const summary = last?.output?.split('\n').filter(line => !line.startsWith('WORKFLOW_RESULT ')).join('\n').trim();
  return <div className="space-y-2">
    {run.input && <UserMessage text={run.input} attachments={[]} time={run.createdAt} />}
    <div className="rounded-card border border-line p-1">
      <ListRow onClick={() => setExpanded(!shown)} aria-expanded={shown}
        leading={shown ? <IconChevronDown /> : <IconChevronRight />} meta={<Status status={run.status} />}
        trailing={<span className="text-xs tabular-nums text-fg-3">{progress(run)}</span>}>{run.plan.name}</ListRow>
      {shown && <div className="p-2"><Suspense fallback={null}>
        <Graph plan={run.plan} run={run} onSelect={visit} />
      </Suspense></div>}
      {summary && <p className={full ? 'whitespace-pre-wrap break-words px-3 py-1 text-sm' : 'line-clamp-3 whitespace-pre-wrap break-words px-3 py-1 text-sm'}>{summary}</p>}
      <div className="flex flex-wrap items-center justify-end gap-1 p-1">
        {summary && <>
          <Button size="xs" variant="ghost" onClick={() => setFull(v => !v)}>{full ? t`收起` : t`展开回答`}</Button>
          {run.sessionId && <Button size="xs" variant="ghost" onClick={() => quoteIntoComposer(run.sessionId!, summary)}>{t`引用回答`}</Button>}
        </>}
        <Button size="xs" variant="secondary" onClick={detail}><IconUsers />{t`查看协作`}</Button>
      </div>
    </div>
  </div>;
}
