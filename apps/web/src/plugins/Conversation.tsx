import { useContext, useEffect, type ReactNode } from 'react';
import type { ConversationProps } from '@riffet/plugin-web';
import type { PromptContextReference } from '@/lib/api';
import { useStore } from '@/lib/store';
import { serverOfObject } from '@/lib/server-routing';
import { cn } from '@/lib/utils';
import { ConversationHostContext } from '../app/conversationHost';
import type { HeaderSlots } from '../app/Header';
import { useStores, type WorkbenchStores } from '../app/state/stores';

/**
 * The page's own slim row over a conversation: the alerts it raises and its view switch (chat, terminal).
 * The workbench's header (sidebar, side panel, info) has no place in a window of a page.
 */
function renderEmbeddedHeader({ alerts, alertsKey, views }: HeaderSlots): ReactNode {
  if (!alerts && !views) return null;
  return (
    <div className="flex shrink-0 items-center justify-end gap-2 px-3 py-1.5">
      {alerts && <div key={alertsKey} className="flex min-w-0 flex-wrap items-center gap-2">{alerts}</div>}
      {views}
    </div>
  );
}

/**
 * `UiKit.Conversation`. With a session, the workbench's own conversation (the one a workspace pane draws) of it;
 * without, a new conversation's composer in the project. Hidden, it is not mounted, which is how the workbench
 * stops the stream of a conversation that is not on screen; its draft and references are kept per session.
 */
export function Conversation({ projectId, sessionId, visible, onCreated, onOpenPath, className }: ConversationProps) {
  const host = useContext(ConversationHostContext);
  const { lists, catalog } = useStores();
  const session = useStore(lists, (state) => (sessionId ? state.sessions.find((item) => item.id === sessionId) : undefined));
  const project = useStore(lists, (state) => state.projects.find((item) => item.id === projectId));
  // A new conversation on a linked server offers that server's agents: read them while the composer is shown.
  const linked = !sessionId && visible ? serverOfObject(projectId) : undefined;
  useEffect(() => { if (linked) void catalog.loadRemote(linked); }, [linked, catalog]);
  if (!visible || !host) return null;
  let content: ReactNode = null;
  if (sessionId) {
    if (session) content = host.renderSession(session, { onOpenPath: (path, line) => onOpenPath?.(path, line), renderHeader: renderEmbeddedHeader });
  } else if (project) {
    content = host.renderNewComposer(project, (created) => onCreated?.(created));
  }
  return <div className={cn('relative flex h-full min-h-0 min-w-0 flex-col', !sessionId && 'justify-end p-3', className)}>{content}</div>;
}

/**
 * Puts `reference` in the composer of `sessionId` and leaves the page as it is (`NavigationService.quote` with
 * `{ sessionId }`). False when the session is unknown, archived or belongs to another project.
 */
export function quoteIntoSession(stores: Pick<WorkbenchStores, 'lists' | 'ui'>, projectId: string, sessionId: string, reference: PromptContextReference): boolean {
  const session = stores.lists.get().sessions.find((item) => item.id === sessionId);
  if (!session || session.projectId !== projectId || session.archivedAt) return false;
  stores.ui.addReferenceFor(sessionId, reference);
  return true;
}
