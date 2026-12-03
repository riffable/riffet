import { useMemo } from 'react';
import { usePluginHost, useSessions } from '@riffet/plugin-web';
import type { Messages } from './messages';
import { WindowHeader, type WindowFrame } from './toolWindows';

const LISTED = 30;

/**
 * The Agent tool window: one conversation of this project, the same one the workbench shows (the server is
 * its only writer; this is another view of it), or a new conversation's composer. Its header picks among the
 * project's latest conversations. Which one it shows is the page's own note, kept per project.
 */
export function AgentWindow({ projectId, sessionId, onSession, visible, frame, messages: m, onOpenPath }: {
  projectId: string;
  sessionId: string | undefined;
  /** A conversation chosen or started here; undefined for a new one. */
  onSession(id: string | undefined): void;
  visible: boolean;
  frame: WindowFrame;
  messages: Messages;
  onOpenPath(path: string, line?: number): void;
}) {
  const host = usePluginHost();
  const { ui } = host;
  const sessions = useSessions();
  const latest = useMemo(() => sessions
    .filter((item) => item.projectId === projectId && !item.archivedAt)
    .sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''))
    .slice(0, LISTED), [sessions, projectId]);
  // One archived or deleted elsewhere leaves the window on a new conversation.
  const current = sessionId ? sessions.find((item) => item.id === sessionId && item.projectId === projectId && !item.archivedAt) : undefined;
  const title = (item: { displayTitle?: string; title: string }) => item.displayTitle || item.title || m.agent.untitled;
  const Chevron = ui.icon('chevron-down');
  const Plus = ui.icon('plus');
  const Open = ui.icon('square-arrow-out-up-right');
  const picker = ui.Menu ? (
    <ui.Menu
      align="start" tip={m.agent.conversations}
      trigger={(
        <ui.Button size="xs" variant="quiet" className="-ml-2 min-w-0 text-fg-2">
          <span className="truncate">{current ? title(current) : m.agent.newConversation}</span><Chevron className="text-fg-4" />
        </ui.Button>
      )}
      entries={[
        { kind: 'item', label: m.agent.newConversation, icon: <Plus />, onSelect: () => onSession(undefined) },
        ...(latest.length ? [{ kind: 'separator' as const }] : []),
        ...latest.map((item) => ({ kind: 'radio' as const, label: `${title(item)} · ${host.sessions.backendLabel(item)}`, checked: item.id === current?.id, onSelect: () => onSession(item.id) })),
      ]}
    />
  ) : m.tools.agent;
  return (
    <section aria-label={m.tools.agent} className="flex min-h-0 flex-1 flex-col">
      <WindowHeader title={picker} frame={frame} messages={m}>
        {current && <ui.Tip label={m.agent.openInWorkbench}><ui.Button size="icon-xs" variant="quiet" aria-label={m.agent.openInWorkbench} onClick={() => host.navigation.openSession(current.id)}><Open /></ui.Button></ui.Tip>}
      </WindowHeader>
      {ui.Conversation && (
        <ui.Conversation
          key={current?.id ?? 'new'} projectId={projectId} {...(current ? { sessionId: current.id } : {})} visible={visible}
          onCreated={onSession} onOpenPath={onOpenPath} className="min-h-0 flex-1"
        />
      )}
    </section>
  );
}
