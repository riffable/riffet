import { createContext, lazy, Suspense, useContext, useMemo, useState } from 'react';
import { Trans } from '@lingui/react/macro';
import type { MarkColor, MarkQuote, ModelInfo, NativeBackendId } from '@contracts';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { parseSelection } from '@/lib/models';
import { cleanLabel } from '@/lib/utils';
import { timelineItemTime, type TimelineItem } from '../session/model';
import { isDeliveryOpen } from '../../../../../packages/timeline/src/standing';

/** The turn an answer belongs to: the prompt it replied to and the model that wrote it (a display name). */
export interface ShareTurn { prompt?: string; model?: string }

export interface ShareMessage { role: 'user' | 'assistant'; at: string; text: string }

/** Snapshot the loaded conversation on demand. Internal thoughts and in-flight prompts stay out. */
export function shareMessages(timeline: readonly TimelineItem[]): ShareMessage[] {
  const messages: ShareMessage[] = [];
  for (const item of timeline) {
    if (item.kind !== 'assistant' && item.kind !== 'user') continue;
    if (item.kind === 'user' ? isDeliveryOpen(item.run) : item.phase === 'commentary') continue;
    if (item.text.trim()) messages.push({ role: item.kind, at: timelineItemTime(item), text: item.text });
  }
  return messages;
}

/** What an exported picture shows: a highlighted passage, or a whole answer as Markdown. */
export interface ShareSource {
  kind: 'span' | 'message';
  /** The answer's Markdown, or the passage as plain text. */
  text: string;
  /** For a passage: the answer it is in, and where in its rendered text, so the card keeps its Markdown. */
  answer?: { markdown: string; quote: MarkQuote };
  /** A saved highlight's colour; an unsaved selection has none. */
  color?: MarkColor;
  note?: string;
  title: string;
  backendId?: NativeBackendId;
  projectName?: string;
  /** When the answer was written. */
  at: string;
  /** Looked up when the export opens. */
  turn?: () => Promise<ShareTurn>;
  messages?: () => ShareMessage[];
}

/** What a conversation lends an export started inside it: its name, and the turn an answer belongs to. */
export interface ShareSession {
  title: string;
  backendId?: NativeBackendId;
  projectName?: string;
  messages: () => ShareMessage[];
  /** The turn of the last prompt sent at or before [at]; without [at], only the conversation's model. */
  turnBefore: (at: string | undefined) => ShareTurn;
}
export const ShareSessionContext = createContext<ShareSession | undefined>(undefined);

/**
 * The prompt an answer at [at] replied to: the last one sent at or before it. A follow-up still on its way has no
 * answer yet, so it is not the question, even though the store already stamped it with an earlier time. A
 * conversation and a subagent's transcript both pick the question this way.
 */
export function promptBefore(timeline: readonly TimelineItem[], at: string | undefined): Extract<TimelineItem, { kind: 'user' }> | undefined {
  let found: Extract<TimelineItem, { kind: 'user' }> | undefined;
  if (at) for (const item of timeline) {
    if (item.kind !== 'user') continue;
    if (isDeliveryOpen(item.run)) continue;
    if (timelineItemTime(item) > at) break;
    found = item;
  }
  return found;
}

/** A model selection value as people read it: the catalog's name when there is one, else the bare id. */
export function shareModelName(value: string | undefined, catalog?: readonly ModelInfo[]): string | undefined {
  if (!value) return undefined;
  const id = parseSelection(value).model;
  return cleanLabel(catalog?.find((item) => item.value === id)?.name ?? id) || undefined;
}

/**
 * 导出为图片 for an answer in a conversation: whether it is offered, and the dialog to render
 * where it survives the menu that opened it closing.
 */
export function useAnswerShare(text: string | undefined, at: string | undefined) {
  const session = useContext(ShareSessionContext);
  const [open, setOpen] = useState(false);
  const source = useMemo<ShareSource | undefined>(() => session && text?.trim() ? {
    kind: 'message', text, title: session.title, at: at ?? new Date().toISOString(),
    ...(session.backendId ? { backendId: session.backendId } : {}),
    ...(session.projectName ? { projectName: session.projectName } : {}),
    messages: session.messages, turn: async () => session.turnBefore(at),
  } : undefined, [session, text, at]);
  return { available: Boolean(source), open: () => setOpen(true), dialog: source ? <ShareImageDialog source={source} open={open} onOpenChange={setOpen} /> : null };
}

const Studio = lazy(() => import('./ShareStudio'));

export function ShareImageDialog({ source, open, onOpenChange }: { source: ShareSource; open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="workspace" mobileFullscreen aria-describedby={undefined} className="h-[min(880px,calc(100dvh-32px))] overflow-hidden">
        <DialogTitle className="flex h-12 shrink-0 items-center border-b border-line px-5 text-base"><Trans>导出图片</Trans></DialogTitle>
        <Suspense><Studio source={source} /></Suspense>
      </DialogContent>
    </Dialog>
  );
}
