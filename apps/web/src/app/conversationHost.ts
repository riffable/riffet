import { createContext, type ReactNode } from 'react';
import type { Session } from '@contracts';
import type { ProjectRecord } from '@/lib/api';
import type { HeaderSlots } from './Header';

/**
 * What a page that draws a conversation of its own (a plugin's `UiKit.Conversation`) takes from the
 * workbench: the same session rendering a workspace pane uses, and the new-conversation composer, each
 * bound to the workbench's catalogs and actions. Provided by `Workbench`; absent outside it.
 */
export interface ConversationHost {
  /** One conversation as a workspace pane draws it, with the page's own header and file opener. */
  renderSession(session: Session, embed: { onOpenPath: (path: string, line?: number) => void; renderHeader: (slots: HeaderSlots) => ReactNode }): ReactNode;
  /** The new-conversation composer in `project`; the session its first message creates goes to `onCreated`, and the workbench stays where it is. */
  renderNewComposer(project: ProjectRecord, onCreated: (sessionId: string) => void): ReactNode;
}

export const ConversationHostContext = createContext<ConversationHost | undefined>(undefined);
